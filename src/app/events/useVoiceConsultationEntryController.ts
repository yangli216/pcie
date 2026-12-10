import type { Ref } from 'vue';
import type { ViewType } from '@/constants/windowSizes';
import type { AppPatient } from '@/types/appState';
import { getPatientContextId, getPatientContextVisitId } from '@/utils/patientContext';
import { buildReceptionPatientDraft } from '@features/reception';
import { trackApiCall } from '@/services/operationTracker';
import { trackVoiceConsultationEntry } from '@/services/featureUsageEntryTracker';
import type { SessionAssistPayload } from './useReceptionController';

interface VoiceConsultationEntryOptions {
  currentPatient: Ref<AppPatient | null>;
  currentView: Ref<ViewType>;
  isWorking: Ref<boolean>;
  hasActiveVoiceResult: () => boolean;
  isVoiceResultVisible?: () => boolean;
  ensureReceptionContext: (payload: SessionAssistPayload | null) => Promise<boolean>;
  mergeCurrentPatient: (payload: SessionAssistPayload | null) => void;
  prepareVoiceOutpatientEmr?: (payload: unknown) => boolean | Promise<boolean>;
  rememberVoiceForChronicRefill?: (payload: unknown) => void;
  refreshVoiceOutpatientEmr?: () => Promise<boolean>;
  openVoiceConsultation: () => Promise<void>;
  openVoiceEntry: () => Promise<unknown>;
}

interface IncomingStart {
  patientId: string;
  visitId: string;
  refill?: () => Promise<void>;
  completion?: Promise<void>;
}

/** Keeps repeated HIS entry requests from replacing an unfinished voice workspace. */
export function useVoiceConsultationEntryController(options: VoiceConsultationEntryOptions) {
  let pendingStart: IncomingStart | null = null;
  let pendingReopen: { start: IncomingStart; done: Promise<boolean>; click?: Promise<void> } | null = null;
  let cancellationVersion = 0;

  function cancelPendingStart(): void {
    cancellationVersion += 1;
    pendingStart = null;
    pendingReopen = null;
  }

  function matchesCurrentEncounter(start: IncomingStart): boolean {
    const patient = options.currentPatient.value;
    const patientId = getPatientContextId(patient);
    return Boolean(patientId)
      && (!start.patientId || start.patientId === patientId)
      && (!start.visitId || start.visitId === getPatientContextVisitId(patient));
  }

  function capturing(): boolean {
    return options.isWorking.value && options.currentView.value === 'voice-interaction';
  }

  async function reopenCurrent(payload: SessionAssistPayload | null): Promise<void> {
    if (capturing()) {
      await options.refreshVoiceOutpatientEmr?.();
    } else if (options.hasActiveVoiceResult()) {
      trackVoiceConsultationEntry({ patient: options.currentPatient.value, payload });
      if (!options.isWorking.value || options.currentView.value !== 'voice-consultation'
        || options.isVoiceResultVisible?.() === false) {
        await options.openVoiceConsultation();
      }
    }
  }

  function openChronicRefill(open: () => Promise<void>): Promise<void> {
    const reopen = pendingReopen;
    if (reopen && matchesCurrentEncounter(reopen.start)) {
      const version = cancellationVersion;
      reopen.click ??= reopen.done.then(ok => {
        if (ok && version === cancellationVersion && matchesCurrentEncounter(reopen.start)) return open();
      });
      return reopen.click;
    }
    const start = pendingStart;
    if (!start?.completion || !matchesCurrentEncounter(start) || options.hasActiveVoiceResult()) return open();
    // Reception publishes the capsule before the incoming start has finished binding the HIS template.
    start.refill ??= open;
    return start.completion;
  }

  async function handleStartVoice(payload: SessionAssistPayload | null): Promise<void> {
    const incoming = buildReceptionPatientDraft(payload);
    const incomingPatientId = getPatientContextId(incoming);
    trackApiCall('his_start_voice', true, undefined, { patientId: incomingPatientId || undefined });
    const current = options.currentPatient.value;
    const currentId = getPatientContextId(current);
    const patientId = incomingPatientId || currentId;
    const start: IncomingStart = {
      patientId,
      visitId: getPatientContextVisitId(incoming) || (patientId === currentId ? getPatientContextVisitId(current) : ''),
    };
    if (matchesCurrentEncounter(start) && (capturing() || options.hasActiveVoiceResult())) {
      const version = cancellationVersion;
      const firstReopen = pendingReopen && matchesCurrentEncounter(pendingReopen.start);
      const done = (async () => {
        if (!await options.ensureReceptionContext(payload) || version !== cancellationVersion || !matchesCurrentEncounter(start)) return false;
        if (!firstReopen) options.rememberVoiceForChronicRefill?.(payload);
        await reopenCurrent(payload);
        return true;
      })();
      if (firstReopen) {
        await done;
        return;
      }
      const reopen = { start, done };
      pendingReopen = reopen;
      try {
        await done;
      } finally {
        if (pendingReopen === reopen) pendingReopen = null;
      }
      return;
    }
    const previous = pendingStart;
    let receptionEnsured = false;
    if (previous?.completion) {
      if (previous.patientId === start.patientId && previous.visitId === start.visitId) return previous.completion;
      // A rejected request for another encounter must not supersede the accepted one.
      const version = cancellationVersion;
      receptionEnsured = await options.ensureReceptionContext(payload);
      if (!receptionEnsured || version !== cancellationVersion) return;
    }
    pendingStart = start;
    try {
      start.completion = finishStart(start, payload, receptionEnsured);
      await start.completion;
    } finally {
      if (pendingStart === start) pendingStart = null;
    }
  }

  async function finishStart(start: IncomingStart, payload: SessionAssistPayload | null, receptionEnsured: boolean): Promise<void> {
    const success = receptionEnsured || await options.ensureReceptionContext(payload);
    if (pendingStart !== start) return;
    const hasActiveResult = options.hasActiveVoiceResult();
    if (!success) return;

    const sameEncounter = matchesCurrentEncounter(start);

    if (capturing() || (sameEncounter && hasActiveResult)) {
      if (sameEncounter) await reopenCurrent(payload);
      return;
    }

    options.mergeCurrentPatient(payload);
    const voiceReady = !options.prepareVoiceOutpatientEmr || await options.prepareVoiceOutpatientEmr(payload);
    if (pendingStart !== start || !matchesCurrentEncounter(start)) return;
    if (!hasActiveResult && options.hasActiveVoiceResult()) return;
    // A capsule click has its own authorized lookup even if this voice start supplied no template.
    if (!voiceReady && (!start.refill || (payload && 'outpatientEmr' in payload))) return;
    trackVoiceConsultationEntry({ patient: options.currentPatient.value, payload });
    pendingStart = null;
    if (start.refill) {
      await start.refill();
      return;
    }
    await options.openVoiceEntry();
  }

  async function handleVoiceDeepLink(url: string): Promise<void> {
    let payload: SessionAssistPayload | null = null;
    try {
      const data = new URL(url).searchParams.get('data');
      if (data) {
        const decoded: unknown = JSON.parse(data);
        if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return;
        payload = decoded as SessionAssistPayload;
      }
    } catch (error) {
      console.warn('[VoiceEntry] Invalid voice deep link payload', error);
      return;
    }
    await handleStartVoice(payload);
  }

  return { handleStartVoice, handleVoiceDeepLink, openChronicRefill, cancelPendingStart };
}
