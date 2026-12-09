import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import type { AppPatient } from '@/types/appState';

const mocks = vi.hoisted(() => ({
  clearTranscripts: vi.fn(),
  addTranscript: vi.fn(),
  processTranscript: vi.fn(),
  persistCache: vi.fn(),
  clearCache: vi.fn(),
  invoke: vi.fn(),
  submitUserLog: vi.fn().mockResolvedValue(undefined),
  timing: { mark: vi.fn(), span: vi.fn(), finish: vi.fn() },
  getPatientContextPersonalHistory: vi.fn(() => '吸烟20年。'),
  getPatientContextFamilyHistory: vi.fn(() => '父亲有高血压病史。'),
  getPatientContextMenstrualHistory: vi.fn(() => '周期28天。'),
  getPatientContextMaritalReproductiveHistory: vi.fn(() => '已婚已育；未孕。'),
  getPatientContextGenderText: vi.fn(() => '女性'),
  getPatientContextAgeText: vi.fn(() => '8岁'),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@services/operationTracker', () => ({
  trackClick: vi.fn(), trackError: vi.fn(), trackRecommendationAction: vi.fn(),
}));
vi.mock('@services/consultationUserLog', () => ({ submitConsultationUserLog: mocks.submitUserLog }));
vi.mock('@/utils/patientContext', () => ({
  getPatientContextAllergyHistory: vi.fn(() => ''),
  getPatientContextAgeText: mocks.getPatientContextAgeText,
  getPatientContextCurrentMedicationHistory: vi.fn(() => ''),
  getPatientContextFamilyHistory: mocks.getPatientContextFamilyHistory,
  getPatientContextGenderText: mocks.getPatientContextGenderText,
  getPatientContextMenstrualHistory: mocks.getPatientContextMenstrualHistory,
  getPatientContextMaritalReproductiveHistory: mocks.getPatientContextMaritalReproductiveHistory,
  getPatientContextPastMedicalHistory: vi.fn(() => ''),
  getPatientContextPersonalHistory: mocks.getPatientContextPersonalHistory,
}));
vi.mock('@shared/lib/errorMessages', () => ({ formatUserFacingError: vi.fn(() => 'error') }));
vi.mock('@features/clinical-result', () => ({
  cloneClinicalResultInput: vi.fn((value) => value),
  isFemaleHistoryEligible: vi.fn(({ gender, ageText }) => (
    gender === '女性' && Number.parseFloat(ageText) >= 14 && Number.parseFloat(ageText) < 60
  )),
}));
vi.mock('@features/voice-consultation', () => ({
  voiceTimingTracker: { start: vi.fn(() => mocks.timing) },
  clearVoiceConsultationCacheById: mocks.clearCache,
  hasVoiceConsultationCache: vi.fn(() => false),
  getVoiceConsultationCacheScope: (patient: { idPi: string }) => patient.idPi,
  loadVoiceConsultationCacheEntry: vi.fn(() => null),
  persistVoiceConsultationCacheEntry: mocks.persistCache,
  resolveVoiceConsultationId: vi.fn(() => 'visit-1'),
  useVoiceIntentRecognition: vi.fn(() => ({
    clearTranscripts: mocks.clearTranscripts,
    addTranscript: mocks.addTranscript,
    processTranscript: mocks.processTranscript,
    processingError: ref(null),
  })),
}));

import * as templates from '@features/outpatient-emr/lib/voiceOutpatientEmrRecognition';
import { loadVoiceConsultationCacheEntry } from '@features/voice-consultation';
import type { OutpatientEmrTemplateField, VoiceOutpatientEmrStartContext } from '@features/outpatient-emr/types';
import { useVoiceConsultation } from './useVoiceConsultation';

const result = {
  chiefComplaint: '咳嗽2天',
  historyOfPresentIllness: '受凉后咳嗽',
  pastMedicalHistory: '',
  allergyHistory: '',
  currentMedicationHistory: '',
  familyHistory: '',
  symptoms: [],
  negativeSymptoms: [],
  diagnoses: [],
  treatments: [],
  treatmentPlan: '',
  healthEducation: '',
  generation: { status: 'complete' as const, readySections: [] },
};

describe('useVoiceConsultation result navigation ordering', () => {
  beforeEach(() => vi.stubEnv('VITE_OUTPATIENT_EMR_TEMPLATE_MODE', 'fixed'));
  afterEach(() => vi.unstubAllEnvs());
  it('ends a stalled round within the total budget, preserves its partial result and retries only on request', async () => {
    vi.useFakeTimers();
    const patient = ref<AppPatient>({ idPi: 'SYN-TIMEOUT' } as AppPatient);
    const exitWork = vi.fn();
    let firstSignal!: AbortSignal;
    const partial = { ...result, chiefComplaint: '咳嗽、感冒2天', generation: { status: 'streaming' as const, readySections: ['record_core' as const] } };
    mocks.processTranscript.mockImplementationOnce((_text, options) => {
      firstSignal = options.signal; options.onProgress({ result: partial }); return new Promise(() => {});
    });
    const api = useVoiceConsultation({ currentPatient: patient, showToast: vi.fn(), openVoiceConsultation: vi.fn(), workMode: { exitWork } });
    try {
      const pending = api.handleVoiceStop(new Blob([]), '咳嗽、感冒2天');
      await vi.advanceTimersByTimeAsync(0);
      const firstRound = api.consultationRoundId.value;
      expect(api.intentResult.value?.chiefComplaint).toBe('咳嗽、感冒2天');
      await vi.advanceTimersByTimeAsync(180_000); await pending;
      expect(firstSignal.aborted).toBe(true);
      expect(api.isProcessingVoice.value).toBe(false);
      expect(api.intentResult.value?.generation?.status).toBe('error');
      expect(api.intentResult.value?.chiefComplaint).toBe('咳嗽、感冒2天');
      expect(exitWork).not.toHaveBeenCalled();
      mocks.processTranscript.mockResolvedValueOnce(result);
      await api.retryVoiceGeneration();
      expect(api.consultationRoundId.value).not.toBe(firstRound);
      expect(mocks.processTranscript).toHaveBeenLastCalledWith('咳嗽、感冒2天', expect.any(Object));
      expect(api.intentResult.value?.generation?.status).toBe('complete');
    } finally { api.resetVoiceSessionState(); vi.useRealTimers(); }
  });

  it('aborts an old patient request and rejects its late progress without ending the next round', async () => {
    vi.useFakeTimers();
    const patient = ref<AppPatient>({ idPi: 'SYN-OLD' } as AppPatient);
    const api = useVoiceConsultation({ currentPatient: patient, showToast: vi.fn(), openVoiceConsultation: vi.fn(), workMode: { exitWork: vi.fn() } });
    let oldOptions: any; let newResolve!: (value: typeof result) => void;
    mocks.processTranscript.mockImplementationOnce((_text, options) => { oldOptions = options; return new Promise(() => {}); });
    try {
      const old = api.handleVoiceStop(new Blob([]), '旧轮次'); await vi.advanceTimersByTimeAsync(0);
      patient.value = { idPi: 'SYN-NEW' } as AppPatient;
      mocks.processTranscript.mockImplementationOnce(() => new Promise(resolve => { newResolve = resolve; }));
      const current = api.handleVoiceStop(new Blob([]), '新轮次'); await vi.advanceTimersByTimeAsync(0); await old;
      oldOptions.onProgress({ result: { ...result, chiefComplaint: '迟到旧内容' } });
      expect(oldOptions.signal.aborted).toBe(true);
      expect(api.isProcessingVoice.value).toBe(true);
      expect(api.intentResult.value?.chiefComplaint).not.toBe('迟到旧内容');
      newResolve(result); await current;
      expect(api.intentResult.value?.chiefComplaint).toBe(result.chiefComplaint);
    } finally { api.resetVoiceSessionState(); vi.useRealTimers(); }
  });

  it('cancels generation and exits even if native cancellation reporting never returns', async () => {
    vi.useFakeTimers();
    const exitWork = vi.fn(); let signal!: AbortSignal;
    mocks.invoke.mockImplementationOnce(() => new Promise(() => {}));
    mocks.processTranscript.mockImplementationOnce((_text, options) => { signal = options.signal; return new Promise(() => {}); });
    const api = useVoiceConsultation({ currentPatient: ref({ idPi: 'SYN-CANCEL' } as never), showToast: vi.fn(), openVoiceConsultation: vi.fn(), workMode: { exitWork } });
    try {
      const pending = api.handleVoiceStop(new Blob([]), '咳嗽、感冒2天'); await vi.advanceTimersByTimeAsync(0);
      await api.cancelVoiceResult(); await pending;
      expect(signal.aborted).toBe(true); expect(exitWork).toHaveBeenCalledWith('cancelled');
      expect(api.isProcessingVoice.value).toBe(false); expect(api.intentResult.value).toBeNull();
    } finally { api.resetVoiceSessionState(); vi.useRealTimers(); }
  });
  it('rejects a late fixed-format draft when the same visit receives a dynamic template ticket', async () => {
    const mode = ref<'dynamic' | 'fixed'>('fixed');
    let finish!: (draft: typeof result) => void;
    let signal!: AbortSignal;
    mocks.processTranscript.mockImplementationOnce((_text, options) => {
      signal = options.signal;
      return new Promise(resolve => { finish = resolve; });
    });
    const api = useVoiceConsultation({
      currentPatient: ref({ idPi: 'SYN-MODE' } as AppPatient), outpatientTemplateMode: mode,
      showToast: vi.fn(), openVoiceConsultation: vi.fn(), workMode: { exitWork: vi.fn() },
    });
    const started = api.handleVoiceStop(new Blob([]), '合成转写');
    await vi.waitFor(() => expect(finish).toBeDefined());
    mode.value = 'dynamic';
    finish(result);
    await started;
    expect(signal.aborted).toBe(true);
    expect(api.intentResult.value).toBeNull();
    expect(mocks.persistCache).not.toHaveBeenCalled();
  });

  it('opens the result view before enabling processing state', async () => {
    let currentView = 'voice-interaction';
    let api: ReturnType<typeof useVoiceConsultation>;
    const openVoiceConsultation = vi.fn(async () => {
      expect(api.isProcessingVoice.value).toBe(false);
      currentView = 'voice-consultation';
    });
    mocks.processTranscript.mockImplementation(async () => {
      expect(currentView).toBe('voice-consultation');
      expect(api.isProcessingVoice.value).toBe(true);
      return result;
    });

    api = useVoiceConsultation({
      currentPatient: ref({ idPi: 'patient-1' } as never),
      showToast: vi.fn(),
      openVoiceConsultation,
      workMode: { exitWork: vi.fn(async () => undefined) },
    });

    const recordedAudio = new Blob(['voice']);
    await api.handleVoiceStop(recordedAudio, '真实语音文本');

    expect(openVoiceConsultation).toHaveBeenCalledTimes(1);
    expect(mocks.processTranscript).toHaveBeenCalledTimes(1);
    expect(mocks.processTranscript).toHaveBeenCalledWith('真实语音文本', expect.objectContaining({
      patientContext: expect.objectContaining({
        personalHistory: '吸烟20年。',
        menstrualHistory: null,
        maritalReproductiveHistory: null,
        familyHistory: '父亲有高血压病史。',
        gender: '女性',
        ageText: '8岁',
      }),
    }));
    expect(api.isProcessingVoice.value).toBe(false);
    expect(api.intentResult.value?.chiefComplaint).toBe('咳嗽2天');
    expect(mocks.processTranscript.mock.calls[0][1].timing).toBe(mocks.timing);
    expect(mocks.timing.mark).toHaveBeenCalledWith('window_and_skeleton_ready');
    expect(mocks.timing.finish).not.toHaveBeenCalled();
    expect(mocks.submitUserLog).toHaveBeenCalledWith(expect.objectContaining({
      speech: { text: '真实语音文本', audioBlob: recordedAudio, mimeType: 'audio/wav' },
    }));
  });

  it('creates a user-log round for a non-voice generated clinical result', async () => {
    const api = useVoiceConsultation({
      currentPatient: ref({ idPi: 'patient-1' } as never),
      showToast: vi.fn(),
      openVoiceConsultation: vi.fn(async () => undefined),
      workMode: { exitWork: vi.fn(async () => undefined) },
    });

    await api.showGeneratedClinicalResult(result);

    expect(api.consultationRoundId.value).toMatch(/[0-9a-f-]{36}/u);
    expect(api.intentResult.value?.chiefComplaint).toBe('咳嗽2天');
  });

  it('generates a result from doctor-confirmed text without uploading unavailable audio', async () => {
    const previousLogCalls = mocks.submitUserLog.mock.calls.length;
    const previousProcessCalls = mocks.processTranscript.mock.calls.length;
    mocks.processTranscript.mockResolvedValueOnce(result);
    const openVoiceConsultation = vi.fn(async () => undefined);
    const api = useVoiceConsultation({
      currentPatient: ref({ idPi: 'SYN-PATIENT' } as never),
      showToast: vi.fn(),
      openVoiceConsultation,
      workMode: { exitWork: vi.fn(async () => undefined) },
    });
    const confirmedText = '医生核对后手动填写的合成文字';
    await api.handleVoiceStop(new Blob([], { type: 'audio/wav' }), confirmedText);

    expect(mocks.processTranscript).toHaveBeenCalledTimes(previousProcessCalls + 1);
    expect(mocks.processTranscript).toHaveBeenLastCalledWith(confirmedText, expect.any(Object));
    expect(openVoiceConsultation).toHaveBeenCalledTimes(1);
    expect(api.intentResult.value?.chiefComplaint).toBe('咳嗽2天');
    expect(api.isProcessingVoice.value).toBe(false);
    expect(mocks.submitUserLog).toHaveBeenCalledTimes(previousLogCalls + 1);
    const log = mocks.submitUserLog.mock.calls[previousLogCalls][0];
    expect(log.speech).toEqual({ text: confirmedText });
    expect(log.speech).not.toHaveProperty('audioBlob');
    expect(log.speech).not.toHaveProperty('mimeType');
  });

  it('does not expose or cache a late result after a different patient reuses the visit', async () => {
    const patient = ref<AppPatient>({ patientId: 'SYN-A', visitId: 'visit-1', patientName: '合成患者',
      identity: { patientId: 'SYN-A', visitId: 'visit-1' }, demographics: { patientName: '合成患者' },
      clinical: {}, idPi: 'SYN-A', idVis: 'visit-1' });
    const priorWrites = mocks.persistCache.mock.calls.length;
    let finish!: (value: typeof result) => void;
    const model = vi.fn(() => new Promise<typeof result>(resolve => { finish = resolve; }));
    mocks.processTranscript.mockImplementationOnce(model);
    const api = useVoiceConsultation({
      currentPatient: patient, showToast: vi.fn(), openVoiceConsultation: async () => {},
      workMode: { exitWork: vi.fn(async () => undefined) },
    });
    const pending = api.handleVoiceStop(new Blob([]), '首位患者的合成文字');
    await vi.waitFor(() => expect(model).toHaveBeenCalled());
    patient.value = { ...patient.value, patientId: 'SYN-B', idPi: 'SYN-B',
      identity: { patientId: 'SYN-B', visitId: 'visit-1' } };
    finish(result);
    await pending;
    expect(api.intentResult.value).toBeNull();
    expect(api.isProcessingVoice.value).toBe(false);
    expect(mocks.persistCache.mock.calls).toHaveLength(priorWrites);
  });

  it('lets a deterministic follow-up route consume the transcript before ordinary voice generation', async () => {
    const ordinaryProcessCallCount = mocks.processTranscript.mock.calls.length;
    const routeVoiceTranscript = vi.fn(async () => true);
    const openVoiceConsultation = vi.fn(async () => undefined);
    const api = useVoiceConsultation({
      currentPatient: ref({ idPi: 'patient-1' } as never),
      showToast: vi.fn(),
      openVoiceConsultation,
      routeVoiceTranscript,
      workMode: { exitWork: vi.fn(async () => undefined) },
    });

    await api.handleVoiceStop(
      new Blob(['voice']),
      '原发性高血压、前列腺增生今天来复诊配药',
    );

    expect(routeVoiceTranscript).toHaveBeenCalledWith('原发性高血压、前列腺增生今天来复诊配药');
    expect(mocks.processTranscript).toHaveBeenCalledTimes(ordinaryProcessCallCount);
    expect(openVoiceConsultation).not.toHaveBeenCalled();
    expect(api.consultationRoundId.value).toBeNull();
  });

  it('abandons the capture without exiting work so App can return to the patient capsule', async () => {
    const exitWork = vi.fn(async () => undefined);
    const api = useVoiceConsultation({
      currentPatient: ref({ idPi: 'patient-1' } as never),
      showToast: vi.fn(),
      openVoiceConsultation: vi.fn(async () => undefined),
      workMode: { exitWork },
    });
    await api.showGeneratedClinicalResult(result);

    await api.abandonVoiceCapture();

    expect(api.intentResult.value).toBeNull();
    expect(api.consultationRoundId.value).toBeNull();
    expect(mocks.clearCache).toHaveBeenCalledWith('visit-1', 'patient-1');
    expect(mocks.invoke).toHaveBeenCalledWith('complete_consultation', expect.objectContaining({
      result: expect.objectContaining({
        resultType: 'cancelled',
        reason: '用户主动放弃语音问诊采集',
      }),
    }));
    expect(exitWork).not.toHaveBeenCalled();
  });
});

function templateRound() {
  const session: VoiceOutpatientEmrStartContext = {
    visitId: 'visit-1',
    template: { templateId: 'SYN-TPL', templateName: '合成模板', requestId: 'SYN-REQ',
      targetFieldIds: ['合成字段'], templateHtml: '<p>合成</p>', templateDefinition: '[]' },
  };
  const prepared: templates.VoiceOutpatientRecognitionTemplate = {
    identity: { visitId: 'visit-1', templateId: 'SYN-TPL', requestId: 'SYN-REQ', targetFieldIds: ['合成字段'], templateHash: 'a'.repeat(64) },
    fields: [], chapters: [], fieldRules: '', promptData: { fields: [], chapters: [] },
  };
  const current = ref<VoiceOutpatientEmrStartContext | null>(session);
  const openVoiceConsultation = vi.fn(async () => undefined);
  const api = useVoiceConsultation({
    currentPatient: ref({ idPi: 'patient-1' } as never), voiceOutpatientEmrContext: current,
    showToast: vi.fn(), openVoiceConsultation, workMode: { exitWork: vi.fn(async () => undefined) },
  });
  return { current, api, prepared, openVoiceConsultation };
}

describe('confirmed voice transcript template preparation', () => {
  it('offers a cached result only for the current outpatient binding', () => {
    const { api, current, prepared } = templateRound();
    const cached = { consultationId: 'visit-1', transcribedText: '相同转写', savedAt: Date.now(), ownerScope: 'patient-1' };
    const draft = { ...prepared.identity, fieldValues: {} };
    vi.mocked(loadVoiceConsultationCacheEntry).mockReturnValueOnce({ ...cached, intentResult: result });
    expect(api.hasCachedVoiceResult()).toBe(false);
    vi.mocked(loadVoiceConsultationCacheEntry).mockReturnValueOnce({ ...cached, intentResult: { ...result, voiceTemplateDraft: draft } });
    expect(api.hasCachedVoiceResult()).toBe(true);
    current.value = null;
    vi.mocked(loadVoiceConsultationCacheEntry).mockReturnValueOnce({ ...cached, intentResult: { ...result, voiceTemplateDraft: draft } });
    expect(api.hasCachedVoiceResult()).toBe(false);
  });

  it('publishes a prepared document even with zero clinical chapters before the first model progress', async () => {
    const { api, prepared } = templateRound();
    const prepare = vi.spyOn(templates, 'prepareVoiceOutpatientRecognitionTemplate').mockResolvedValueOnce(prepared);
    try {
      const document = { ...prepared.identity, chapters: [] };
      mocks.processTranscript.mockImplementationOnce(async () => {
        expect(api.intentResult.value?.voiceTemplateDocument).toEqual(document);
        expect(api.intentResult.value?.voiceTemplateDraft).toBeUndefined();
        return { ...result, voiceTemplateDocument: document, voiceTemplateDraft: { ...prepared.identity, fieldValues: {} } };
      });
      await api.handleVoiceStop(new Blob(['audio']), '零章合成转写');
      expect(api.intentResult.value?.voiceTemplateDocument).toEqual(document);
    } finally { prepare.mockRestore(); }
  });

  it('opens a matching legacy field cache as a source document without generating a second time', async () => {
    const { api, prepared } = templateRound();
    const prepare = vi.spyOn(templates, 'prepareVoiceOutpatientRecognitionTemplate').mockResolvedValueOnce(prepared);
    vi.mocked(loadVoiceConsultationCacheEntry).mockReturnValueOnce({
      consultationId: 'visit-1', transcribedText: '旧缓存转写', savedAt: Date.now(), ownerScope: 'patient-1',
      intentResult: { ...result, voiceTemplateDraft: { ...prepared.identity, fieldValues: {} } },
    });
    try {
      await expect(api.resumeCachedVoiceResult()).resolves.toBe(true);
      expect(api.intentResult.value?.voiceTemplateDocument).toEqual({ ...prepared.identity, chapters: [] });
      expect(mocks.processTranscript).not.toHaveBeenCalled();
    } finally { prepare.mockRestore(); }
  });

  it.each(['resume', 'same transcript'] as const)('rebuilds cached composite prose from its verified leaves via %s', async mode => {
    const { api, prepared, current } = templateRound();
    const duration: OutpatientEmrTemplateField = { id: 'duration', name: '持续时间', type: 'text', articleId: '现病史',
      articleTemplateId: 'history', articleName: '现病史', articleDefinitionName: '现病史', readonly: false, aiSuitable: true,
      baselineValue: '', baselineDictionaryValue: '', dictionaryItems: [], recordField: 'historyOfPresentIllness',
      mappingSource: 'manual-override', projectionMode: 'section-compose' };
    const unit = { ...duration, id: 'unit', name: '时间单位', type: 'select', dictionaryItems: [{ value: 'D', text: '天' }] };
    const sourceFields = [duration, unit];
    current.value!.template.targetFieldIds = prepared.identity.targetFieldIds = sourceFields.map(field => field.id);
    prepared.fields = sourceFields;
    prepared.chapters = [{ id: 'history', title: '现病史', fields: sourceFields.map(field => ({ field, editable: true })),
      sections: [{ key: 'history', title: '现病史', recordField: 'historyOfPresentIllness', directField: null,
        fields: sourceFields, clauses: [{ parts: [{ kind: 'field', field: duration }, { kind: 'field', field: unit },
          { kind: 'text', text: '前' }], separator: '' }] }] }];
    vi.mocked(loadVoiceConsultationCacheEntry).mockReturnValueOnce({
      consultationId: 'visit-1', transcribedText: '已确认合成转写', savedAt: Date.now(), ownerScope: 'patient-1',
      intentResult: { ...result, voiceTemplateDraft: { ...prepared.identity, fieldValues: { duration: '3', unit: 'D' } },
        voiceTemplateDocument: { ...prepared.identity, chapters: [{ chapterId: 'history', title: '现病史',
          fieldIds: ['duration', 'unit'], editableFieldIds: ['duration', 'unit'], text: '旧缓存自由章节中另写的内容。' }] } },
    });
    const hash = vi.spyOn(templates, 'hashVoiceOutpatientRecognitionTemplate').mockResolvedValue(prepared.identity.templateHash);
    const prepare = vi.spyOn(templates, 'prepareVoiceOutpatientRecognitionTemplate').mockResolvedValueOnce(prepared);
    try {
      if (mode === 'resume') await expect(api.resumeCachedVoiceResult()).resolves.toBe(true);
      else await api.handleVoiceStop(new Blob([]), '已确认合成转写');
      expect(api.intentResult.value?.voiceTemplateDocument?.chapters[0].text).toBe('3天前');
      expect(api.intentResult.value?.voiceTemplateDraft?.fieldValues).toEqual({ duration: '3', unit: '天' });
      expect(api.intentSource.value).toBe('cache');
      expect(mocks.processTranscript).not.toHaveBeenCalled();
    } finally { prepare.mockRestore(); hash.mockRestore(); }
  });

  it.each(['deleted-snapshot', undefined])('refreshes the server and rejects a cached draft from snapshot %s', async oldId => {
    const { api, prepared } = templateRound();
    prepared.identity.snapshotId = 'recreated-snapshot';
    prepared.identity.policyRevision = 0;
    const cached = {
      consultationId: 'visit-1', transcribedText: '相同转写', savedAt: Date.now(), ownerScope: 'patient-1',
      intentResult: { ...result, voiceTemplateDraft: { ...prepared.identity, snapshotId: oldId, fieldValues: {} } },
    };
    vi.mocked(loadVoiceConsultationCacheEntry).mockReturnValueOnce(cached).mockReturnValueOnce(cached);
    const prepare = vi.spyOn(templates, 'prepareVoiceOutpatientRecognitionTemplate').mockResolvedValue(prepared);
    try {
      await expect(api.resumeCachedVoiceResult()).resolves.toBe(false);
      mocks.processTranscript.mockResolvedValueOnce({ ...result, voiceTemplateDraft: { ...prepared.identity, fieldValues: {} } });
      await api.handleVoiceStop(new Blob([]), '相同转写');
      expect(prepare).toHaveBeenCalledTimes(2);
      expect(mocks.processTranscript).toHaveBeenCalledOnce();
      expect(api.intentSource.value).toBe('llm');
    } finally { prepare.mockRestore(); }
  });

  it('regenerates on the first voice stream for identical text bound to different template bytes', async () => {
    const { api, prepared } = templateRound();
    const draft = { ...prepared.identity, fieldValues: { 合成字段: '新一轮结果' } };
    vi.mocked(loadVoiceConsultationCacheEntry).mockReturnValueOnce({
      consultationId: 'visit-1', transcribedText: '相同转写', savedAt: Date.now(), ownerScope: 'patient-1',
      intentResult: { ...result, voiceTemplateDraft: { ...draft, templateHash: 'b'.repeat(64) } },
    });
    const prepare = vi.spyOn(templates, 'prepareVoiceOutpatientRecognitionTemplate').mockResolvedValueOnce(prepared);
    try {
      mocks.processTranscript.mockResolvedValueOnce({ ...result, voiceTemplateDraft: draft });
      await api.handleVoiceStop(new Blob(['audio']), '相同转写');
      expect(prepare).toHaveBeenCalledOnce();
      expect(mocks.processTranscript).toHaveBeenCalledWith('相同转写', expect.objectContaining({ outpatientTemplate: prepared }));
      expect(api.intentSource.value).toBe('llm');
      expect(api.intentResult.value?.voiceTemplateDraft).toEqual(draft);
    } finally { prepare.mockRestore(); }
  });

  it('requires a current HIS template before using a historical fixed-format draft or starting recognition', async () => {
    const { api, current, openVoiceConsultation } = templateRound();
    current.value = null;
    vi.mocked(loadVoiceConsultationCacheEntry).mockReturnValue({
      consultationId: 'visit-1', ownerScope: 'patient-1', transcribedText: '合成转写', savedAt: Date.now(), intentResult: result,
    });
    try {
      await expect(api.resumeCachedVoiceResult()).resolves.toBe(false);
      await api.handleVoiceStop(new Blob([]), '合成转写');
      expect(openVoiceConsultation).not.toHaveBeenCalled();
      expect(mocks.processTranscript).not.toHaveBeenCalled();
      expect(mocks.persistCache).not.toHaveBeenCalled();
    } finally { vi.mocked(loadVoiceConsultationCacheEntry).mockReset(); }
  });

  it.each(['throws', 'empty'])('keeps the confirmed transcript for retry if preparation %s', async failure => {
    const { api, prepared } = templateRound();
    const prepare = vi.spyOn(templates, 'prepareVoiceOutpatientRecognitionTemplate');
    if (failure === 'throws') prepare.mockRejectedValueOnce(new Error('private fixture source'));
    else prepare.mockResolvedValueOnce(undefined);
    prepare.mockResolvedValueOnce(prepared);
    try {
      await api.handleVoiceStop(new Blob([]), '保留医生确认的转写');
      expect(mocks.processTranscript).not.toHaveBeenCalled();
      expect(mocks.persistCache).not.toHaveBeenCalled();
      expect(api.intentResult.value?.generation).toMatchObject({ status: 'error', message: expect.stringContaining('重试') });
      expect(api.intentResult.value?.chiefComplaint).toBe('');
      mocks.processTranscript.mockResolvedValueOnce(result);
      await api.retryVoiceGeneration();
      expect(mocks.processTranscript).toHaveBeenCalledExactlyOnceWith('保留医生确认的转写', expect.objectContaining({ outpatientTemplate: prepared }));
    } finally { prepare.mockRestore(); }
  });

  it('ignores the old preparation when a new template request replaces the same visit', async () => {
    const { current, api, prepared } = templateRound();
    const prepare = vi.spyOn(templates, 'prepareVoiceOutpatientRecognitionTemplate').mockImplementationOnce(async () => {
      current.value = { ...current.value!, template: { ...current.value!.template, requestId: 'new-request' } };
      return prepared;
    });
    try {
      await api.handleVoiceStop(new Blob(['audio']), '旧请求的转写');
      expect(mocks.processTranscript).not.toHaveBeenCalled();
      expect(mocks.persistCache).not.toHaveBeenCalled();
    } finally { prepare.mockRestore(); }
  });
});
