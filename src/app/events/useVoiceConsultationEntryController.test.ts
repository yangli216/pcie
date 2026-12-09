// @vitest-environment jsdom
import { ref } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ViewType } from '@/constants/windowSizes';
import { buildPatientContext } from '@/utils/patientContext';
import type { ClinicalResultInput } from '@features/clinical-result';
import { useGeneratedClinicalResultSession } from '@features/consultation-result/model/useGeneratedClinicalResultSession';
import { useVoiceOutpatientEmrWorkflow } from '@features/outpatient-emr/model/useVoiceOutpatientEmrWorkflow';
import { useVoiceConsultationEntryController } from './useVoiceConsultationEntryController';

vi.mock('@/services/operationTracker', () => ({ trackApiCall: vi.fn() }));
vi.mock('@/services/featureUsageEntryTracker', () => ({ trackVoiceConsultationEntry: vi.fn() }));
vi.mock('@features/outpatient-emr/lib/voiceOutpatientEmrRecognition', () => ({
  prepareVoiceOutpatientRecognitionTemplate: vi.fn(async () => undefined),
}));

const patient = { idPi: 'SYN-P1', idVis: 'SYN-V1' };

function setup(view: ViewType = 'voice-consultation', working = true) {
  const currentPatient = ref(buildPatientContext({ payload: patient, receptionEnsured: true }));
  const currentView = ref(view);
  const isWorking = ref(working);
  const intentResult = ref<ClinicalResultInput | null>(null);
  const intentSource = ref<'llm' | 'cache' | null>(null);
  const consultationRoundId = ref<string | null>(null);
  const reset = vi.fn(() => {
    intentResult.value = null;
    intentSource.value = null;
    consultationRoundId.value = null;
  });
  const generation = useGeneratedClinicalResultSession({
    intentResult, intentSource, consultationRoundId,
    resetCurrentSession: reset,
    openResultView: async () => {},
    cloneResult: value => ({ ...value }),
  });
  const options = {
    currentPatient, currentView, isWorking,
    hasActiveVoiceResult: () => intentResult.value !== null,
    ensureReceptionContext: vi.fn(async () => true),
    mergeCurrentPatient: vi.fn((payload: Record<string, unknown> | null) => {
      currentPatient.value = buildPatientContext({ existing: currentPatient.value, payload });
    }),
    prepareVoiceOutpatientEmr: vi.fn(async () => true),
    rememberVoiceForChronicRefill: vi.fn<(payload: unknown) => void>(),
    refreshVoiceOutpatientEmr: vi.fn(async () => true),
    openVoiceConsultation: vi.fn(async () => {
      currentView.value = 'voice-consultation';
      isWorking.value = true;
    }),
    openVoiceEntry: vi.fn(async () => {}),
  };
  return {
    ...options, ...useVoiceConsultationEntryController(options),
    intentResult, intentSource, consultationRoundId, generation, reset,
  };
}

beforeEach(() => vi.clearAllMocks());

describe('repeated voice entry', () => {
  it('opens the capsule with the first voice template after a plain reception while keeping the edited voice result intact', async () => {
    const ctx = setup('reception-capsule');
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient: ctx.currentPatient });
    const template = (id: string) => ({
      ...patient,
      outpatientEmr: {
        requestId: id, templateId: 'TPL-' + id, templateName: '模板' + id,
        templateHtml: '<p>' + id + '</p>', templateDefinition: '[]', targetFieldIds: ['field-' + id],
      },
    });
    await workflow.prepareFromStartVoice(template('A'));
    const originalContext = workflow.startContext.value;
    const round = await ctx.generation.begin({ channel: 'voice', message: '生成中' });
    ctx.generation.complete(round, { ...ctx.intentResult.value!, chiefComplaint: '医生已核对的原结果' });
    const originalResult = ctx.intentResult.value;
    const discardOldReception = workflow.receiveTemplate(patient.idPi, patient);
    ctx.rememberVoiceForChronicRefill.mockImplementation(workflow.rememberVoiceForChronicRefill);
    let accept!: (accepted: boolean) => void;
    ctx.ensureReceptionContext.mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
    const start = ctx.handleStartVoice(template('B'));
    // The SDK already bound B. A faster repeated request must not install C.
    await ctx.handleStartVoice(template('C'));
    const openRefill = vi.fn(async () => {
      expect(await workflow.prepareChronicRefillTemplate(true)).toBe('his-template');
      expect(workflow.chronicRefillContext.value?.template.requestId).toBe('B');
      expect(workflow.chronicRefillContext.value).not.toHaveProperty('templateBindingSource');
    });
    const firstClick = ctx.openChronicRefill(openRefill);
    const repeatedClick = ctx.openChronicRefill(openRefill);
    expect(openRefill).not.toHaveBeenCalled();
    accept(true);
    await Promise.all([start, firstClick, repeatedClick]);
    expect(openRefill).toHaveBeenCalledOnce();
    discardOldReception();
    await ctx.handleStartVoice(template('C'));
    expect(await workflow.prepareChronicRefillTemplate(true)).toBe('his-template');
    expect(workflow.chronicRefillContext.value?.template.requestId).toBe('B');
    expect(workflow.startContext.value).toBe(originalContext);
    expect(ctx.intentResult.value).toBe(originalResult);
    expect(ctx.ensureReceptionContext).toHaveBeenCalledTimes(3);
    expect(ctx.openVoiceConsultation).toHaveBeenCalledOnce();
    expect(ctx.refreshVoiceOutpatientEmr).not.toHaveBeenCalled();
    expect(ctx.prepareVoiceOutpatientEmr).not.toHaveBeenCalled();
    expect(ctx.openVoiceEntry).not.toHaveBeenCalled();
    workflow.clear();
    expect(await workflow.prepareChronicRefillTemplate(true)).toBe(false);
    expect(workflow.chronicRefillContext.value).toBeNull();
  });

  it.each(['reception', 'template'] as const)('hands capsule refill the initial HIS template when clicked during %s', async (phase) => {
    const ctx = setup('reception-capsule');
    const payload = { ...patient, outpatientEmr: { requestId: 'SYN-NEW', templateId: 'SYN-TPL' } };
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const waitAt = phase === 'reception' ? ctx.ensureReceptionContext : ctx.prepareVoiceOutpatientEmr;
    waitAt.mockImplementation(async () => { await blocked; return true; });
    const incoming = ctx.handleStartVoice(payload);
    await vi.waitFor(() => expect(waitAt).toHaveBeenCalledOnce());
    const refill = vi.fn(async () => {
      expect(ctx.prepareVoiceOutpatientEmr).toHaveBeenCalledWith(payload);
      await ctx.generation.begin({ channel: 'chronic-refill', message: '慢病' });
    });
    const firstClick = ctx.openChronicRefill(refill);
    const secondClick = ctx.openChronicRefill(refill);
    expect(refill).not.toHaveBeenCalled();
    release();
    await Promise.all([incoming, firstClick, secondClick]);
    expect(refill).toHaveBeenCalledOnce();
    expect(ctx.intentResult.value?.channel).toBe('chronic-refill');
    expect(ctx.openVoiceEntry).not.toHaveBeenCalled();
  });

  it('runs a queued capsule lookup when a simultaneous voice start did not supply a template', async () => {
    const ctx = setup('reception-capsule');
    let finishPreparation!: (ready: boolean) => void;
    ctx.prepareVoiceOutpatientEmr.mockImplementationOnce(() => new Promise(resolve => { finishPreparation = resolve; }));
    const incoming = ctx.handleStartVoice(patient);
    await vi.waitFor(() => expect(finishPreparation).toBeDefined());
    const refill = vi.fn(async () => {});
    const click = ctx.openChronicRefill(refill);
    finishPreparation(false);
    await Promise.all([incoming, click]);
    expect(refill).toHaveBeenCalledOnce();
    expect(ctx.openVoiceEntry).not.toHaveBeenCalled();
  });

  it.each([true, false])('honors reception acceptance (%s) when an incoming patient overlaps a queued refill', async (accepted) => {
    const ctx = setup('reception-capsule');
    let finishFirst!: (ready: boolean) => void;
    ctx.prepareVoiceOutpatientEmr.mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }));
    const incoming = ctx.handleStartVoice(patient);
    await vi.waitFor(() => expect(ctx.prepareVoiceOutpatientEmr).toHaveBeenCalledOnce());
    const refill = vi.fn(async () => {});
    const click = ctx.openChronicRefill(refill);
    const second = { idPi: 'SYN-P2', idVis: 'SYN-V2' };
    ctx.ensureReceptionContext.mockResolvedValueOnce(accepted);
    await ctx.handleStartVoice(second);
    finishFirst(true);
    await Promise.all([incoming, click]);
    if (accepted) {
      expect(ctx.prepareVoiceOutpatientEmr).toHaveBeenCalledWith(second);
      expect(ctx.openVoiceEntry).toHaveBeenCalledOnce();
      expect(refill).not.toHaveBeenCalled();
    } else {
      expect(ctx.prepareVoiceOutpatientEmr).toHaveBeenCalledOnce();
      expect(ctx.openVoiceEntry).not.toHaveBeenCalled();
      expect(refill).toHaveBeenCalledOnce();
    }
  });

  it('does not launch a queued capsule action or recording after the encounter stops', async () => {
    const ctx = setup('reception-capsule');
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    ctx.prepareVoiceOutpatientEmr.mockImplementation(async () => { await blocked; return true; });
    const incoming = ctx.handleStartVoice(patient);
    await vi.waitFor(() => expect(ctx.prepareVoiceOutpatientEmr).toHaveBeenCalledOnce());
    const refill = vi.fn(async () => {});
    const click = ctx.openChronicRefill(refill);
    ctx.cancelPendingStart();
    release();
    await Promise.all([incoming, click]);
    expect(refill).not.toHaveBeenCalled();
    expect(ctx.openVoiceEntry).not.toHaveBeenCalled();
  });

  it('leaves a result opened independently during template preparation intact', async () => {
    const ctx = setup('reception-capsule');
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    ctx.prepareVoiceOutpatientEmr.mockImplementation(async () => { await blocked; return true; });
    const incoming = ctx.handleStartVoice(patient);
    await vi.waitFor(() => expect(ctx.prepareVoiceOutpatientEmr).toHaveBeenCalledOnce());
    const round = await ctx.generation.begin({ channel: 'chronic-refill', message: '慢病' });
    ctx.generation.complete(round, { ...ctx.intentResult.value!, chiefComplaint: '医生核对的病历' });
    release();
    await incoming;
    expect(ctx.consultationRoundId.value).toBe(round);
    expect(ctx.intentResult.value?.chiefComplaint).toBe('医生核对的病历');
    expect(ctx.openVoiceEntry).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'visible results', view: 'voice-consultation', working: true },
    { name: 'floating ball', view: 'voice-consultation', working: false },
    { name: 'reception capsule', view: 'reception-capsule', working: true },
  ] as const)(
    'keeps an unfinished generation and its round when reopening from $name', async ({ view, working }) => {
      const ctx = setup(view, working);
      const round = await ctx.generation.begin({ channel: 'voice', message: '合成病历生成中' });
      ctx.generation.updatePartial(round, {
        ...ctx.intentResult.value!, chiefComplaint: '合成主诉',
        generation: { status: 'streaming', readySections: ['record_core'] },
      });
      const intermediate = ctx.intentResult.value;
      const patientBefore = ctx.currentPatient.value;
      for (const payload of [patient, null, { patientId: patient.idPi }, {
        ...patient, outpatientEmr: { requestId: 'SYN-NEW-REQUEST', templateId: 'SYN-NEW-TEMPLATE' },
      }]) await ctx.handleStartVoice(payload);

      expect(ctx.intentResult.value).toBe(intermediate);
      expect(ctx.currentPatient.value).toBe(patientBefore);
      expect(ctx.consultationRoundId.value).toBe(round);
      expect(ctx.reset).toHaveBeenCalledTimes(1);
      expect(ctx.currentView.value).toBe('voice-consultation');
      expect(ctx.openVoiceConsultation).toHaveBeenCalledTimes(view === 'voice-consultation' && working ? 0 : 1);
      expect(ctx.mergeCurrentPatient).not.toHaveBeenCalled();
      expect(ctx.prepareVoiceOutpatientEmr).not.toHaveBeenCalled();
      expect(ctx.refreshVoiceOutpatientEmr).not.toHaveBeenCalled();
      expect(ctx.openVoiceEntry).not.toHaveBeenCalled();
      // Original asynchronous work can still finish after the repeated entry.
      expect(ctx.generation.complete(round, { ...intermediate!, chiefComplaint: '合成病历完成' })).toBe(true);
      expect(ctx.intentResult.value?.chiefComplaint).toBe('合成病历完成');
    },
  );

  it.each(['complete', 'error'] as const)('preserves a %s result until the encounter ends', async (status) => {
    const ctx = setup();
    const round = await ctx.generation.begin({ channel: 'voice', message: '生成中' });
    const edited = { ...ctx.intentResult.value!, chiefComplaint: '医生已修改的合成主诉' };
    if (status === 'complete') ctx.generation.complete(round, edited);
    else {
      ctx.generation.updatePartial(round, edited);
      ctx.generation.fail(round, '部分内容生成失败');
    }
    const before = ctx.intentResult.value;
    await ctx.handleStartVoice(patient);
    expect(ctx.intentResult.value).toBe(before);
    expect(ctx.openVoiceEntry).not.toHaveBeenCalled();
    expect(ctx.prepareVoiceOutpatientEmr).not.toHaveBeenCalled();

    ctx.reset(); // Existing stop/cancel path clears the active result.
    await ctx.handleStartVoice(patient);
    expect(ctx.prepareVoiceOutpatientEmr).toHaveBeenCalledOnce();
    expect(ctx.openVoiceEntry).toHaveBeenCalledOnce();
  });

  it('does not reuse the previous visit result for another explicit visit', async () => {
    const ctx = setup();
    await ctx.generation.begin({ channel: 'voice', message: '生成中' });
    const next = { ...patient, idVis: 'SYN-V2' };
    await ctx.handleStartVoice(next);
    expect(ctx.openVoiceConsultation).not.toHaveBeenCalled();
    expect(ctx.mergeCurrentPatient).toHaveBeenCalledWith(next);
    expect(ctx.prepareVoiceOutpatientEmr).toHaveBeenCalledWith(next);
    expect(ctx.openVoiceEntry).toHaveBeenCalledOnce();
  });

  it('leaves an active result and template intact when reception rejects another patient', async () => {
    const ctx = setup('voice-consultation', false);
    await ctx.generation.begin({ channel: 'voice', message: '生成中' });
    const before = ctx.intentResult.value;
    ctx.ensureReceptionContext.mockResolvedValueOnce(false);
    await ctx.handleStartVoice({ idPi: 'SYN-P2', idVis: 'SYN-V2' });
    expect(ctx.intentResult.value).toBe(before);
    expect(ctx.openVoiceConsultation).not.toHaveBeenCalled();
    expect(ctx.openVoiceEntry).not.toHaveBeenCalled();
  });

  it('keeps capture and transcription review on their existing capsule', async () => {
    const ctx = setup('voice-interaction');
    await ctx.handleStartVoice(patient);
    expect(ctx.refreshVoiceOutpatientEmr).toHaveBeenCalledOnce();
    await ctx.handleStartVoice({ ...patient, idVis: 'SYN-V2' });
    expect(ctx.refreshVoiceOutpatientEmr).toHaveBeenCalledOnce();
    expect(ctx.prepareVoiceOutpatientEmr).not.toHaveBeenCalled();
    expect(ctx.openVoiceEntry).not.toHaveBeenCalled();
    expect(ctx.currentView.value).toBe('voice-interaction');
  });

  it('still refreshes an existing ordinary recording once per accepted concurrent same-visit reopen', async () => {
    const ctx = setup('voice-interaction');
    const first = ctx.handleStartVoice({ ...patient, outpatientEmr: { requestId: 'FIRST' } });
    const second = ctx.handleStartVoice({ ...patient, outpatientEmr: { requestId: 'SECOND' } });
    await Promise.all([first, second]);
    expect(ctx.ensureReceptionContext).toHaveBeenCalledTimes(2);
    expect(ctx.refreshVoiceOutpatientEmr).toHaveBeenCalledTimes(2);
    expect(ctx.openVoiceConsultation).not.toHaveBeenCalled();
    expect(ctx.prepareVoiceOutpatientEmr).not.toHaveBeenCalled();
    expect(ctx.currentView.value).toBe('voice-interaction');
  });

  it('uses the same encounter check for protocol launch and ignores malformed deep links', async () => {
    const ctx = setup();
    const round = await ctx.generation.begin({ channel: 'voice', message: '生成中' });
    await ctx.handleVoiceDeepLink(`med-hermes://voice-consultation?data=${encodeURIComponent(JSON.stringify(patient))}`);
    await ctx.handleVoiceDeepLink('med-hermes://voice-consultation?data=%5B%5D');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await ctx.handleVoiceDeepLink('med-hermes://voice-consultation?data=%7B');
    } finally {
      warning.mockRestore();
    }
    expect(ctx.ensureReceptionContext).toHaveBeenCalledOnce();
    expect(ctx.consultationRoundId.value).toBe(round);
    expect(ctx.prepareVoiceOutpatientEmr).not.toHaveBeenCalled();
    expect(ctx.openVoiceEntry).not.toHaveBeenCalled();
  });
});
