import { computed, shallowRef, watch, type Ref } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import type { AppPatient } from '@/types/appState';
import { getPatientContextAnchorId, getPatientContextId, getPatientContextVisitId } from '@/utils/patientContext';
import { getOutpatientEmrTemplateMode } from '../lib/outpatientEmrTemplateMode';
import { getFeedbackActor } from '@/services/feedbackContext';
import { resolveVoiceOutpatientEmrStartContext } from '../lib/voiceOutpatientEmr';
import { prepareVoiceOutpatientRecognitionTemplate } from '../lib/voiceOutpatientEmrRecognition';
import { clearVoiceOutpatientEmrRecordDraftCache } from '../lib/voiceOutpatientEmrDraftCache';
import type { DiscardedOutpatientTemplateRound, VoiceOutpatientEmrStartContext } from '../types';

export interface VoiceOutpatientEmrWorkflowOptions {
  currentPatient: Ref<AppPatient | null>;
  notify?: (message: string, type?: 'success' | 'error' | 'info') => void;
  hasVoiceResult?: () => boolean;
}

export function useVoiceOutpatientEmrWorkflow(
  options: VoiceOutpatientEmrWorkflowOptions,
) {
  const startContext = shallowRef<VoiceOutpatientEmrStartContext | null>(null);
  const chronicRefillContext = shallowRef<VoiceOutpatientEmrStartContext | null>(null);
  const refillTemplateMissing = '未取得本次 HIS 病历模板，请在 HIS 打开当前病历后重试复诊配药。';
  let refillAttempt = 0;
  const requiresHisTemplate = shallowRef(false);
  const templateMode = computed(() => requiresHisTemplate.value ? 'dynamic' : getOutpatientEmrTemplateMode());
  let reception: {
    patientId: string;
    visitId: string;
    refillReceptionId?: string;
    resolution: ReturnType<typeof resolveVoiceOutpatientEmrStartContext>;
    reopenedVoice?: ReturnType<typeof resolveVoiceOutpatientEmrStartContext>;
    displayOrgName?: string;
  } | null = null;

  function discardRound(): DiscardedOutpatientTemplateRound {
    const current = options.currentPatient.value;
    const visitId = getPatientContextVisitId(current);
    const sameReception = reception?.patientId === getPatientContextId(current) && reception?.visitId === visitId;
    const voice = sameReception && reception?.reopenedVoice?.kind === 'ready'
      ? reception.reopenedVoice.context : startContext.value;
    const released: DiscardedOutpatientTemplateRound = {};
    if (voice && voice.visitId === visitId) released.releasedVoiceRequestId = voice.template.requestId;
    refillAttempt += 1;
    clearVoiceOutpatientEmrRecordDraftCache();
    startContext.value = null;
    chronicRefillContext.value = null;
    // The SDK can issue a new writeback request on the same reception ticket.
    if (reception && sameReception) {
      if (reception.refillReceptionId) released.refillReceptionId = reception.refillReceptionId;
      reception = { ...reception, resolution: { kind: 'none' }, reopenedVoice: undefined };
    } else {
      reception = null;
    }
    return released;
  }

  function clear(): void {
    discardRound();
    reception = null;
    requiresHisTemplate.value = false;
  }

  function receiveTemplate(patientId: string, payload: Record<string, unknown>): () => void {
    if (chronicRefillContext.value) clearVoiceOutpatientEmrRecordDraftCache();
    chronicRefillContext.value = null;
    const current = options.currentPatient.value;
    const visit = payload.idVis || payload.visitId;
    const incoming = {
      patientId,
      visitId: typeof visit === 'string' ? visit.trim() : (getPatientContextId(current) === patientId ? getPatientContextVisitId(current) : ''),
      refillReceptionId: typeof payload.refillReceptionId === 'string' ? payload.refillReceptionId : undefined,
      resolution: resolveVoiceOutpatientEmrStartContext(payload),
      displayOrgName: getFeedbackActor().orgName ?? undefined,
    };
    requiresHisTemplate.value = Boolean(incoming.refillReceptionId) || incoming.resolution.kind !== 'none';
    reception = incoming;
    return () => {
      if (reception !== incoming) return;
      reception = { ...incoming, resolution: { kind: 'none' }, refillReceptionId: undefined };
      chronicRefillContext.value = null;
    };
  }

  function rememberVoiceForChronicRefill(payload: unknown): void {
    if (!reception || chronicRefillContext.value) return;
    // A repeat may fill a missing binding. An authorized reception or voice template keeps its scope.
    if (reception.reopenedVoice && (reception.reopenedVoice.kind !== 'none' || reception.resolution.kind === 'ready')) return;
    const patient = options.currentPatient.value;
    if (getPatientContextId(patient) !== reception.patientId
      || (reception.visitId && reception.visitId !== getPatientContextVisitId(patient))) return;
    // A fresh receive resets the SDK voice scope. Its first accepted start can
    // reopen an older edited voice result while authorizing a new capsule refill.
    const reopenedVoice = resolveVoiceOutpatientEmrStartContext(payload);
    if (reopenedVoice.kind !== 'none') requiresHisTemplate.value = true;
    reception = {
      ...reception, reopenedVoice,
      ...(reopenedVoice.kind === 'ready' && { displayOrgName: getFeedbackActor().orgName ?? undefined }),
    };
  }

  async function prepareChronicRefillTemplate(fromReception: boolean): Promise<'his-template' | 'fixed' | false> {
    const attempt = ++refillAttempt;
    const encounter = reception;
    const hasReceptionTemplate = encounter?.resolution.kind === 'ready' || Boolean(encounter?.refillReceptionId);
    const separateBinding = fromReception && hasReceptionTemplate && options.hasVoiceResult?.();
    chronicRefillContext.value = null;
    if (!separateBinding && (!fromReception || !encounter) && startContext.value) {
      chronicRefillContext.value = startContext.value;
      return 'his-template';
    }

    const isCurrent = () => encounter === reception && attempt === refillAttempt
      && (!encounter || (getPatientContextId(options.currentPatient.value) === encounter.patientId
        && (!encounter.visitId || getPatientContextVisitId(options.currentPatient.value) === encounter.visitId)));
    if (!isCurrent()) return false;
    const voice = encounter?.reopenedVoice;
    const useVoice = !separateBinding && voice && voice.kind !== 'none';
    const resolution = useVoice ? voice : encounter?.resolution;
    if (resolution?.kind === 'invalid') {
      options.notify?.(resolution.message, 'error');
      return false;
    }
    if (resolution?.kind === 'ready') {
      if (getPatientContextVisitId(options.currentPatient.value) !== resolution.context.visitId) return false;
      chronicRefillContext.value = {
        ...resolution.context,
        ...(!useVoice && { templateBindingSource: 'reception' as const }),
        ...(encounter?.displayOrgName && { displayOrgName: encounter.displayOrgName }),
      };
      return 'his-template';
    }

    if (!encounter?.refillReceptionId) {
      if (templateMode.value === 'fixed') return 'fixed';
      options.notify?.('请在 HIS 打开本次病历，通过语音问诊传入模板，或重新接诊后重试复诊配药。', 'error');
      return false;
    }

    const { refillReceptionId, patientId, visitId } = encounter;
    try {
      const outpatientEmr = await invoke<unknown>('request_chronic_refill_template', {
        refillReceptionId, patientId, visitId,
      });
      if (!isCurrent()) return false;
      if (outpatientEmr == null) {
        options.notify?.(refillTemplateMissing, 'error');
        return false;
      }
      const resolved = resolveVoiceOutpatientEmrStartContext({ idVis: visitId, outpatientEmr });
      if (resolved.kind !== 'ready') {
        options.notify?.('HIS 返回的门诊模板不完整，请在 HIS 打开当前病历后重试复诊配药。', 'error');
        return false;
      }
      chronicRefillContext.value = {
        ...resolved.context, templateBindingSource: 'reception', displayOrgName: encounter.displayOrgName,
      };
      return 'his-template';
    } catch {
      if (isCurrent()) options.notify?.('读取本次 HIS 病历模板失败，请在 HIS 打开当前病历后重试复诊配药。', 'error');
      return false;
    }
  }

  async function prepareFromStartVoice(payload: unknown): Promise<boolean> {
    const current = startContext.value;
    if (current && current.visitId === getPatientContextVisitId(options.currentPatient.value)
      && chronicRefillContext.value?.template.requestId === current.template.requestId) {
      return refreshTemplate();
    }
    const resolution = resolveVoiceOutpatientEmrStartContext(payload);
    if (resolution.kind !== 'none') requiresHisTemplate.value = true;
    const sameVisit = resolution.kind === 'ready'
      && getPatientContextAnchorId(options.currentPatient.value) === resolution.context.visitId;
    if (resolution.kind !== 'ready' || !sameVisit) {
      startContext.value = null;
      if (reception?.reopenedVoice) reception = { ...reception, reopenedVoice: undefined };
      clearVoiceOutpatientEmrRecordDraftCache();
      if (resolution.kind === 'none' && templateMode.value === 'fixed') return true;
      const reason = resolution.kind === 'invalid' ? resolution.message
        : resolution.kind === 'none' ? '未取得本次 HIS 病历模板，请在 HIS 打开当前病历后重试语音问诊。'
          : '动态门诊模板与当前接诊就诊不一致，已拒绝启动语音问诊。';
      options.notify?.(reason, 'error');
      return false;
    }
    const displayOrgName = getFeedbackActor().orgName;
    const session = {
      ...resolution.context,
      ...(displayOrgName ? { displayOrgName } : {}),
    };
    startContext.value = session;
    // Retain the reception ticket separately from this voice request's writeback binding.
    if (reception) reception = { ...reception, reopenedVoice: { kind: 'ready', context: session }, displayOrgName: displayOrgName ?? undefined };
    return refreshTemplate();
  }

  async function refreshTemplate(): Promise<boolean> {
    const session = startContext.value;
    if (!session) return true;
    const patientId = getPatientContextId(options.currentPatient.value);
    const isCurrent = () => startContext.value === session
      && getPatientContextAnchorId(options.currentPatient.value) === session.visitId
      && getPatientContextId(options.currentPatient.value) === patientId;
    try {
      // Every accepted start reads the server, even for the same template and request.
      await prepareVoiceOutpatientRecognitionTemplate(session, [], isCurrent);
    } catch (error) {
      if (isCurrent()) {
        console.error('[VoiceOutpatientEmr] Template synchronization failed at voice start:', error);
        options.notify?.('门诊模板同步失败，可继续录音，确认转写后将重试。', 'error');
      }
    }
    return isCurrent();
  }

  watch([
    () => getPatientContextId(options.currentPatient.value),
    () => getPatientContextVisitId(options.currentPatient.value),
  ], ([patientId, visitId]) => {
    if (startContext.value || chronicRefillContext.value) clearVoiceOutpatientEmrRecordDraftCache();
    startContext.value = null;
    chronicRefillContext.value = null;
    // A newly received template can precede hydration of its own patient and visit.
    if (reception && reception.patientId === patientId && (!reception.visitId || reception.visitId === visitId)) {
      reception.visitId = visitId;
    } else {
      reception = null;
      requiresHisTemplate.value = false;
    }
  }, { flush: 'sync' });

  return {
    templateMode,
    startContext: computed(() => startContext.value),
    chronicRefillContext: computed(() => chronicRefillContext.value),
    receiveTemplate,
    rememberVoiceForChronicRefill,
    prepareChronicRefillTemplate,
    hasTemplateContinuation: computed(() => Boolean(startContext.value)),
    deferredWritebackRequestId: computed(() => startContext.value?.template.requestId || ''),
    prepareFromStartVoice,
    refreshTemplate,
    discardRound,
    clear,
  };
}

export type VoiceOutpatientEmrWorkflow = ReturnType<typeof useVoiceOutpatientEmrWorkflow>;
