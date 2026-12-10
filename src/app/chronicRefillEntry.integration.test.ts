// @vitest-environment jsdom
import { createApp, h, nextTick, shallowRef, type App as VueApp } from 'vue';
import { createPinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '@/App.vue';
import ConsultationResultPage from '@features/consultation-result/ui/ConsultationResultPage.vue';
import { buildOutpatientRecord } from '@features/clinical-result/outpatientRecord';
import type { ClinicalResultInput } from '@features/clinical-result';
import { generateChronicRefillRecord } from '@features/reception-risk';
import { resolveHistoryRecordTemplate } from '@features/clinical-result/historyRecordTemplates';
import { buildVoiceOutpatientEmrDocument, prepareVoiceOutpatientRecognitionTemplate } from '@features/outpatient-emr/lib/voiceOutpatientEmrRecognition';
import { syntheticReceipt } from '@/test/template-parsing/outpatientFieldPolicyFixture';
import { medicalDataService } from '@/services/medicalData';
import { audioRecorder } from '@/services/audioRecorder';
import { RealtimeSpeechService } from '@/services/aliyunSpeech';
import { buildPatientContext } from '@/utils/patientContext';

const host = vi.hoisted(() => ({
  listeners: new Map<string, Set<(event: { event: string; id: number; payload: unknown }) => void>>(),
  cancelRound: vi.fn(), requestTemplate: vi.fn(), analyzeFields: vi.fn(), submit: vi.fn(), assess: vi.fn(), hisAdapter: vi.fn(), cancelPending: vi.fn(), voiceStream: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', async original => ({
  ...await original<typeof import('@tauri-apps/api/core')>(),
  invoke: async (command: string, args: Record<string, unknown> = {}) => {
    if (command === 'request_chronic_refill_template') return host.requestTemplate(args);
    if (command === 'complete_consultation') {
      if ((args.result as { resultType?: string }).resultType === 'cancelled') host.cancelRound(args);
      return host.submit(args.result);
    }
    if (command === 'cancel_consultation_if_pending') return host.cancelPending(args);
  },
}));
vi.mock('@tauri-apps/api/event', async original => ({
  ...await original<typeof import('@tauri-apps/api/event')>(),
  listen: async (event: string, handler: (event: { event: string; id: number; payload: unknown }) => void) => {
    const handlers = host.listeners.get(event) ?? new Set();
    host.listeners.set(event, handlers);
    handlers.add(handler);
    return () => handlers.delete(handler);
  },
  emit: vi.fn(), emitTo: vi.fn(),
}));
vi.mock('@tauri-apps/api/window', async original => {
  const size = { width: 110, height: 110 };
  const nativeWindow = {
    outerPosition: async () => ({ x: 0, y: 0 }), scaleFactor: async () => 1, innerSize: async () => size,
    setSize: async (next: typeof size) => Object.assign(size, next), setMinSize: vi.fn(), setPosition: vi.fn(),
    setResizable: vi.fn(), setAlwaysOnTop: vi.fn(), setFocus: vi.fn(), show: vi.fn(), listen: async () => vi.fn(),
  };
  return { ...await original<typeof import('@tauri-apps/api/window')>(), getCurrentWindow: () => nativeWindow,
    currentMonitor: async () => null, monitorFromPoint: async () => null };
});
vi.mock('@tauri-apps/plugin-deep-link', () => ({ onOpenUrl: async () => vi.fn() }));
vi.mock('@tauri-apps/plugin-store', () => {
  const store = { get: async () => null, set: vi.fn(), save: vi.fn(), delete: vi.fn() };
  return { load: async () => store, Store: class { static load = async () => store; },
    LazyStore: class { get = store.get; set = store.set; save = store.save; } };
});
vi.mock('@/services/his', async original => ({
  ...await original<typeof import('@/services/his')>(), getHisAdapter: host.hisAdapter,
}));
vi.mock('@/services/consultationUserLog', async original => ({
  ...await original<typeof import('@/services/consultationUserLog')>(), submitConsultationUserLog: vi.fn(),
}));
vi.mock('@/services/llm', async original => ({
  ...await original<typeof import('@/services/llm')>(), analyzePatientRisks: async () => [],
  chatStream: host.voiceStream,
  chatFast: (_messages: unknown, _t: unknown, _m: unknown, _profile: unknown, opts: { traceContext?: { scene?: string } }) =>
    opts?.traceContext?.scene === 'outpatient-emr-analysis'
      ? host.analyzeFields() : Promise.resolve('{"items":[],"isNeeded":false}'),
}));
vi.mock('@features/outpatient-emr/api/outpatientEmrTemplateSnapshotService', () => ({
  resolveOutpatientEmrTemplateSnapshot: async () => ({ cacheHit: false }),
  persistOutpatientEmrTemplateSnapshot: vi.fn(input => syntheticReceipt(input)),
}));
vi.mock('@features/reception-risk', async original => ({
  ...await original<typeof import('@features/reception-risk')>(),
  generateChronicRefillRecord: vi.fn(),
  assessChronicRefillCandidate: host.assess,
}));
vi.mock('@features/patient-memory', async original => ({
  ...await original<typeof import('@features/patient-memory')>(), usePatientMemorySync: () => ({ syncForPatient: vi.fn() }),
}));

// These independent workspaces mount while hidden. The reception capsule, result page,
// template editor, window transitions and all App-level event bindings are real.
vi.mock('@/components/ConsultationPage.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@/components/ChatPanel.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@features/inpatient-emr/ui/InpatientEmrPage.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@features/outpatient-emr/ui/OutpatientEmrPage.vue', () => ({ default: { template: '<div />' } }));

const patient = { idPi: 'SYN-APP-PATIENT', idVis: 'SYN-APP-VISIT', naPi: '合成门诊患者', sdSexText: '男', ageText: '55岁' };
const template = {
  templateId: 'SYN-CURRENT-HIS', templateName: '本次门诊病历', requestId: 'SYN-HIS-REQUEST',
  targetFieldIds: ['主诉文本'],
  templateHtml: '<section data-id="chief" data-name="主诉" data-article="主诉"><span data-id="主诉文本" data-type="text" data-name="主诉文本" data-readonly="false"></span></section>',
  templateDefinition: JSON.stringify([{ ID: 'chief', NAME: '主诉', ARTICLE: '主诉', eles: [
    { ID: '主诉文本', NAME: '主诉文本', TYPE: 'text', READONLY: false, TEXT: '', VALUE: '' },
  ] }]),
};
const record = buildOutpatientRecord({ chiefComplaint: '合成复诊续方', historyOfPresentIllness: '本次随访情况平稳。', chronicFollowUp: true });
const partial: ClinicalResultInput = {
  ...record, outpatientRecord: record, channel: 'chronic-refill', allergyHistory: '', currentMedicationHistory: '',
  symptoms: [], negativeSymptoms: [], diagnoses: [], treatments: [], treatmentPlan: '', healthEducation: '',
  recommendationPolicy: { autoFetchTreatments: false, allowTreatmentRefresh: false },
  generation: { status: 'streaming', readySections: ['record_core', 'history_context', 'diagnoses'] },
};
let app: VueApp | undefined;
let container: HTMLDivElement;
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  host.listeners.clear();
  vi.stubEnv('VITE_OUTPATIENT_EMR_TEMPLATE_MODE', 'dynamic');
  vi.mocked(generateChronicRefillRecord).mockReset();
  host.requestTemplate.mockReset();
  host.submit.mockReset();
  host.cancelPending.mockReset();
  host.cancelRound.mockReset();
  host.voiceStream.mockReset();
  host.hisAdapter.mockReset().mockReturnValue(null);
  host.assess.mockReset().mockReturnValue({
    diagnosis: '高血压', diagnoses: ['高血压'], diagnosisGroups: ['高血压'], medications: [], chronicVisitCount: 1,
    chronicVisits: [], diagnosisEvidenceText: '', medicationEvidenceText: '', evidenceText: '',
  });
  host.analyzeFields.mockReset().mockResolvedValue(JSON.stringify({ 主诉文本: record.chiefComplaint }));
  vi.spyOn(medicalDataService, 'beginAvailableExamLabReception').mockResolvedValue([]);
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal('fetch', vi.fn(async () => { throw Error('Synthetic test: network is offline'); }));
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0));
  if (!HTMLElement.prototype.scrollTo) Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
  if (!Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText')) Object.defineProperty(HTMLElement.prototype, 'innerText', {
    configurable: true, get() { return this.textContent || ''; }, set(value: string) { this.textContent = value; },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
});
afterEach(() => { app?.unmount(); app = undefined; container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

async function mountReceptionApp() {
  if (!app) {
    app = createApp(App);
    app.use(createPinia());
    app.mount(container);
  }
  await vi.waitFor(() => expect(host.listeners.get('receive-patient')?.size).toBeGreaterThan(0));
}

function deliver(event: string, payload: unknown) {
  const callbacks = host.listeners.get(event);
  expect(callbacks?.size, event).toBeGreaterThan(0);
  for (const callback of callbacks!) callback({ event, id: 1, payload });
}

describe('App reception capsule refill', () => {
  it.each(['voice', 'chronic-refill'] as const)('keeps an unbound cached %s result out of the dynamic editor', async channel => {
    const close = vi.fn();
    const pane = document.createElement('div');
    const view = createApp({ setup: () => () => h(ConsultationResultPage, {
      channel, intentResult: { ...partial, channel }, intentSource: 'cache', initialPatientData: buildPatientContext({ payload: patient })!,
      onReturnToReception: close,
    }) });
    view.use(createPinia());
    view.mount(pane);
    try {
      expect(pane.querySelector('.vcn-left-panel')).toBeNull();
      expect(pane.querySelector('.footer-submit-btn')).toBeNull();
      expect(pane.textContent).toContain('HIS');
      pane.querySelector('button')!.click();
      expect(close).toHaveBeenCalledOnce();
      expect(host.analyzeFields).not.toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });

  it.each(['dynamic', 'fixed'])('keeps a failed HIS template lookup at the capsule and retries it (%s build)', async mode => {
    vi.stubEnv('VITE_OUTPATIENT_EMR_TEMPLATE_MODE', mode);
    host.requestTemplate.mockResolvedValueOnce(null).mockResolvedValueOnce(template);
    const generate = vi.mocked(generateChronicRefillRecord).mockResolvedValue(partial);
    await receiveForRefill();
    refillAction()!.click();
    await vi.waitFor(() => expect(host.requestTemplate).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(refillAction()?.disabled).toBe(false));
    expect(resultPanel()).toBeNull();
    expect(resultSubmit()).toBeNull();
    expect(generate).not.toHaveBeenCalled();
    expect(host.submit).not.toHaveBeenCalled();

    refillAction()!.click();
    await vi.waitFor(() => expect(resultSubmit()?.disabled).toBe(false));
    expect(host.requestTemplate).toHaveBeenCalledTimes(2);
    expect(generate).toHaveBeenCalledOnce();
    expect(resultPanel()?.textContent).not.toContain('当前显示通用病历');
    expect(resultPanel()?.querySelectorAll('.clinical-record-line')).toHaveLength(1);
  });

  it('keeps repeated capsule clicks without a template or lookup ticket in reception in the default build', async () => {
    const generate = vi.mocked(generateChronicRefillRecord);
    await mountReceptionApp();
    deliver('receive-patient', patient);
    await vi.waitFor(() => expect(refillAction()?.disabled).toBe(false));
    for (let i = 0; i < 3; i++) {
      refillAction()!.click();
      await nextTick();
      await vi.waitFor(() => expect(refillAction()?.disabled).toBe(false));
      expect(resultPanel()).toBeNull();
      expect(resultSubmit()).toBeNull();
    }
    expect(generate).not.toHaveBeenCalled();
    expect(host.requestTemplate).not.toHaveBeenCalled();
    expect(host.submit).not.toHaveBeenCalled();
  });

  it.each(['requested', 'fixed', 'startVoice'] as const)('keeps the refill channel and uses the current template (%s)', async entry => {
    const refillReceptionId = 'SYN-RECEPTION-ID';
    const expectsTemplate = entry !== 'fixed';
    if (entry === 'fixed') vi.stubEnv('VITE_OUTPATIENT_EMR_TEMPLATE_MODE', 'fixed');
    let returnCurrentTemplate!: (value: typeof template) => void;
    host.requestTemplate.mockResolvedValue(null);
    if (entry === 'requested') {
      host.requestTemplate.mockReturnValue(new Promise<typeof template>(resolve => { returnCurrentTemplate = resolve; }));
    }
    let complete!: () => void;
    const waitForCompletion = new Promise<void>(resolve => { complete = resolve; });
    const generate = vi.mocked(generateChronicRefillRecord).mockImplementation(async (_patient, _candidate, options) => {
      options?.onPartial?.(partial);
      await waitForCompletion;
      return partial;
    });
    await mountReceptionApp();
    deliver('receive-patient', entry === 'fixed' ? patient : { ...patient, refillReceptionId });
    const button = () => container.querySelector<HTMLButtonElement>('.rc-refill-action');
    await vi.waitFor(() => expect(button()?.textContent).toContain('复诊配药'));
    if (entry === 'startVoice') deliver('start-voice-consultation', { ...patient, outpatientEmr: template });
    button()!.click();
    if (entry === 'requested') {
      await vi.waitFor(() => expect(host.requestTemplate).toHaveBeenCalledOnce());
      expect(generate).not.toHaveBeenCalled();
      expect(container.querySelector('.vcn-left-panel')).toBeNull();
      returnCurrentTemplate(template);
    }
    await vi.waitFor(() => expect(container.querySelector('.assistant-title')?.textContent).toContain('复诊配药'));
    if (entry === 'requested') {
      expect(host.requestTemplate).toHaveBeenCalledExactlyOnceWith({ refillReceptionId, patientId: patient.idPi, visitId: patient.idVis });
    } else {
      expect(host.requestTemplate).not.toHaveBeenCalled();
    }
    const progress = container.querySelector('.generation-progress')!;
    expect(progress.textContent).toContain('复诊核查');
    expect(progress.textContent).not.toContain('诊疗路由');
    const panel = container.querySelector<HTMLElement>('.vcn-left-panel')!;
    const labels = () => Array.from(panel.querySelectorAll('.clinical-record-line label'), node => node.textContent);
    const notice = '本次接诊未收到 HIS 病历模板，当前显示通用病历。';
    if (expectsTemplate) {
      await vi.waitFor(() => expect(panel.textContent).toContain('未记录'));
      expect(panel.textContent).not.toContain(record.chiefComplaint);
      expect(labels()).toEqual(['主诉：']);
      expect(panel.textContent).not.toContain(notice);
    } else {
      await vi.waitFor(() => expect(panel.textContent).toContain(record.chiefComplaint));
      expect(labels()).toContain('现病史：');
      expect(panel.textContent).not.toContain(notice);
    }
    const line = () => panel.querySelector<HTMLElement>('.clinical-record-line')!;
    const submit = () => container.querySelector<HTMLButtonElement>('.footer-submit-btn')!;
    line().click();
    await nextTick();
    expect(panel.querySelector('[contenteditable="plaintext-only"]')).toBeNull();
    expect(submit().disabled).toBe(true);
    complete();
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    line().click();
    await nextTick();
    const edit = panel.querySelector<HTMLElement>('[contenteditable="plaintext-only"]')!;
    edit.innerText = '医生确认的合成续方记录';
    edit.dispatchEvent(new InputEvent('input', { bubbles: true }));
    edit.dispatchEvent(new FocusEvent('blur'));
    await vi.waitFor(() => expect(panel.textContent).toContain('医生确认的合成续方记录'));
    submit().click();
    await vi.waitFor(() => expect(host.submit).toHaveBeenCalledOnce());
    const saved = host.submit.mock.calls[0][0];
    expect(saved.outpatientRecord.chiefComplaint).toBe('医生确认的合成续方记录');
    if (expectsTemplate) {
      expect(saved).toMatchObject({ requestId: template.requestId, fieldValues: { 主诉文本: '医生确认的合成续方记录' } });
      expect(saved.templateBindingSource).toBe(entry === 'requested' ? 'reception' : undefined);
    } else {
      expect(saved).not.toHaveProperty('templateMetadata');
    }
    expect(generate).toHaveBeenCalledOnce();
    expect(host.analyzeFields).toHaveBeenCalledTimes(expectsTemplate ? 1 : 0);
  });
});

const refillAction = () => container.querySelector<HTMLButtonElement>('.rc-refill-action');
const resultPanel = () => container.querySelector<HTMLElement>('.vcn-left-panel');
const resultSubmit = () => container.querySelector<HTMLButtonElement>('.footer-submit-btn');

async function receiveForRefill(info = patient, withLookup = true) {
  await mountReceptionApp();
  deliver('receive-patient', withLookup ? { ...info, refillReceptionId: 'SYN-RESUME-' + info.idVis } : info);
  await vi.waitFor(() => expect(refillAction()).not.toBeNull());
}

it('keeps the new refill template when HIS stops the old visit and immediately receives the patient again', async () => {
  await receiveForRefill();
  const newVisit = { ...patient, idVis: 'SYN-VISIT-AFTER-STOP' };
  host.requestTemplate.mockResolvedValue(template);
  const generate = vi.mocked(generateChronicRefillRecord).mockResolvedValue(partial);
  deliver('stop-consultation', null);
  deliver('receive-patient', { ...newVisit, refillReceptionId: 'SYN-NEW-RECEPTION' });
  await vi.waitFor(() => expect(container.querySelector<HTMLElement>('.ball-layer')?.style.display).toBe('none'));
  await vi.waitFor(() => expect(refillAction()?.disabled).toBe(false));
  refillAction()!.click();
  await vi.waitFor(() => expect(resultSubmit()?.disabled).toBe(false));
  expect(host.requestTemplate).toHaveBeenCalledExactlyOnceWith({
    refillReceptionId: 'SYN-NEW-RECEPTION', patientId: patient.idPi, visitId: newVisit.idVis,
  });
  expect(resultPanel()?.textContent).not.toContain('当前显示通用病历');
  expect(host.cancelPending).not.toHaveBeenCalled();
  expect(generate).toHaveBeenCalledOnce();
});

async function collapseToCapsule() {
  const collapse = container.querySelector<HTMLButtonElement>('.assistant-toolbar button[aria-label="收起"]');
  expect(collapse).not.toBeNull();
  collapse!.click();
  await vi.waitFor(() => expect(refillAction()).not.toBeNull());
}

async function reopenRefill() {
  const button = refillAction()!;
  expect(button.disabled).toBe(false);
  button.click();
  await vi.waitFor(() => expect(container.querySelector('.assistant-title')?.textContent).toContain('复诊配药'));
  expect(container.querySelector('.rcs-condition')).toBeNull();
}

async function doubleClickBall() {
  const ballLayer = container.querySelector<HTMLElement>('.ball-layer')!;
  const assistantLayer = container.querySelector<HTMLElement>('.assistant-layer')!;
  await vi.waitFor(() => {
    expect(ballLayer.style.display).not.toBe('none');
    expect(ballLayer.classList.contains('is-content-hidden')).toBe(false);
    expect(assistantLayer.style.display).toBe('none');
  });
  container.querySelector('.floating-ball')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  await vi.waitFor(() => {
    expect(assistantLayer.style.display).not.toBe('none');
    expect(ballLayer.style.display).toBe('none');
  });
}

async function editRecordLine(label: string, value: string) {
  const line = Array.from(resultPanel()!.querySelectorAll<HTMLElement>('.clinical-record-line'))
    .find(row => row.querySelector('label')?.textContent === label + '：')!;
  line.click();
  await nextTick();
  const edit = resultPanel()!.querySelector<HTMLElement>('[contenteditable="plaintext-only"]')!;
  edit.innerText = value;
  edit.dispatchEvent(new InputEvent('input', { bubbles: true }));
  edit.dispatchEvent(new FocusEvent('blur'));
  await vi.waitFor(() => expect(resultPanel()!.textContent).toContain(value));
}

const editComplaint = (value: string) => editRecordLine('主诉', value);

function secondaryDiagnosis() {
  return Array.from(container.querySelectorAll<HTMLElement>('.vcn-diagnosis-item'))
    .find(item => item.textContent?.includes('糖尿病'))!;
}

function refillPlanWithAvailableMedicine(): ClinicalResultInput {
  host.hisAdapter.mockReturnValue({
    fetchPatientInfo: async () => null, fetchPatientHistory: async () => null, fetchOutpatientMedicalRecord: async () => null,
    fetchFrequencyDictionary: async () => [{ key: 'BID', text: '每日两次', execCount: 2 }],
    fetchMedicineUsageDictionary: async () => [],
    fetchAvailablePharmacies: async () => [{ name: '合成药房', idSto: 'SYN-STORE', idDept: 'SYN-DEPT' }],
    fetchMedicineProDetail: async () => ({
      active: true, productName: '合成片', productId: 'SYN-MEDICINE', dose: '1', doseUnit: '片',
      defaultSingleDose: '1', defaultFrequency: 'BID', defaultRoute: '口服', storeId: 'SYN-STORE', specSale: '5mg/片', unitSale: '片',
      raw: { idMedPro: 'SYN-MEDICINE', idSto: 'SYN-STORE', unitDose: '片', dose: '1', unitPre: '片', unitSale: '片', unitSaleFactor: 1, priceSale: 2 },
    }),
    getContextScope: () => ({ orgCode: 'SYN-ORG', tenantId: 'SYN-TENANT' }),
    fetchAvailableMedicineInventory: async () => [{ storeId: 'SYN-STORE', productId: 'SYN-MEDICINE', availableQuantity: 100, unitPrice: 2 }],
    checkMedicineInventoryEnough: async () => ({ code: 200, message: '' }),
    fetchMedicineStoreIds: async () => [], fetchExecutionDepartments: async () => [], getDefaultExecDeptId: () => '',
  });
  return { ...partial, diagnoses: [
    { name: '高血压', code: 'I10', matchedItem: { id: 'SYN-HT', name: '高血压', code: 'I10' } },
    { name: '糖尿病', code: 'E11', matchedItem: { id: 'SYN-DM', name: '糖尿病', code: 'E11' } },
  ], treatments: [{
    type: 'medicine', name: '合成片', selected: true, sourceType: 'explicit', dosage: '1', dosageUnit: '片',
    days: '7', frequency: '每日两次', frequencyKey: 'BID', route: '口服', usage: '餐后', totalQty: '14',
    totalUnit: '片', spec: '5mg/片', totalManualEdited: true, matchStatus: 'exact',
    matchedItem: { id: 'SYN-MEDICINE', name: '合成片', storeIds: ['SYN-STORE'] },
  }] };
}

describe('resuming the current refill through the reception capsule', () => {
  it.each(['HIS', 'fixed'] as const)('resumes a streaming and then edited %s refill without requesting it again', async kind => {
    if (kind === 'fixed') vi.stubEnv('VITE_OUTPATIENT_EMR_TEMPLATE_MODE', 'fixed');
    host.requestTemplate.mockResolvedValue(template);
    const initial = refillPlanWithAvailableMedicine();
    let finish!: () => void;
    const stream = new Promise<void>(resolve => { finish = resolve; });
    const generate = vi.mocked(generateChronicRefillRecord).mockImplementation(async (_patient, _scope, options) => {
      options?.onPartial?.(initial);
      await stream;
      return initial;
    });
    await receiveForRefill(patient, kind === 'HIS');
    refillAction()!.click();
    const streamingText = kind === 'HIS' ? '未记录' : record.chiefComplaint;
    await vi.waitFor(() => expect(resultPanel()?.textContent).toContain(streamingText));
    expect(resultSubmit()!.disabled).toBe(true);
    await collapseToCapsule();
    await reopenRefill();
    expect(resultPanel()!.textContent).toContain(streamingText);
    expect(resultSubmit()!.disabled).toBe(true);
    expect(generate).toHaveBeenCalledOnce();
    expect(host.requestTemplate).toHaveBeenCalledTimes(kind === 'HIS' ? 1 : 0);

    await collapseToCapsule();
    finish();
    await nextTick();
    await reopenRefill();
    await vi.waitFor(() => expect(container.querySelector('.generation-progress')).toBeNull());
    await vi.waitFor(() => expect(resultSubmit()?.disabled).toBe(false));
    const updated = '医生确认的当前轮次病历';
    await editComplaint(updated);
    const secondary = secondaryDiagnosis();
    expect(secondary.classList.contains('selected')).toBe(true);
    Array.from(secondary.querySelectorAll('button')).find(button => button.textContent?.trim() === '移除')!.click();
    await vi.waitFor(() => expect(secondaryDiagnosis().classList.contains('selected')).toBe(false));
    const selectedMedicine = container.querySelector<HTMLButtonElement>('button[aria-label="将合成片移出方案"]')!;
    expect(selectedMedicine.getAttribute('aria-pressed')).toBe('true');
    selectedMedicine.click();
    const removedMedicine = () => container.querySelector('button[aria-label="将合成片纳入方案"]');
    await vi.waitFor(() => expect(removedMedicine()?.getAttribute('aria-pressed')).toBe('false'));
    expect(host.analyzeFields).toHaveBeenCalledTimes(kind === 'HIS' ? 1 : 0);
    for (let i = 0; i < 2; i++) {
      await collapseToCapsule();
      await reopenRefill();
      expect(resultPanel()!.textContent).toContain(updated);
      expect(secondaryDiagnosis().classList.contains('selected')).toBe(false);
      expect(removedMedicine()?.getAttribute('aria-pressed')).toBe('false');
      expect(resultSubmit()!.disabled).toBe(false);
    }
    resultSubmit()!.click();
    await vi.waitFor(() => expect(host.submit).toHaveBeenCalledOnce());
    const saved = host.submit.mock.calls[0][0];
    expect(saved).toMatchObject({ outpatientRecord: { chiefComplaint: updated }, diagList: [{ naDiag: '高血压' }] });
    expect(saved.orderList ?? []).toEqual([]);
    if (kind === 'HIS') expect(saved).toMatchObject({ requestId: template.requestId, fieldValues: { 主诉文本: updated } });
    expect(generate).toHaveBeenCalledOnce();
    expect(host.requestTemplate).toHaveBeenCalledTimes(kind === 'HIS' ? 1 : 0);
    expect(host.analyzeFields).toHaveBeenCalledTimes(kind === 'HIS' ? 1 : 0);
  });

  it('asks for a multi-condition scope once per reception and clears the old result on a new visit', async () => {
    const diagnoses = ['高血压', '糖尿病'];
    host.assess.mockReturnValue({
      diagnosis: diagnoses[0], diagnoses, diagnosisGroups: diagnoses, medications: [], chronicVisitCount: 1,
      chronicVisits: [], diagnosisEvidenceText: '', medicationEvidenceText: '', evidenceText: '',
    });
    host.requestTemplate.mockResolvedValue(template);
    const generate = vi.mocked(generateChronicRefillRecord).mockResolvedValue(partial);
    await receiveForRefill();
    refillAction()!.click();
    const choices = () => Array.from(container.querySelectorAll<HTMLButtonElement>('.rcs-condition'));
    await vi.waitFor(() => expect(choices()).toHaveLength(2));
    expect(generate).not.toHaveBeenCalled();
    choices().find(button => button.textContent?.includes('高血压'))!.click();
    await nextTick();
    container.querySelector<HTMLButtonElement>('.rcs-confirm')!.click();
    await vi.waitFor(() => expect(resultSubmit()?.disabled).toBe(false));
    expect(generate.mock.calls[0][1].diagnoses).toEqual(['高血压']);
    await collapseToCapsule();
    await reopenRefill();
    expect(resultPanel()!.textContent).toContain(record.chiefComplaint);
    expect(generate).toHaveBeenCalledOnce();
    expect(host.requestTemplate).toHaveBeenCalledOnce();

    await receiveForRefill({ ...patient, idVis: 'SYN-NEW-VISIT' });
    refillAction()!.click();
    await vi.waitFor(() => expect(choices()).toHaveLength(2));
    expect(generate).toHaveBeenCalledOnce();
    choices().find(button => button.textContent?.includes('糖尿病'))!.click();
    await nextTick();
    container.querySelector<HTMLButtonElement>('.rcs-confirm')!.click();
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
    expect(generate.mock.calls[1][1].diagnoses).toEqual(['糖尿病']);
    expect(host.requestTemplate).toHaveBeenCalledTimes(2);
  });

  it.each(['result', 'capsule'] as const)('reopens the saved refill when HIS confirms success on the %s', async location => {
    host.requestTemplate.mockResolvedValue(template);
    const initial = refillPlanWithAvailableMedicine();
    initial.chronicRefillReview = { summary: '合成复诊核查', items: [{
      id: 'control-status', question: '近期控制情况如何？', description: '', basis: '', priority: 'general',
      confidence: 'low', evidence: 'unknown', recommendedValue: 'not-asked',
      options: [
        { value: 'stable', label: '近期控制平稳', recordText: '近期控制平稳。' },
        { value: 'not-asked', label: '暂未询问', recordText: '' },
      ],
    }] };
    const generate = vi.mocked(generateChronicRefillRecord).mockResolvedValue(initial);
    const selectedMedicine = () => container.querySelector<HTMLButtonElement>('button[aria-label="将合成片移出方案"]');
    const removedMedicine = () => container.querySelector<HTMLButtonElement>('button[aria-label="将合成片纳入方案"]');
    const reviewOption = () => Array.from(container.querySelectorAll<HTMLButtonElement>('.refill-review-option'))
      .find(option => option.textContent?.includes('近期控制平稳'));
    await receiveForRefill();
    refillAction()!.click();
    await vi.waitFor(() => expect(resultSubmit()?.disabled).toBe(false));
    const edited = '医生已核实本次复诊用药';
    await editComplaint(edited);
    expect(secondaryDiagnosis().classList.contains('selected')).toBe(true);
    Array.from(secondaryDiagnosis().querySelectorAll('button')).find(button => button.textContent?.trim() === '移除')!.click();
    await vi.waitFor(() => expect(secondaryDiagnosis().classList.contains('selected')).toBe(false));
    selectedMedicine()!.click();
    await vi.waitFor(() => expect(removedMedicine()?.getAttribute('aria-pressed')).toBe('false'));
    reviewOption()!.click();
    await vi.waitFor(() => expect(reviewOption()?.classList.contains('selected')).toBe(true));
    resultSubmit()!.click();
    await vi.waitFor(() => expect(host.submit).toHaveBeenCalledOnce());
    const sent = host.submit.mock.calls[0][0];
    expect(sent).toMatchObject({ requestId: template.requestId, fieldValues: { 主诉文本: edited }, diagList: [{ naDiag: '高血压' }] });
    expect(sent.orderList ?? []).toEqual([]);
    if (location === 'capsule') {
      await collapseToCapsule();
      await reopenRefill();
      expect(resultPanel()!.textContent).toContain(edited);
      expect(resultSubmit()!.disabled).toBe(true);
      await collapseToCapsule();
    }
    expect(host.submit).toHaveBeenCalledOnce();
    expect(host.analyzeFields).toHaveBeenCalledOnce();
    expect(host.requestTemplate).toHaveBeenCalledOnce();
    expect(generate).toHaveBeenCalledOnce();
    deliver('consultation-reference-feedback', {
      requestId: sent.requestId, consultationId: patient.idVis, referenceType: 'batch', action: 'batch', status: 'success',
    });
    await vi.waitFor(() => expect(refillAction()).not.toBeNull());
    for (let reopen = 0; reopen < 2; reopen++) {
      await reopenRefill();
      expect(generate).toHaveBeenCalledOnce();
      expect(resultPanel()?.textContent).toContain(edited);
      expect(container.querySelector('.generation-progress')).toBeNull();
      expect(secondaryDiagnosis().classList.contains('selected')).toBe(false);
      expect(removedMedicine()?.getAttribute('aria-pressed')).toBe('false');
      if (!reviewOption()) container.querySelector<HTMLButtonElement>('.refill-review-trigger')!.click();
      await vi.waitFor(() => expect(reviewOption()?.classList.contains('selected')).toBe(true));
      expect(resultSubmit()?.disabled).toBe(false);
      expect(host.submit).toHaveBeenCalledOnce();
      expect(host.requestTemplate).toHaveBeenCalledOnce();
      expect(host.analyzeFields).toHaveBeenCalledOnce();
      if (reopen === 0) await collapseToCapsule();
    }

    const revised = '医生补充核实后的主诉';
    await editComplaint(revised);
    removedMedicine()!.click();
    await vi.waitFor(() => expect(selectedMedicine()?.getAttribute('aria-pressed')).toBe('true'));
    expect(host.submit).toHaveBeenCalledOnce();
    resultSubmit()!.click();
    await vi.waitFor(() => expect(host.submit).toHaveBeenCalledTimes(2));
    const revisedWriteback = host.submit.mock.calls[1][0];
    expect(revisedWriteback).toMatchObject({
      fieldValues: { 主诉文本: revised }, orderList: [{ idSrv: 'SYN-MEDICINE' }], diagList: [{ naDiag: '高血压' }],
    });
    deliver('consultation-reference-feedback', {
      requestId: revisedWriteback.requestId, consultationId: patient.idVis, referenceType: 'batch', action: 'batch', status: 'success',
    });
    await vi.waitFor(() => expect(refillAction()).not.toBeNull());
    await reopenRefill();
    expect(resultPanel()?.textContent).toContain(revised);
    expect(selectedMedicine()?.getAttribute('aria-pressed')).toBe('true');
    expect(generate).toHaveBeenCalledOnce();
    expect(host.analyzeFields).toHaveBeenCalledOnce();
    expect(host.requestTemplate).toHaveBeenCalledOnce();
    expect(host.submit).toHaveBeenCalledTimes(2);
  });

  it('releases a failed recording and fetches a fresh refill template for the same reception', async () => {
    vi.spyOn(audioRecorder, 'setOnAudioChunk').mockImplementationOnce(() => {
      throw new DOMException('Synthetic recording initialization failure', 'NotReadableError');
    });
    const nextTemplate = { ...template, requestId: 'SYN-REFILL-AFTER-RECORDING-ERROR' };
    host.requestTemplate.mockResolvedValue(nextTemplate);
    vi.mocked(generateChronicRefillRecord).mockResolvedValue(partial);
    await receiveForRefill();
    deliver('start-voice-consultation', { ...patient, outpatientEmr: template });
    await vi.waitFor(() => expect(host.cancelRound).toHaveBeenCalledWith(expect.objectContaining({
      refillReceptionId: 'SYN-RESUME-' + patient.idVis,
      result: expect.objectContaining({ resultType: 'cancelled', consultationId: patient.idVis, releasedVoiceRequestId: template.requestId }),
    })));
    await doubleClickBall();
    await vi.waitFor(() => expect(refillAction()?.disabled).toBe(false));
    refillAction()!.click();
    await vi.waitFor(() => expect(resultSubmit()?.disabled).toBe(false));
    expect(host.requestTemplate).toHaveBeenCalledExactlyOnceWith({
      refillReceptionId: 'SYN-RESUME-' + patient.idVis, patientId: patient.idPi, visitId: patient.idVis,
    });
    resultSubmit()!.click();
    await vi.waitFor(() => expect(host.submit).toHaveBeenCalledWith(expect.objectContaining({
      requestId: nextTemplate.requestId, templateBindingSource: 'reception',
    })));
  });

  it('discards the suspended round when the doctor confirms 放弃', async () => {
    const nextTemplate = { ...template, requestId: 'SYN-FRESH-REQUEST-AFTER-ABANDON' };
    host.requestTemplate.mockResolvedValueOnce(template).mockResolvedValueOnce(nextTemplate);
    const generate = vi.mocked(generateChronicRefillRecord).mockResolvedValue(partial);
    await receiveForRefill();
    refillAction()!.click();
    await vi.waitFor(() => expect(resultSubmit()?.disabled).toBe(false));
    const edited = '已放弃的合成病历';
    expect(resultPanel()!.textContent).not.toContain('当前显示通用病历');
    await editComplaint(edited);
    await collapseToCapsule();
    await reopenRefill();
    container.querySelector<HTMLButtonElement>('.footer-cancel-btn')!.click();
    await nextTick();
    container.querySelector<HTMLButtonElement>('.confirm-btn.danger')!.click();
    await vi.waitFor(() => expect(host.cancelRound).toHaveBeenCalledWith(expect.objectContaining({
      refillReceptionId: 'SYN-RESUME-' + patient.idVis,
    })));
    await doubleClickBall();
    await vi.waitFor(() => expect(refillAction()).not.toBeNull());
    refillAction()!.click();
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(resultSubmit()?.disabled).toBe(false));
    expect(resultPanel()!.textContent).not.toContain(edited);
    expect(resultPanel()!.textContent).not.toContain('当前显示通用病历');
    expect(host.requestTemplate).toHaveBeenCalledTimes(2);
    resultSubmit()!.click();
    await vi.waitFor(() => expect(host.submit).toHaveBeenCalledWith(expect.objectContaining({
      requestId: nextTemplate.requestId, templateBindingSource: 'reception',
    })));
  });

  it('retains the reviewed refill after a failed receipt and starts fresh after a new reception', async () => {
    const nextTemplate = { ...template, requestId: 'SYN-NEXT-RECEPTION-REQUEST' };
    host.requestTemplate.mockResolvedValueOnce(template).mockResolvedValueOnce(nextTemplate);
    const generate = vi.mocked(generateChronicRefillRecord).mockResolvedValue(partial);
    await receiveForRefill();
    refillAction()!.click();
    await vi.waitFor(() => expect(resultSubmit()?.disabled).toBe(false));
    const edited = '需要重试回写的合成主诉';
    await editComplaint(edited);
    resultSubmit()!.click();
    await vi.waitFor(() => expect(host.submit).toHaveBeenCalledOnce());
    const feedback = { requestId: template.requestId, consultationId: patient.idVis, referenceType: 'batch', action: 'batch' };
    deliver('consultation-reference-feedback', { ...feedback, status: 'failed' });
    await vi.waitFor(() => expect(resultSubmit()?.disabled).toBe(false));
    await collapseToCapsule();
    await reopenRefill();
    expect(resultPanel()?.textContent).toContain(edited);
    expect(host.submit).toHaveBeenCalledOnce();
    expect(host.requestTemplate).toHaveBeenCalledOnce();
    expect(host.analyzeFields).toHaveBeenCalledOnce();
    expect(generate).toHaveBeenCalledOnce();
    resultSubmit()!.click();
    await vi.waitFor(() => expect(host.submit).toHaveBeenCalledTimes(2));
    deliver('consultation-reference-feedback', { ...feedback, status: 'success' });
    await vi.waitFor(() => expect(refillAction()).not.toBeNull());

    host.analyzeFields.mockResolvedValue(JSON.stringify({ 主诉文本: '新接诊的合成主诉' }));
    deliver('receive-patient', { ...patient, refillReceptionId: 'SYN-ANOTHER-RECEPTION' });
    await vi.waitFor(() => expect(resultPanel()).toBeNull());
    await vi.waitFor(() => expect(refillAction()?.disabled).toBe(false));
    refillAction()!.click();
    await vi.waitFor(() => expect(resultSubmit()?.disabled).toBe(false));
    expect(resultPanel()?.textContent).toContain('新接诊的合成主诉');
    expect(resultPanel()?.textContent).not.toContain(edited);
    expect(host.requestTemplate).toHaveBeenLastCalledWith({
      refillReceptionId: 'SYN-ANOTHER-RECEPTION', patientId: patient.idPi, visitId: patient.idVis,
    });
    expect(host.requestTemplate).toHaveBeenCalledTimes(2);
    expect(host.analyzeFields).toHaveBeenCalledTimes(2);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(host.submit).toHaveBeenCalledTimes(2);
  });

  it('retains the reception template ticket when the capsule is closed before its first refill', async () => {
    host.requestTemplate.mockResolvedValue(template);
    const generate = vi.mocked(generateChronicRefillRecord).mockResolvedValue(partial);
    await receiveForRefill();
    container.querySelector<HTMLButtonElement>('button[aria-label="关闭接诊胶囊"]')!.click();
    await doubleClickBall();
    await vi.waitFor(() => expect(refillAction()?.disabled).toBe(false));
    expect(host.cancelPending).not.toHaveBeenCalled();
    refillAction()!.click();
    await vi.waitFor(() => expect(resultSubmit()?.disabled).toBe(false));
    expect(host.requestTemplate).toHaveBeenCalledExactlyOnceWith({
      refillReceptionId: 'SYN-RESUME-' + patient.idVis, patientId: patient.idPi, visitId: patient.idVis,
    });
    expect(generate).toHaveBeenCalledOnce();
    expect(resultPanel()?.querySelectorAll('.clinical-record-line')).toHaveLength(1);
  });

  it('closes the reception capsule to the ball without cancelling the pending HIS request and restores on double-click', async () => {
    host.requestTemplate.mockResolvedValue(template);
    const generate = vi.mocked(generateChronicRefillRecord).mockResolvedValue(partial);
    await receiveForRefill();
    refillAction()!.click();
    await vi.waitFor(() => expect(resultSubmit()?.disabled).toBe(false));
    const edited = '收成悬浮球前医生已核对';
    await editComplaint(edited);
    resultSubmit()!.click();
    await vi.waitFor(() => expect(host.submit).toHaveBeenCalledOnce());
    await collapseToCapsule();
    container.querySelector<HTMLButtonElement>('button[aria-label="关闭接诊胶囊"]')!.click();
    await doubleClickBall();
    await vi.waitFor(() => expect(container.querySelector('.assistant-title')?.textContent).toContain('复诊配药'));
    expect(resultPanel()!.textContent).toContain(edited);
    expect(resultSubmit()!.disabled).toBe(true);
    expect(host.cancelPending).not.toHaveBeenCalled();
    expect(host.submit).toHaveBeenCalledOnce();
    expect(host.requestTemplate).toHaveBeenCalledOnce();
    expect(host.analyzeFields).toHaveBeenCalledOnce();
    expect(generate).toHaveBeenCalledOnce();
  });
});

type HistoryLayout = 'compound' | 'preset' | 'empty';

function firstScreenTemplate(layout: HistoryLayout) {
  const field = (id: string, text = '', selectable = false) => ({
    ID: id, NAME: id, TYPE: selectable ? 'select' : 'text', READONLY: false, TEXT: text, VALUE: text,
    ...(selectable && { BINDINGDATA: [{ VALUE: '1', TEXT: '有' }, { VALUE: '0', TEXT: '无' }] }),
  });
  const history = layout === 'compound'
    ? [field('门诊观察史有无', '', true), field('既往史说明', '本次 HIS 原文记录了门诊观察。')]
    : [field('既往史文本', layout === 'preset' ? '本次 HIS 原文记录了门诊观察。' : '')];
  const chapters = [
    { ID: 'chief', NAME: '主诉', eles: [field('主诉文本')] },
    { ID: 'present', NAME: '现病史', eles: [field('现病史文本')] },
    { ID: 'past', NAME: '既往史', eles: history },
    { ID: 'exam', NAME: '体格检查', eles: [field('足部检查说明', '本次 HIS 已记录足部检查。'), field('其他体格检查')] },
  ];
  return {
    templateId: 'SYN-FIRST-SCREEN-' + layout, templateName: '合成复诊专用模板', requestId: 'SYN-REQUEST-' + layout,
    targetFieldIds: chapters.flatMap(chapter => chapter.eles.map(leaf => leaf.ID)),
    templateDefinition: JSON.stringify(chapters.map(chapter => ({ ...chapter, ARTICLE: chapter.NAME }))),
    templateHtml: chapters.map(chapter => '<section data-id="' + chapter.ID + '" data-name="' + chapter.NAME + '" data-article="' + chapter.NAME + '">'
      + chapter.eles.map(leaf => '<p><span data-id="' + leaf.ID + '" data-name="' + leaf.NAME + '" data-type="' + leaf.TYPE
        + '" data-readonly="false"><span class="tag-value">' + leaf.TEXT + '</span></span></p>').join('') + '</section>').join(''),
  };
}

function recordLines(element: ParentNode) {
  return Array.from(element.querySelectorAll('.clinical-record-line'), node => node.textContent?.trim());
}

describe('ordinary voice and chronic refill on the same HIS template', () => {
  it.each([
    { first: 'voice', withLookup: true },
    { first: 'chronic-refill', withLookup: true },
    { first: 'voice', withLookup: false },
  ] as const)('writes and reopens both channels starting with $first (refill lookup: $withLookup)', async ({ first, withLookup }) => {
    const voiceTemplate = { ...template, requestId: 'SYN-ALTERNATE-VOICE' };
    const refillTemplate = withLookup ? { ...template, requestId: 'SYN-ALTERNATE-REFILL' } : voiceTemplate;
    const voiceText = '合成语音咳嗽三天';
    host.requestTemplate.mockResolvedValue(refillTemplate);
    vi.mocked(generateChronicRefillRecord).mockResolvedValue(partial);
    vi.spyOn(audioRecorder, 'start').mockResolvedValue();
    vi.spyOn(RealtimeSpeechService.prototype, 'start').mockResolvedValue();
    vi.spyOn(medicalDataService, 'ensureDiagnosisCatalogReady').mockResolvedValue();
    host.voiceStream.mockImplementation(async (_messages, emit: (chunk: string) => void) => {
      const events = [
        { event: 'template_chapter', data: { chapterId: 'chief', fieldValues: { 主诉文本: voiceText } } },
        { event: 'record_core', data: { chiefComplaint: voiceText } },
        { event: 'history_context', data: {} },
        { event: 'diagnoses', data: [] },
        { event: 'recommendation_plan', data: { mode: 'explicit_only' } },
        { event: 'record_suggestions', data: [] },
        { event: 'explicit_orders', data: [] },
        { event: 'record_extra', data: {} },
        { event: 'done', data: {} },
      ];
      emit(events.map(event => JSON.stringify(event)).join('\n') + '\n');
    });

    await receiveForRefill(patient, withLookup);
    const order = first === 'voice' ? ['voice', 'chronic-refill'] : ['chronic-refill', 'voice'];
    for (const [index, channel] of [...order, ...order].entries()) {
      const isRefill = channel === 'chronic-refill';
      const reopening = index >= order.length;
      const source = isRefill ? refillTemplate : voiceTemplate;
      const chiefComplaint = isRefill ? record.chiefComplaint : voiceText;
      const initialEdit = chiefComplaint + '，第一次核对';
      const edited = reopening ? chiefComplaint + '，再次调整' : initialEdit;
      if (isRefill) {
        refillAction()!.click();
      } else {
        const entry = reopening ? { ...source, requestId: 'SYN-VOICE-REOPEN-NEW-INCIDENTAL-ID' } : source;
        deliver('start-voice-consultation', { ...patient, outpatientEmr: entry });
        if (!reopening) {
          await vi.waitFor(() => expect(container.querySelector('.voice-capsule-wrapper')).not.toBeNull());
          deliver('debug-simulate-voice-transcript', { requestId: source.requestId, transcript: '这三天有些咳嗽' });
        }
      }
      await vi.waitFor(() => {
        expect(resultPanel()?.textContent).toContain(reopening ? initialEdit : chiefComplaint);
        expect(resultSubmit()?.disabled).toBe(false);
      });
      expect(host.submit).toHaveBeenCalledTimes(index);
      await editComplaint(edited);
      resultSubmit()!.click();
      await vi.waitFor(() => expect(host.submit).toHaveBeenCalledTimes(index + 1));
      const payload = host.submit.mock.calls[index][0];
      expect(payload).toMatchObject({
        consultationId: patient.idVis, requestId: source.requestId, fieldValues: { 主诉文本: edited },
      });
      expect(payload.templateBindingSource).toBe(isRefill && withLookup ? 'reception' : undefined);
      deliver('consultation-reference-feedback', {
        consultationId: patient.idVis, requestId: source.requestId, referenceType: 'batch', action: 'batch', status: 'success',
      });
      await vi.waitFor(() => expect(refillAction()?.disabled).toBe(false));
    }
    expect(host.voiceStream).toHaveBeenCalledOnce();
    expect(host.requestTemplate).toHaveBeenCalledTimes(withLookup ? 1 : 0);
  });

  it.each<HistoryLayout>(['compound', 'preset', 'empty'])('opens the ordinary empty chapters before rendering formal chronic fields (%s)', async layout => {
    const source = firstScreenTemplate(layout);
    const context = { visitId: patient.idVis, template: source };
    const recognition = await prepareVoiceOutpatientRecognitionTemplate(context, [], () => true);
    expect(recognition).toBeDefined();
    const historyId = layout === 'compound' ? '既往史说明' : '既往史文本';
    const fields: Record<string, string> = {
      主诉文本: '正式字段的本次主诉', 现病史文本: '正式字段的本次现病史',
      [historyId]: '正式字段的本次既往史', 足部检查说明: '正式字段的本次查体',
      ...(layout === 'compound' ? { 门诊观察史有无: '有' } : {}),
    };
    const currentRecord = buildOutpatientRecord({
      chiefComplaint: '合成主诉草稿', historyOfPresentIllness: '合成现病史草稿',
      pastMedicalHistory: resolveHistoryRecordTemplate('pastMedicalHistory', '既往确诊高血压。'), chronicFollowUp: true,
    });
    expect(currentRecord.pastMedicalHistory).toContain('疟疾史');
    expect(currentRecord.physicalExam).toContain('{体温}');
    const streaming = { ...partial, ...currentRecord, outpatientRecord: currentRecord };
    const referenceContainer = document.createElement('div');
    document.body.appendChild(referenceContainer);
    const voiceResult = shallowRef<ClinicalResultInput>({
      ...streaming, channel: 'voice', voiceTemplateDocument: buildVoiceOutpatientEmrDocument(recognition!, {}),
    });
    const voice = createApp({ setup: () => () => h(ConsultationResultPage, {
      channel: 'voice', intentResult: voiceResult.value,
      initialPatientData: buildPatientContext({ payload: patient })!, consultationRoundId: 'SYN-VOICE-REFERENCE',
      intentSource: 'llm', voiceOutpatientEmrContext: context,
    }) });
    voice.use(createPinia());
    let reference: Array<string | undefined>;
    let formalReference: Array<string | undefined>;
    try {
      voice.mount(referenceContainer);
      await vi.waitFor(() => expect(recordLines(referenceContainer)).toHaveLength(4));
      reference = recordLines(referenceContainer);
      expect(reference).toEqual(['主诉：未记录', '现病史：未记录', '既往史：未记录', '体格检查：未记录']);
      voiceResult.value = { ...voiceResult.value,
        generation: { status: 'complete', readySections: [] },
        voiceTemplateDocument: buildVoiceOutpatientEmrDocument(recognition!, fields),
        voiceTemplateDraft: { ...recognition!.identity, fieldValues: fields },
      };
      await vi.waitFor(() => expect(recordLines(referenceContainer).join(' ')).toContain(fields[historyId]));
      formalReference = recordLines(referenceContainer);
    } finally {
      voice.unmount();
      referenceContainer.remove();
    }

    let finish!: () => void;
    let publish!: (result: ClinicalResultInput) => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const generate = vi.mocked(generateChronicRefillRecord).mockImplementation(async (_patient, _scope, options) => {
      publish = result => options?.onPartial?.(result);
      publish(streaming);
      await done;
      return streaming;
    });
    host.requestTemplate.mockResolvedValue(source);
    let finishMapping!: (text: string) => void;
    host.analyzeFields.mockReturnValue(new Promise<string>(resolve => { finishMapping = resolve; }));
    const frames: string[] = [];
    const observer = new MutationObserver(() => { if (resultPanel()) frames.push(resultPanel()!.textContent ?? ''); });
    observer.observe(container, { subtree: true, childList: true, characterData: true });
    try {
      await receiveForRefill();
      refillAction()!.click();
      await vi.waitFor(() => expect(recordLines(container)).toEqual(reference));
      expect(resultSubmit()!.disabled).toBe(true);
      publish({ ...streaming, voiceTemplateDraft: {
        ...recognition!.identity, requestId: 'SYN-OLD-REQUEST', fieldValues: { [historyId]: '旧任务的既往史' },
      } });
      await nextTick();
      expect(recordLines(container)).toEqual(reference);
      resultPanel()!.querySelector<HTMLElement>('.clinical-record-line')!.click();
      await nextTick();
      expect(resultPanel()!.querySelector('[contenteditable="plaintext-only"]')).toBeNull();
      finish();
      await vi.waitFor(() => expect(host.analyzeFields).toHaveBeenCalledOnce());
      expect(recordLines(container)).toEqual(reference);
      expect(resultSubmit()!.disabled).toBe(true);
      finishMapping(JSON.stringify(fields));
      await vi.waitFor(() => expect(resultSubmit()?.disabled).toBe(false));
      expect(recordLines(container)).toEqual(formalReference);
      await editComplaint('医生确认后的本次主诉');
      resultSubmit()!.click();
      await vi.waitFor(() => expect(host.submit).toHaveBeenCalledOnce());
      const saved = host.submit.mock.calls[0][0];
      expect(saved).toMatchObject({
        requestId: source.requestId, templateBindingSource: 'reception',
        fieldValues: { 主诉文本: '医生确认后的本次主诉', [historyId]: '正式字段的本次既往史', 足部检查说明: '正式字段的本次查体' },
      });
      expect(saved.outpatientRecord).toMatchObject({
        chiefComplaint: '医生确认后的本次主诉', historyOfPresentIllness: fields.现病史文本,
        pastMedicalHistory: expect.stringContaining(fields[historyId]),
        physicalExam: expect.stringContaining(fields.足部检查说明),
      });
      expect(generate).toHaveBeenCalledOnce();
      expect(host.requestTemplate).toHaveBeenCalledOnce();
      expect(frames.some(text => /合成(?:主诉|现病史)草稿|疟疾史|脑血管病史|\{体温\}|\{收缩压\}|旧任务的既往史|当前显示通用病历/.test(text))).toBe(false);
    } finally {
      observer.disconnect();
      finish();
      finishMapping('{}');
    }
  });
});
