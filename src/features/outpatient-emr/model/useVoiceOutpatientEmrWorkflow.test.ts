import { nextTick, ref } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearFeedbackActor, setFeedbackActor } from '@/services/feedbackContext';
import type { AppPatient } from '@/types/appState';
import { prepareVoiceOutpatientRecognitionTemplate } from '../lib/voiceOutpatientEmrRecognition';
import { voiceOutpatientEmrDraftCache } from '../lib/voiceOutpatientEmrDraftCache';
import { useVoiceOutpatientEmrWorkflow } from './useVoiceOutpatientEmrWorkflow';

vi.mock('../lib/voiceOutpatientEmrRecognition', () => ({ prepareVoiceOutpatientRecognitionTemplate: vi.fn(async () => undefined) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

function createPatient(): AppPatient {
  return {
    identity: { patientId: 'P001', visitId: 'VIS-001' },
    demographics: {
      patientName: '张三',
      genderText: '男性',
      ageText: '45岁',
    },
    clinical: {},
    patientId: 'P001',
    visitId: 'VIS-001',
    patientName: '张三',
    genderText: '男性',
    ageText: '45岁',
    idPi: 'P001',
    idVis: 'VIS-001',
    naPi: '张三',
    sdSexText: '男性',
  };
}

function createPayload() {
  return {
    idPi: 'P001',
    idVis: 'VIS-001',
    outpatientEmr: {
      templateId: 'TPL-001',
      templateName: '门诊模板',
      templateHtml: '<section data-id="chief"></section>',
      templateDefinition: '[{"ID":"chief"}]',
      targetFieldIds: ['chief'],
      requestId: 'REQ-001',
    },
  };
}

describe('useVoiceOutpatientEmrWorkflow', () => {
  afterEach(() => {
    clearFeedbackActor();
    vi.unstubAllEnvs();
  });

  it('discards an editor response after a new reception even for the same patient and visit', async () => {
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient: ref(createPatient()) });
    const { idPi, idVis, outpatientEmr } = createPayload();
    let reply!: (value: unknown) => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise(resolve => { reply = resolve; }));
    workflow.receiveTemplate(idPi, { idPi, idVis, refillReceptionId: 'first' });
    const pending = workflow.prepareChronicRefillTemplate(true);
    expect(invoke).toHaveBeenCalledWith('request_chronic_refill_template', {
      refillReceptionId: 'first', patientId: idPi, visitId: idVis,
    });
    workflow.receiveTemplate(idPi, { idPi, idVis, refillReceptionId: 'second' });
    reply(outpatientEmr);
    await expect(pending).resolves.toBe(false);
    expect(workflow.chronicRefillContext.value).toBeNull();
  });

  it('freezes the explicit reception template only for the capsule refill and replaces it on a new reception', async () => {
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient: ref(createPatient()) });
    const first = createPayload();
    const discardFirst = workflow.receiveTemplate(first.idPi, first);
    first.outpatientEmr.targetFieldIds.push('late-change');
    expect(workflow.startContext.value).toBeNull();
    expect(await workflow.prepareChronicRefillTemplate(false)).toBe('his-template');
    expect(workflow.chronicRefillContext.value?.templateBindingSource).toBe('reception');
    expect(await workflow.prepareChronicRefillTemplate(true)).toBe('his-template');
    expect(workflow.chronicRefillContext.value).toMatchObject({
      templateBindingSource: 'reception', template: { targetFieldIds: ['chief'] },
    });
    expect(prepareVoiceOutpatientRecognitionTemplate).not.toHaveBeenCalled();
    const second = createPayload();
    second.outpatientEmr.requestId = 'REQ-NEW';
    const discardSecond = workflow.receiveTemplate(second.idPi, second);
    discardFirst();
    expect(await workflow.prepareChronicRefillTemplate(true)).toBe('his-template');
    expect(workflow.chronicRefillContext.value?.template.requestId).toBe('REQ-NEW');
    discardSecond();
    await workflow.prepareChronicRefillTemplate(true);
    expect(workflow.chronicRefillContext.value).toBeNull();
    workflow.receiveTemplate(first.idPi, first);
    workflow.receiveTemplate(first.idPi, { idPi: first.idPi, idVis: first.idVis });
    await workflow.prepareChronicRefillTemplate(true);
    expect(workflow.chronicRefillContext.value).toBeNull();
  });

  it('lets an accepted startVoice own later refills and does not restore cancelled or unbound requests', async () => {
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient: ref(createPatient()) });
    const received = createPayload();
    const voice = createPayload();
    voice.outpatientEmr.requestId = 'VOICE-REQUEST';
    workflow.receiveTemplate(received.idPi, received);
    await workflow.prepareFromStartVoice(voice);
    await workflow.prepareChronicRefillTemplate(true);
    expect(workflow.chronicRefillContext.value).toEqual(workflow.startContext.value);
    expect(workflow.chronicRefillContext.value?.template.requestId).toBe('VOICE-REQUEST');
    expect(workflow.chronicRefillContext.value).not.toHaveProperty('templateBindingSource');
    workflow.clear();
    await workflow.prepareChronicRefillTemplate(true);
    expect(workflow.chronicRefillContext.value).toBeNull();
    workflow.receiveTemplate(received.idPi, received);
    expect(await workflow.prepareFromStartVoice({ idPi: received.idPi, idVis: received.idVis })).toBe(false);
    expect(await workflow.prepareChronicRefillTemplate(true)).toBe('his-template');
    expect(workflow.chronicRefillContext.value).toMatchObject({
      templateBindingSource: 'reception', template: { requestId: received.outpatientEmr.requestId },
    });
  });

  it('keeps an explicit reception template for a capsule refill when ordinary voice reopens without one', async () => {
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient: ref(createPatient()) });
    const voice = createPayload();
    voice.outpatientEmr.requestId = 'OLD-VOICE';
    await workflow.prepareFromStartVoice(voice);
    const received = createPayload();
    workflow.receiveTemplate(received.idPi, received);
    workflow.rememberVoiceForChronicRefill({ idPi: received.idPi, idVis: received.idVis });
    workflow.rememberVoiceForChronicRefill({ ...voice, outpatientEmr: { ...voice.outpatientEmr, requestId: 'LATE' } });
    expect(await workflow.prepareChronicRefillTemplate(true)).toBe('his-template');
    expect(workflow.chronicRefillContext.value).toMatchObject({
      templateBindingSource: 'reception', template: { requestId: received.outpatientEmr.requestId },
    });
    expect(workflow.startContext.value?.template.requestId).toBe('OLD-VOICE');
  });

  it('discards the reception scope on patient or visit changes and rejects malformed explicit templates', async () => {
    const currentPatient = ref(createPatient());
    const notify = vi.fn();
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient, notify });
    const received = createPayload();
    workflow.receiveTemplate(received.idPi, received);
    currentPatient.value = { ...createPatient(), patientId: 'OTHER', idPi: 'OTHER', identity: { patientId: 'OTHER', visitId: received.idVis } };
    currentPatient.value = createPatient();
    await workflow.prepareChronicRefillTemplate(true);
    expect(workflow.chronicRefillContext.value).toBeNull();
    workflow.receiveTemplate(received.idPi, received);
    currentPatient.value = { ...createPatient(), visitId: 'OTHER-VISIT', idVis: 'OTHER-VISIT', identity: { patientId: received.idPi, visitId: 'OTHER-VISIT' } };
    currentPatient.value = createPatient();
    await workflow.prepareChronicRefillTemplate(true);
    expect(workflow.chronicRefillContext.value).toBeNull();
    workflow.receiveTemplate(received.idPi, { ...received, outpatientEmr: {} });
    expect(await workflow.prepareChronicRefillTemplate(true)).toBe(false);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('outpatientEmr'), 'error');
    currentPatient.value = { ...createPatient(), visitId: 'OTHER-VISIT', idVis: 'OTHER-VISIT' };
    expect(await workflow.prepareChronicRefillTemplate(true)).toBe(false);
    expect(workflow.chronicRefillContext.value).toBeNull();
  });

  it('keeps the ordinary voice binding and editor draft when the same visit is received without a template', async () => {
    const patient = ref(createPatient());
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient: patient });
    const voice = createPayload();
    await workflow.prepareFromStartVoice(voice);
    const originalVoice = workflow.startContext.value;
    const draft = {
      request: { ...voice.outpatientEmr, visitId: voice.idVis, recordContext: {} },
      values: { chief: '医生已修订的合成文字' }, fields: [], reviewedSections: {}, initialDraftKey: 'SYN-VOICE-DRAFT',
    };
    voiceOutpatientEmrDraftCache.draft = draft;
    workflow.receiveTemplate('P001', { idPi: 'P001', idVis: 'VIS-001' });
    await workflow.prepareChronicRefillTemplate(true);
    expect(workflow.chronicRefillContext.value).toBeNull();
    expect(workflow.startContext.value).toBe(originalVoice);
    expect(voiceOutpatientEmrDraftCache.draft).toBe(draft);
    workflow.clear();
  });

  it('retains the incoming reception binding across hydration from the previous voice patient', async () => {
    const patient = ref(createPatient());
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient: patient });
    await workflow.prepareFromStartVoice(createPayload());
    const incoming = { ...createPayload(), idPi: 'P002', idVis: 'VIS-002' };
    workflow.receiveTemplate(incoming.idPi, incoming);
    expect(await workflow.prepareChronicRefillTemplate(true)).toBe(false);
    patient.value = {
      ...createPatient(), patientId: incoming.idPi, visitId: incoming.idVis, idPi: incoming.idPi, idVis: incoming.idVis,
      identity: { patientId: incoming.idPi, visitId: incoming.idVis },
    };
    expect(workflow.startContext.value).toBeNull();
    expect(await workflow.prepareChronicRefillTemplate(true)).toBe('his-template');
    expect(workflow.chronicRefillContext.value).toMatchObject({ visitId: incoming.idVis, templateBindingSource: 'reception' });
  });

  it.each([true, false])('requires a template on both refill entry paths (from reception: %s)', async fromReception => {
    const notify = vi.fn();
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient: ref(createPatient()), notify });
    const { idPi, idVis } = createPayload();
    workflow.receiveTemplate(idPi, { idPi, idVis });
    expect(await workflow.prepareChronicRefillTemplate(fromReception)).toBe(false);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('重试'), 'error');
    expect(invoke).not.toHaveBeenCalled();
    vi.stubEnv('VITE_OUTPATIENT_EMR_TEMPLATE_MODE', 'fixed');
    const fixed = useVoiceOutpatientEmrWorkflow({ currentPatient: ref(createPatient()), notify });
    fixed.receiveTemplate(idPi, { idPi, idVis });
    expect(await fixed.prepareChronicRefillTemplate(fromReception)).toBe('fixed');
    expect(await fixed.prepareFromStartVoice({ idPi, idVis })).toBe(true);
  });

  it.each(['dynamic', 'fixed'])('retries the same ticket after an empty response, error, or rejected voice start in %s mode', async mode => {
    vi.stubEnv('VITE_OUTPATIENT_EMR_TEMPLATE_MODE', mode);
    const { idPi, idVis, outpatientEmr } = createPayload();
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient: ref(createPatient()), notify: vi.fn() });
    workflow.receiveTemplate(idPi, { idPi, idVis, refillReceptionId: 'current' });
    vi.mocked(invoke).mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('synthetic'))
      .mockResolvedValueOnce(outpatientEmr);
    expect(await workflow.prepareChronicRefillTemplate(true)).toBe(false);
    expect(await workflow.prepareFromStartVoice({ idPi, idVis })).toBe(false);
    expect(await workflow.prepareChronicRefillTemplate(false)).toBe(false);
    expect(await workflow.prepareChronicRefillTemplate(false)).toBe('his-template');
    expect(workflow.chronicRefillContext.value).toMatchObject({
      visitId: idVis, templateBindingSource: 'reception', template: outpatientEmr,
    });
    expect(vi.mocked(invoke).mock.calls.map(([, params]) => params)).toEqual(Array(3).fill({
      refillReceptionId: 'current', patientId: idPi, visitId: idVis,
    }));
  });

  it('discards the round and late lookup then reads a fresh writeback request on the same reception', async () => {
    const { idPi, idVis, outpatientEmr } = createPayload();
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient: ref(createPatient()) });
    workflow.receiveTemplate(idPi, { idPi, idVis, refillReceptionId: 'current' });
    await workflow.prepareFromStartVoice({ idPi, idVis, outpatientEmr });
    expect(await workflow.prepareChronicRefillTemplate(true)).toBe('his-template');
    expect(workflow.discardRound()).toEqual({ refillReceptionId: 'current', releasedVoiceRequestId: outpatientEmr.requestId });
    expect(workflow.chronicRefillContext.value).toBeNull();
    expect(workflow.deferredWritebackRequestId.value).toBe('');
    let reply!: (value: unknown) => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise(resolve => { reply = resolve; }));
    const pending = workflow.prepareChronicRefillTemplate(true);
    expect(workflow.discardRound()).toEqual({ refillReceptionId: 'current' });
    vi.mocked(invoke).mockResolvedValueOnce({ ...outpatientEmr, requestId: 'new-request' });
    expect(await workflow.prepareChronicRefillTemplate(true)).toBe('his-template');
    reply(outpatientEmr);
    expect(await pending).toBe(false);
    expect(workflow.chronicRefillContext.value?.template.requestId).toBe('new-request');
    workflow.clear();
    expect(workflow.discardRound()).toEqual({});
  });

  it('keeps an explicitly dynamic reception dynamic after the granted writeback scope is discarded', async () => {
    vi.stubEnv('VITE_OUTPATIENT_EMR_TEMPLATE_MODE', 'fixed');
    const payload = createPayload();
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient: ref(createPatient()) });
    workflow.receiveTemplate(payload.idPi, payload);
    expect(await workflow.prepareChronicRefillTemplate(true)).toBe('his-template');
    expect(workflow.discardRound()).toEqual({});
    expect(await workflow.prepareChronicRefillTemplate(true)).toBe(false);
    workflow.receiveTemplate(payload.idPi, { idVis: payload.idVis });
    expect(await workflow.prepareChronicRefillTemplate(true)).toBe('fixed');
  });

  it('keeps the starting HIS institution for display when the handshake changes', async () => {
    setFeedbackActor({ orgName: '合成社区中心' });
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient: ref(createPatient()) });
    await workflow.prepareFromStartVoice(createPayload());
    setFeedbackActor({ orgName: '另一合成机构' });
    expect(workflow.startContext.value?.displayOrgName).toBe('合成社区中心');
    expect(workflow.startContext.value?.template).toEqual(createPayload().outpatientEmr);
  });

  it('retains an isolated template snapshot for the inline voice result', async () => {
    const currentPatient = ref<AppPatient | null>(createPatient());
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient });
    const payload = createPayload();
    await expect(workflow.prepareFromStartVoice(payload)).resolves.toBe(true);
    expect(workflow.startContext.value).toEqual({ visitId: 'VIS-001', template: payload.outpatientEmr });
    payload.outpatientEmr.templateName = '已在 HIS 切换';
    payload.outpatientEmr.targetFieldIds.push('not-authorized');
    expect(workflow.startContext.value?.template.templateName).toBe('门诊模板');
    expect(workflow.startContext.value?.template.targetFieldIds).toEqual(['chief']);
    expect(workflow.hasTemplateContinuation.value).toBe(true);
    expect(workflow.deferredWritebackRequestId.value).toBe('REQ-001');
  });

  it.each([
    { ...createPayload(), idVis: '' },
    { ...createPayload(), idVis: 'OTHER-VISIT' },
    { ...createPayload(), outpatientEmr: { ...createPayload().outpatientEmr, unsupported: true } },
    { ...createPayload(), outpatientEmr: { ...createPayload().outpatientEmr, targetFieldIds: ['chief', 'chief'] } },
  ])('rejects invalid or mismatched template input and clears the previous task', async (payload) => {
    const notify = vi.fn();
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient: ref(createPatient()), notify });
    await expect(workflow.prepareFromStartVoice(createPayload())).resolves.toBe(true);
    await expect(workflow.prepareFromStartVoice(payload)).resolves.toBe(false);
    expect(workflow.startContext.value).toBeNull();
    expect(workflow.deferredWritebackRequestId.value).toBe('');
    expect(notify).toHaveBeenCalledWith(expect.any(String), 'error');
  });

  it('clears a previous template when the next voice request has no template', async () => {
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient: ref(createPatient()) });
    await workflow.prepareFromStartVoice(createPayload());
    await expect(workflow.prepareFromStartVoice({ idPi: 'P001', idVis: 'VIS-001' })).resolves.toBe(false);
    expect(workflow.startContext.value).toBeNull();
    expect(workflow.hasTemplateContinuation.value).toBe(false);
    expect(workflow.deferredWritebackRequestId.value).toBe('');
    await workflow.prepareFromStartVoice(createPayload());
    workflow.clear();
    expect(workflow.startContext.value).toBeNull();
  });

  it('clears the continuation when the current visit changes', async () => {
    const currentPatient = ref<AppPatient | null>(createPatient());
    const workflow = useVoiceOutpatientEmrWorkflow({
      currentPatient,
    });
    await workflow.prepareFromStartVoice(createPayload());

    currentPatient.value = {
      ...createPatient(),
      identity: { patientId: 'P001', visitId: 'VIS-002' },
      visitId: 'VIS-002',
      idVis: 'VIS-002',
    };
    await nextTick();

    expect(workflow.hasTemplateContinuation.value).toBe(false);
  });
  it('prepares every repeated voice start with the same template and request', async () => {
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient: ref(createPatient()) });
    const payload = createPayload();
    await expect(workflow.prepareFromStartVoice(payload)).resolves.toBe(true);
    await expect(workflow.prepareFromStartVoice(payload)).resolves.toBe(true);
    expect(prepareVoiceOutpatientRecognitionTemplate).toHaveBeenCalledTimes(2);
  });

  it('allows recording after a synchronization error and retries on the next start', async () => {
    vi.mocked(prepareVoiceOutpatientRecognitionTemplate).mockRejectedValueOnce(new Error('synthetic network error'));
    const notify = vi.fn();
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient: ref(createPatient()), notify });
    await expect(workflow.prepareFromStartVoice(createPayload())).resolves.toBe(true);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('确认转写后将重试'), 'error');
    await expect(workflow.prepareFromStartVoice(createPayload())).resolves.toBe(true);
    expect(prepareVoiceOutpatientRecognitionTemplate).toHaveBeenCalledTimes(2);
  });

  it('does not open a voice session after its pending template query was invalidated', async () => {
    let finish!: () => void;
    vi.mocked(prepareVoiceOutpatientRecognitionTemplate).mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return undefined;
    });
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient: ref(createPatient()) });
    const pending = workflow.prepareFromStartVoice(createPayload());
    workflow.clear();
    finish();
    await expect(pending).resolves.toBe(false);
    expect(workflow.startContext.value).toBeNull();
  });

});
