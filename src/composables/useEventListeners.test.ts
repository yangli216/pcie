// @vitest-environment jsdom
import { createApp, ref, type App } from 'vue';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { listen } from '@tauri-apps/api/event';
import { onOpenUrl } from '@tauri-apps/plugin-deep-link';
import type { ViewType } from '@/constants/windowSizes';
import { buildPatientContext } from '@/utils/patientContext';
import { useReceptionSessionController } from '@features/reception/model/useReceptionSessionController';
import { fetchOutpatientFollowUpContext } from '@features/outpatient-follow-up/api/outpatientFollowUpContext';
import { assessChronicRefillCandidate, generateChronicRefillRecord } from '@features/reception-risk';
import { useEventListeners } from './useEventListeners';

vi.mock('@tauri-apps/api/event', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tauri-apps/api/event')>(),
  listen: vi.fn(async () => vi.fn()),
}));
vi.mock('@tauri-apps/plugin-deep-link', () => ({ onOpenUrl: vi.fn(async () => vi.fn()) }));
vi.mock('@/services/operationTracker', () => ({ trackApiCall: vi.fn(), trackError: vi.fn() }));
vi.mock('@/services/featureUsageEntryTracker', () => ({ trackVoiceConsultationEntry: vi.fn() }));

vi.mock('@/services/his', async (original) => ({
  ...await original<typeof import('@/services/his')>(), getHisAdapter: () => null,
}));
vi.mock('@/services/medicalData', () => ({ medicalDataService: { beginAvailableExamLabReception: vi.fn() } }));
vi.mock('@/services/llm', async (original) => ({
  ...await original<typeof import('@/services/llm')>(), analyzePatientRisks: vi.fn(async () => []),
}));
vi.mock('@features/patient-memory', () => ({ usePatientMemorySync: () => ({ syncForPatient: vi.fn() }) }));
vi.mock('@features/outpatient-follow-up/api/outpatientFollowUpContext', async (original) => ({
  ...await original<typeof import('@features/outpatient-follow-up/api/outpatientFollowUpContext')>(),
  fetchOutpatientFollowUpContext: vi.fn(),
}));
vi.mock('@features/reception-risk', async (original) => ({
  ...await original<typeof import('@features/reception-risk')>(),
  generateChronicRefillRecord: vi.fn(),
  assessChronicRefillCandidate: vi.fn(),
}));

const opportunity = {
  type: 'chronic-refill' as const,
  candidate: {
    diagnosis: '高血压', diagnoses: ['高血压'], diagnosisGroups: ['高血压'], medications: [], chronicVisitCount: 1,
    chronicVisits: [], diagnosisEvidenceText: '', medicationEvidenceText: '', evidenceText: '',
  },
};

let app: App | undefined;
beforeEach(() => vi.clearAllMocks());
afterEach(() => { app?.unmount(); });

async function mountEntry(resizeReceptionCapsule = vi.fn(async () => {})) {
  const currentView = ref<ViewType>('reception-capsule');
  const isWorking = ref(true);
  const hasActiveVoiceResult = ref(false);
  const openVoiceConsultation = vi.fn(async () => {
    currentView.value = 'voice-consultation';
    isWorking.value = true;
  });
  const patient = { idPi: 'SYN-P1', idVis: 'SYN-V1' };
  const currentPatient = ref(buildPatientContext({ payload: patient, receptionEnsured: true }));
  let finishPreparation!: (ready: boolean) => void;
  const prepareVoiceOutpatientEmr = vi.fn(() => new Promise<boolean>(resolve => { finishPreparation = resolve; }));
  const refreshVoiceOutpatientEmr = vi.fn(async () => true);
  const clearVoiceOutpatientEmr = vi.fn();
  const showToast = vi.fn();
  const openReportInterpretation = vi.fn();
  const startVoiceInteraction = vi.fn(async () => { currentView.value = 'voice-interaction'; });
  const session = useReceptionSessionController(currentPatient);
  const begin = vi.fn(async () => 'SYN-ROUND');
  let listeners!: ReturnType<typeof useEventListeners>;
  app = createApp({
    setup() {
      listeners = useEventListeners({
        currentView, currentPatient, isWorking, showToast, prepareVoiceOutpatientEmr, refreshVoiceOutpatientEmr, clearVoiceOutpatientEmr,
        appWindow: ref(null), transitioning: ref(false), isHovered: ref(false), hoveredBtnIndex: ref(-1),
        ringMenuRef: ref(null), inpatientEmrRequest: ref(null), exiting: ref(false), resizeTimeoutRef: ref(null),
        receptionSession: session, bindChronicRefillTemplate: async () => 'fixed',
        handleWindowMove: vi.fn(), persistCurrentWindowSize: vi.fn(),
        workMode: { enterWorkMode: vi.fn(), openReceptionCapsule: vi.fn(), resizeReceptionCapsule, exitWork: vi.fn() },
        navigation: {
          openConsultation: vi.fn(), openVoiceConsultation, openTreatmentPlan: vi.fn(),
          openOutpatientFollowUp: vi.fn(), openReportInterpretation, openInpatientEmr: vi.fn(),
          openDifferentialDiagnosis: vi.fn(), startVoiceInteraction,
        },
        generatedClinicalResultSession: {
          begin, updateProgress: vi.fn(), updatePartial: vi.fn(), complete: vi.fn(), fail: vi.fn(),
        },
        resetVoiceSessionState: vi.fn(), clearVoiceConsultationCache: vi.fn(), clearMinimizedConsultationSessions: vi.fn(),
        hasCachedVoiceResult: () => false, hasActiveVoiceResult: () => hasActiveVoiceResult.value, queueConsultationAssistTrigger: vi.fn(),
      });
      return () => null;
    },
  });
  app.mount(document.createElement('div'));
  await listeners.registerAllListeners();
  const event = 'start-voice-consultation';
  const handle = vi.mocked(listen).mock.calls.find(([name]) => name === event)?.[1];
  if (!handle) throw new Error('Missing start-voice listener');

  const template = {
    requestId: 'SYN-REQ-1', templateId: 'SYN-TPL-1', templateName: '合成模板',
    templateHtml: '<p>合成模板</p>', templateDefinition: '[]', targetFieldIds: ['field'],
  };
  return {
    currentView, currentPatient, isWorking, hasActiveVoiceResult, handle, event, template, patient,
    prepareVoiceOutpatientEmr, refreshVoiceOutpatientEmr, clearVoiceOutpatientEmr, showToast,
    finishPreparation: () => finishPreparation(true), startVoiceInteraction, openVoiceConsultation,
    listeners, session, begin, openReportInterpretation,
  };
}

it('keeps the active patient and template across repeated capture and result entry events', async () => {
  const { currentView, currentPatient, isWorking, hasActiveVoiceResult, handle, event, template, patient,
    prepareVoiceOutpatientEmr, refreshVoiceOutpatientEmr, clearVoiceOutpatientEmr, showToast,
    finishPreparation, startVoiceInteraction, openVoiceConsultation } = await mountEntry();
  const first = { ...patient, outpatientEmr: template };
  handle({ event, id: 1, payload: first });
  await vi.waitFor(() => expect(prepareVoiceOutpatientEmr).toHaveBeenCalledOnce());
  expect(startVoiceInteraction).not.toHaveBeenCalled();
  finishPreparation();
  await vi.waitFor(() => expect(startVoiceInteraction).toHaveBeenCalledOnce());
  expect(prepareVoiceOutpatientEmr).toHaveBeenCalledWith(first);
  const activePatient = currentPatient.value;

  handle({ event, id: 2, payload: { ...first, outpatientEmr: { ...template, templateId: 'SYN-TPL-2' } } });
  handle({ event, id: 3, payload: patient });
  handle({ event, id: 4, payload: { idPi: 'SYN-P2', idVis: 'SYN-V2' } });
  await Promise.resolve();

  expect(currentPatient.value).toBe(activePatient);
  expect(prepareVoiceOutpatientEmr).toHaveBeenCalledOnce();
  expect(refreshVoiceOutpatientEmr).toHaveBeenCalledTimes(2);
  expect(clearVoiceOutpatientEmr).not.toHaveBeenCalled();
  expect(startVoiceInteraction).toHaveBeenCalledOnce();
  const handleDeepLink = vi.mocked(onOpenUrl).mock.calls[0]?.[0];
  if (!handleDeepLink) throw new Error('Missing deep link listener');
  handleDeepLink([`med-hermes://voice-consultation?data=${encodeURIComponent(JSON.stringify(first))}`]);
  await Promise.resolve();
  expect(prepareVoiceOutpatientEmr).toHaveBeenCalledOnce();
  expect(clearVoiceOutpatientEmr).not.toHaveBeenCalled();
  expect(startVoiceInteraction).toHaveBeenCalledOnce();
  expect(currentPatient.value).toBe(activePatient);
  expect(showToast).toHaveBeenCalledWith('当前已接诊其他患者，请先结束当前就诊', 'error');

  // The production event listener must consult live state after capture finishes.
  currentView.value = 'voice-consultation';
  hasActiveVoiceResult.value = true;
  handle({ event, id: 5, payload: patient });
  handle({ event, id: 6, payload: { ...first, outpatientEmr: { ...template, requestId: 'SYN-REQ-2' } } });
  await Promise.resolve();
  expect(openVoiceConsultation).not.toHaveBeenCalled();
  expect(prepareVoiceOutpatientEmr).toHaveBeenCalledOnce();
  expect(startVoiceInteraction).toHaveBeenCalledOnce();
  expect(currentPatient.value).toBe(activePatient);

  isWorking.value = false;
  handle({ event, id: 7, payload: null });
  await vi.waitFor(() => expect(openVoiceConsultation).toHaveBeenCalledOnce());
  expect(currentView.value).toBe('voice-consultation');
  expect(currentPatient.value).toBe(activePatient);
  expect(prepareVoiceOutpatientEmr).toHaveBeenCalledOnce();
  expect(clearVoiceOutpatientEmr).not.toHaveBeenCalled();
  expect(startVoiceInteraction).toHaveBeenCalledOnce();
});

it('defers a capsule confirmation made during native resize in the initial automatic reception', async () => {
  let finishResize!: () => void;
  const resizeReceptionCapsule = vi.fn(() => new Promise<void>(resolve => { finishResize = resolve; }));
  const ctx = await mountEntry(resizeReceptionCapsule);
  ctx.currentPatient.value = null;
  vi.mocked(assessChronicRefillCandidate).mockReturnValueOnce(opportunity.candidate);
  const incoming = { ...ctx.patient, outpatientEmr: ctx.template };
  ctx.handle({ event: ctx.event, id: 1, payload: incoming });
  await vi.waitFor(() => expect(resizeReceptionCapsule).toHaveBeenCalledOnce());
  expect(ctx.session.getOpportunity('chronic-refill')).toBeTruthy();
  const click = ctx.listeners.confirmChronicRefill({ conditionIds: [] });
  expect(ctx.prepareVoiceOutpatientEmr).not.toHaveBeenCalled();
  expect(ctx.begin).not.toHaveBeenCalled();
  finishResize();
  await vi.waitFor(() => expect(ctx.prepareVoiceOutpatientEmr).toHaveBeenCalledWith(incoming));
  expect(ctx.begin).not.toHaveBeenCalled();
  ctx.finishPreparation();
  await click;
  expect(ctx.begin).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ channel: 'chronic-refill' }));
  expect(generateChronicRefillRecord).toHaveBeenCalledOnce();
  expect(ctx.startVoiceInteraction).not.toHaveBeenCalled();
});

it.each(['available', 'replaced'] as const)('uses the selected refill opportunity when it is %s after HIS template preparation', async (status) => {
  const ctx = await mountEntry();
  ctx.session.replaceOpportunity('chronic-refill', opportunity);
  const incoming = { ...ctx.patient, outpatientEmr: ctx.template };
  ctx.handle({ event: ctx.event, id: 1, payload: incoming });
  await vi.waitFor(() => expect(ctx.prepareVoiceOutpatientEmr).toHaveBeenCalledWith(incoming));
  const firstClick = ctx.listeners.confirmChronicRefill({ conditionIds: [] });
  const secondClick = ctx.listeners.confirmChronicRefill({ conditionIds: [] });
  expect(ctx.begin).not.toHaveBeenCalled();
  if (status === 'replaced') ctx.session.replaceOpportunity('chronic-refill', { ...opportunity });
  ctx.finishPreparation();
  await Promise.all([firstClick, secondClick]);
  if (status === 'available') {
    expect(ctx.begin).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ channel: 'chronic-refill' }));
    expect(generateChronicRefillRecord).toHaveBeenCalledOnce();
  } else {
    expect(ctx.begin).not.toHaveBeenCalled();
    expect(generateChronicRefillRecord).not.toHaveBeenCalled();
  }
  expect(ctx.startVoiceInteraction).not.toHaveBeenCalled();
});

it('drops a queued capsule click after the doctor explicitly abandons the active voice workspace', async () => {
  const ctx = await mountEntry();
  ctx.session.replaceOpportunity('chronic-refill', opportunity);
  ctx.hasActiveVoiceResult.value = true;
  ctx.handle({ event: ctx.event, id: 1, payload: { ...ctx.patient, outpatientEmr: ctx.template } });
  const click = ctx.listeners.confirmChronicRefill({ conditionIds: [] });
  ctx.listeners.cancelPendingChronicRefill();
  await click;
  expect(ctx.begin).not.toHaveBeenCalled();
  expect(generateChronicRefillRecord).not.toHaveBeenCalled();
});

it.each([true, false])('preserves a completed refill when a pending report eligibility check returns %s', async (eligible) => {
  const ctx = await mountEntry();
  ctx.session.replaceOpportunity('chronic-refill', opportunity);
  let finishReport!: (value: Awaited<ReturnType<typeof fetchOutpatientFollowUpContext>>) => void;
  vi.mocked(fetchOutpatientFollowUpContext).mockImplementationOnce(() => new Promise(resolve => { finishReport = resolve; }));
  ctx.handle({ event: ctx.event, id: 1, payload: { ...ctx.patient, outpatientEmr: ctx.template } });
  await vi.waitFor(() => expect(ctx.prepareVoiceOutpatientEmr).toHaveBeenCalledOnce());
  ctx.currentPatient.value!.hasReportedLabOrExamResults = true;
  ctx.finishPreparation();
  await vi.waitFor(() => expect(fetchOutpatientFollowUpContext).toHaveBeenCalledOnce());
  await ctx.listeners.confirmChronicRefill({ conditionIds: [] });
  expect(ctx.begin).toHaveBeenCalledOnce();
  finishReport(eligible ? {
    followUpEligible: true, source: { visitId: 'SYN-V1' }, medicalRecordText: '合成历史', labReports: [],
    examReports: [], ineligibleReason: null,
  } as Awaited<ReturnType<typeof fetchOutpatientFollowUpContext>> : null);
  await Promise.resolve();
  expect(ctx.openReportInterpretation).not.toHaveBeenCalled();
  expect(ctx.startVoiceInteraction).not.toHaveBeenCalled();
});
