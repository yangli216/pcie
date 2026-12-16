import type { Ref } from 'vue';
import type { HisOutpatientFollowUpContext } from '@/services/his/types';
import type { ReportFollowUpAssessment } from '@/types/reportInterpretation';
import type { AppPatient } from '@/types/appState';
import { getPatientContextAnchorId, getPatientContextId } from '@/utils/patientContext';
import type {
  ClinicalResultGenerationStage,
  ClinicalResultInput,
} from '@features/clinical-result';
import {
  getChronicRefillConditionOptions,
  scopeChronicRefillCandidate,
  type ChronicRefillCandidate,
} from '@features/reception-risk/lib/chronicRefillAssessment';
import { chronicRefillTimingTracker } from '@features/reception-risk/model/chronicRefillTimingTracker';
import type { ChronicRefillRecordGenerationOptions } from '@features/reception-risk/api/chronicRefillRecord';
import type { ChronicRefillSelection } from '@features/reception-risk/lib/chronicRefillMedicationAttribution';
import { hasPatientReportedLabOrExamResults } from '../lib/reportedApplyResults';
import type { ReceptionSessionController } from './useReceptionSessionController';
import type {
  OutpatientVoiceEntryDecision,
  ReceptionOpportunity,
  RouteVoiceTranscript,
} from '../types';
import { resolveVoiceChronicRefillRoute, screenVoiceChronicRefill } from '../lib/voiceChronicRefillRouting';
import { classifyVoiceChronicRefillIntent } from '../api/voiceChronicRefillIntent';

type ChronicRefillEntrySource = 'reception-capsule' | 'voice-transcript';

interface ResolveVoiceEntryOptions {
  hasCachedResult: boolean;
  fetchFollowUpContext: () => Promise<HisOutpatientFollowUpContext | null>;
}

export async function resolveOutpatientVoiceEntry(
  options: ResolveVoiceEntryOptions,
): Promise<OutpatientVoiceEntryDecision> {
  if (options.hasCachedResult) {
    return { type: 'restore-voice-result' };
  }

  const context = await options.fetchFollowUpContext();
  if (context?.followUpEligible) {
    return { type: 'report-follow-up', context };
  }

  return { type: 'voice-capture' };
}

export interface OutpatientScenarioRouterOptions {
  currentPatient: Ref<AppPatient | null>;
  session: ReceptionSessionController;
  hasCachedVoiceResult: (patient?: AppPatient | null) => boolean;
  fetchFollowUpContext?: (patient: AppPatient | null) => Promise<HisOutpatientFollowUpContext | null>;
  applyFollowUpContext: (context: HisOutpatientFollowUpContext) => void;
  generateChronicRefillRecord: (
    patient: AppPatient,
    candidate: ChronicRefillCandidate,
    options?: ChronicRefillRecordGenerationOptions,
  ) => Promise<ClinicalResultInput>;
  beginGeneratedClinicalResult: (input: {
    channel: 'chronic-refill';
    message: string;
    stage: 'preparing-context';
  }) => Promise<string>;
  updateGeneratedClinicalResultProgress: (sessionId: string, progress: {
    message: string;
    stage: ClinicalResultGenerationStage;
  }) => boolean;
  updateGeneratedClinicalResultPartial: (sessionId: string, result: ClinicalResultInput) => boolean;
  completeGeneratedClinicalResult: (sessionId: string, result: ClinicalResultInput) => boolean;
  failGeneratedClinicalResult: (sessionId: string, message: string) => boolean;
  resetVoiceSessionState: () => void;
  openOutpatientFollowUp: () => Promise<void>;
  openReportInterpretation: () => Promise<void>;
  startVoiceInteraction: (options?: { skipCacheRestore?: boolean }) => Promise<void>;
  requestChronicRefillScopeSelection?: () => Promise<void>;
  showToast: (message: string, type?: 'success' | 'error' | 'info') => void;
  trackError: (name: string, error: unknown) => void;
}

export function useOutpatientScenarioRouter(options: OutpatientScenarioRouterOptions) {
  const {
    currentPatient,
    session,
    hasCachedVoiceResult,
    fetchFollowUpContext,
    applyFollowUpContext,
    generateChronicRefillRecord,
    beginGeneratedClinicalResult,
    updateGeneratedClinicalResultProgress,
    updateGeneratedClinicalResultPartial,
    completeGeneratedClinicalResult,
    failGeneratedClinicalResult,
    resetVoiceSessionState,
    openOutpatientFollowUp,
    openReportInterpretation,
    startVoiceInteraction,
    requestChronicRefillScopeSelection,
    showToast,
    trackError,
  } = options;

  function isCurrentOpportunity(
    opportunity: ReceptionOpportunity,
    patientAnchorId: string,
  ): boolean {
    return getPatientContextAnchorId(currentPatient.value) === patientAnchorId
      && session.getOpportunity(opportunity.type) === opportunity;
  }

  async function confirmChronicRefill(
    selection: ChronicRefillSelection | string[] = [],
    entrySource: ChronicRefillEntrySource = 'reception-capsule',
  ): Promise<void> {
    const patient = currentPatient.value;
    const opportunity = session.getOpportunity('chronic-refill');
    if (
      !patient
      || opportunity?.type !== 'chronic-refill'
      || session.executingOpportunity.value
    ) {
      return;
    }

    const patientAnchorId = getPatientContextAnchorId(patient);
    let generationSessionId = '';
    session.setExecutingOpportunity('chronic-refill');
    try {
      const conditionOptions = getChronicRefillConditionOptions(opportunity.candidate);
      const selectedConditionIds = Array.isArray(selection)
        ? selection
        : selection.conditionIds;
      const resolvedConditionIds = selectedConditionIds.length > 0
        ? selectedConditionIds
        : (conditionOptions.length === 1 ? [conditionOptions[0].id] : []);
      const scopedCandidate = scopeChronicRefillCandidate(
        opportunity.candidate,
        resolvedConditionIds,
      );
      if (!scopedCandidate) {
        showToast('请先选择本次需要续方的慢病', 'info');
        return;
      }
      const diagnosisText = scopedCandidate.diagnoses.join('、');
      generationSessionId = await beginGeneratedClinicalResult({
        channel: 'chronic-refill',
        stage: 'preparing-context',
        message: `正在读取${diagnosisText}历史资料与院内药品`,
      });
      if (!isCurrentOpportunity(opportunity, patientAnchorId)) return;
      const timing = chronicRefillTimingTracker.start(generationSessionId);
      const result = await generateChronicRefillRecord(patient, scopedCandidate, {
        sessionId: generationSessionId,
        timing,
        entrySource,
        onProgress: (stage) => {
          if (!isCurrentOpportunity(opportunity, patientAnchorId)) return;
          updateGeneratedClinicalResultProgress(generationSessionId, {
            stage,
            message: stage === 'generating-content'
              ? `正在生成${diagnosisText}病历与核查项`
              : '正在整理诊断与用药方案',
          });
        },
        onPartial: (partialResult) => {
          if (!isCurrentOpportunity(opportunity, patientAnchorId)) return;
          updateGeneratedClinicalResultPartial(generationSessionId, partialResult);
        },
      });
      if (!isCurrentOpportunity(opportunity, patientAnchorId)) {
        return;
      }
      if (!completeGeneratedClinicalResult(generationSessionId, result)) return;
      showToast('复诊配药病历与核查项已生成，请核查后回写', 'success');
    } catch (error) {
      if (!isCurrentOpportunity(opportunity, patientAnchorId)) {
        return;
      }
      trackError('generate_chronic_refill_result_failed', error);
      if (generationSessionId) {
        chronicRefillTimingTracker.get(generationSessionId)?.finish('failed');
        failGeneratedClinicalResult(generationSessionId, '慢病复诊结果生成失败，请收起页面后重试');
      }
      showToast('生成复诊配药结果失败，请稍后重试', 'error');
    } finally {
      if (
        isCurrentOpportunity(opportunity, patientAnchorId)
        && session.executingOpportunity.value === 'chronic-refill'
      ) {
        session.setExecutingOpportunity(null);
      }
    }
  }

  let voiceRouteSequence = 0;

  const routeVoiceTranscript: RouteVoiceTranscript = async (transcript, isCurrentVoiceRound) => {
    const sequence = ++voiceRouteSequence;
    if (!isCurrentVoiceRound()) return 'stale';
    const patient = currentPatient.value;
    const opportunity = session.getOpportunity('chronic-refill');
    if (!patient || opportunity?.type !== 'chronic-refill') return 'continue';

    const patientAnchorId = getPatientContextAnchorId(patient);
    const patientId = getPatientContextId(patient);
    const isCurrent = () => sequence === voiceRouteSequence
      && isCurrentVoiceRound()
      && getPatientContextId(currentPatient.value) === patientId
      && isCurrentOpportunity(opportunity, patientAnchorId);
    const conditions = getChronicRefillConditionOptions(opportunity.candidate);
    const startedAt = performance.now();
    const decision = screenVoiceChronicRefill(transcript, conditions)
      ?? resolveVoiceChronicRefillRoute(await classifyVoiceChronicRefillIntent(transcript, conditions), conditions);
    if (!isCurrent()) return 'stale';
    console.info(
      `[VoiceScenario] route=${decision.type} reason=${decision.reason}`
      + ` candidateCount=${conditions.length}`
      + ` elapsedMs=${Math.round(performance.now() - startedAt)}`
      + ` scopeCount=${decision.type === 'confirm-chronic-refill' ? decision.conditionIds.length : 0}`,
    );
    if (decision.type === 'continue-ordinary-voice') return 'continue';

    if (session.executingOpportunity.value) {
      showToast('当前复诊任务正在处理中，请稍候', 'info');
      return 'handled';
    }

    if (decision.type === 'select-chronic-refill-scope') {
      if (!requestChronicRefillScopeSelection) return 'continue';
      try {
        await requestChronicRefillScopeSelection();
        if (!isCurrent()) return 'stale';
        resetVoiceSessionState();
        showToast('请确认本次需要续方的慢病范围', 'info');
        return 'handled';
      } catch (error) {
        if (!isCurrent()) return 'stale';
        trackError('open_voice_chronic_refill_scope_failed', error);
        return 'continue';
      }
    }

    chronicRefillTimingTracker.confirm();
    await confirmChronicRefill(
      { conditionIds: decision.conditionIds },
      'voice-transcript',
    );
    return 'handled';
  };

  async function confirmFollowUp(assessment?: ReportFollowUpAssessment): Promise<void> {
    const patient = currentPatient.value;
    const opportunity = session.getOpportunity('report-follow-up');
    if (
      !patient
      || opportunity?.type !== 'report-follow-up'
      || session.executingOpportunity.value
    ) {
      return;
    }

    const patientAnchorId = getPatientContextAnchorId(patient);
    session.setExecutingOpportunity('report-follow-up');
    try {
      const context = assessment
        ? { ...opportunity.context, assessment }
        : opportunity.context;
      session.replaceOpportunity('report-follow-up', { type: 'report-follow-up', context });
      applyFollowUpContext(context);
      resetVoiceSessionState();
      await openOutpatientFollowUp();
    } catch (error) {
      trackError('confirm_follow_up_failed', error);
      showToast('进入回诊失败，请稍后重试', 'error');
    } finally {
      if (
        getPatientContextAnchorId(currentPatient.value) === patientAnchorId
        && session.executingOpportunity.value === 'report-follow-up'
      ) {
        session.setExecutingOpportunity(null);
      }
    }
  }

  async function confirmReportAssistant(): Promise<void> {
    const patient = currentPatient.value;
    const reportOpportunity = session.getOpportunity('report-interpretation');
    const followUpOpportunity = session.getOpportunity('report-follow-up');
    if (
      !patient
      || (!reportOpportunity && !followUpOpportunity)
      || session.executingOpportunity.value
    ) {
      return;
    }

    const patientAnchorId = getPatientContextAnchorId(patient);
    session.setExecutingOpportunity('report-interpretation');
    try {
      await openReportInterpretation();
    } catch (error) {
      if (getPatientContextAnchorId(currentPatient.value) !== patientAnchorId) return;
      trackError('confirm_report_assistant_failed', error);
      showToast('进入报告助手失败，请稍后重试', 'error');
    } finally {
      if (
        getPatientContextAnchorId(currentPatient.value) === patientAnchorId
        && session.executingOpportunity.value === 'report-interpretation'
      ) {
        session.setExecutingOpportunity(null);
      }
    }
  }

  async function openVoiceEntry(): Promise<OutpatientVoiceEntryDecision> {
    const patient = currentPatient.value;
    const patientAnchorId = getPatientContextAnchorId(patient);
    const hasCache = hasCachedVoiceResult(patient);

    if (hasCache) {
      await startVoiceInteraction({ skipCacheRestore: false });
      return { type: 'restore-voice-result' };
    }

    const opportunity = session.getOpportunity('report-follow-up');
    if (opportunity?.type === 'report-follow-up') {
      await openReportInterpretation();
      return { type: 'report-follow-up', context: opportunity.context };
    }

    if (fetchFollowUpContext && patient && hasPatientReportedLabOrExamResults(patient)) {
      const context = await fetchFollowUpContext(patient);
      if (
        context?.followUpEligible
        && getPatientContextAnchorId(currentPatient.value) === patientAnchorId
      ) {
        session.replaceOpportunity('report-follow-up', { type: 'report-follow-up', context });
        await openReportInterpretation();
        return { type: 'report-follow-up', context };
      }
    }

    if (getPatientContextAnchorId(currentPatient.value) !== patientAnchorId) {
      return { type: 'voice-capture' };
    }

    await startVoiceInteraction({
      skipCacheRestore: true,
    });
    return { type: 'voice-capture' };
  }

  return {
    confirmChronicRefill,
    confirmFollowUp,
    confirmReportAssistant,
    openVoiceEntry,
    routeVoiceTranscript,
  };
}

export type OutpatientScenarioRouter = ReturnType<typeof useOutpatientScenarioRouter>;
