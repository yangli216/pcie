// @vitest-environment jsdom
// Real result page, parser, model prompt/normalization, template editor and
// merged writeback builder. Only native I/O, model and snapshot HTTP are Fake.
import { OUTPATIENT_EMR_PROMPT_VERSION } from '@features/outpatient-emr/lib/outpatientEmrPromptGenerator';
import { syntheticFieldPolicy, syntheticReceipt } from '@/test/template-parsing/outpatientFieldPolicyFixture';
import policyWire from '@/test/template-parsing/fixtures/outpatient-field-policy-wire.json';
import * as snapshots from '@features/outpatient-emr/api/outpatientEmrTemplateSnapshotService';
import { createApp, defineComponent, h, nextTick, ref, shallowRef, type App, type Ref, type VNode } from 'vue';
import { createPinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
// @ts-expect-error Node built-ins are available in Vitest without a direct @types/node dependency.
import { runInNewContext } from 'node:vm';
import type MedHermes from '../../sdk/med-hermes-sdk';
import sdkSource from '../../sdk/med-hermes-sdk.js?raw';
import type { ViewType } from '@/constants/windowSizes';
import type { AppPatient } from '@/types/appState';
import { useEventListeners } from '@/composables/useEventListeners';
import { useReceptionSessionController } from '@features/reception/model/useReceptionSessionController';
import { useGeneratedClinicalResultSession } from '@features/consultation-result/model/useGeneratedClinicalResultSession';
import * as receptionRisk from '@features/reception-risk';
import ReceptionCapsule from '@features/reception/ui/ReceptionCapsule.vue';
import {
  getVoiceConsultationCacheScope, getVoiceConsultationEditorSnapshot, persistVoiceConsultationCacheEntry, type VoiceEditorSnapshot,
} from '@features/voice-consultation/model/voiceConsultationCache';
import { buildPatientContext } from '@/utils/patientContext';
import { medicalDataService } from '@/services/medicalData';
import type { TreatmentRecommendation } from '@/types/consultation';
import * as regionalClient from '@/services/regionalClient';
import { submitConsultationUserLog } from '@/services/consultationUserLog';
import { audioRecorder } from '@/services/audioRecorder';
import { RealtimeSpeechService } from '@/services/aliyunSpeech';
import { buildOutpatientRecord } from '@features/clinical-result/outpatientRecord';
import type { ClinicalResultInput } from '@features/clinical-result/clinicalResultContract';
import { buildVoiceOutpatientEmrDocument, prepareVoiceOutpatientRecognitionTemplate } from '@features/outpatient-emr/lib/voiceOutpatientEmrRecognition';
import { parseOutpatientEmrTemplate } from '@features/outpatient-emr/lib/outpatientEmrTemplate';
import { hashOutpatientEmrTemplate } from '@features/outpatient-emr/lib/outpatientEmrWriteback';
import { clearVoiceOutpatientEmrRecordDraftCache } from '@features/outpatient-emr/lib/voiceOutpatientEmrDraftCache';
import { useVoiceOutpatientEmrWorkflow } from '@features/outpatient-emr/model/useVoiceOutpatientEmrWorkflow';
import type { VoiceOutpatientEmrStartContext } from '@features/outpatient-emr/types';
import internalMedicineHtml from '@/test/template-parsing/fixtures/his-internal-medicine-template.html?raw';
import internalMedicineDefinition from '@/test/template-parsing/fixtures/his-internal-medicine-template.json?raw';
import VoiceCapsule from '@features/voice-consultation/ui/VoiceCapsule.vue';
import VoiceConsultationNew from './VoiceConsultationNew.vue';
import ConsultationResultPage from '@features/consultation-result/ui/ConsultationResultPage.vue';

const host = vi.hoisted(() => ({
  received: [] as Array<Record<string, any>>,
  listeners: new Map<string, Set<(event: any) => void>>(),
  model: vi.fn(),
  examLabCatalog: vi.fn(),
  toast: vi.fn(),
  diagnosis: vi.fn(),
  regenerate: vi.fn(),
}));
vi.mock('@tauri-apps/plugin-deep-link', () => ({ onOpenUrl: vi.fn(async () => vi.fn()) }));

vi.mock('@tauri-apps/api/core', async original => ({
  ...await original<any>(),
  invoke: async (command: string, args: any) => {
    if (command === 'complete_consultation') host.received.push(JSON.parse(JSON.stringify(args.result)));
  },
}));
vi.mock('@tauri-apps/api/event', async original => ({
  ...await original<any>(),
  listen: async (name: string, callback: (event: any) => void) => {
    const callbacks = host.listeners.get(name) || new Set();
    host.listeners.set(name, callbacks);
    callbacks.add(callback);
    return () => callbacks.delete(callback);
  },
  emit: async () => {},
  emitTo: async () => {},
}));
vi.mock('@tauri-apps/plugin-store', async original => {
  const store = { get: async () => null, set: async () => {}, save: async () => {}, delete: async () => true };
  return { ...await original<any>(), load: async () => store,
    Store: class { static load = async () => store; static get = async () => null; },
    LazyStore: class { get = store.get; set = store.set; save = store.save; delete = store.delete; } };
});
vi.mock('@/services/his', async original => {
  const adapter = {
    fetchMedicineOneYuanFlag: async ({ id }: { id: string }, store: string) => ({
      isOneYuan: id === 'SYN-PRIVATE-CATALOG-ID' && store === 'SYN-STORE' ? true : null, raw: [],
    }),
    fetchPatientInfo: async () => null,
    fetchPatientHistory: async () => null,
    fetchOutpatientMedicalRecord: async () => null,
    fetchInstitutionMedicalItemsCatalog: host.examLabCatalog,
    fetchMedicalItemDetail: async () => null,
    fetchFrequencyDictionary: async () => [{ key: 'BID', text: '每日两次', execCount: 2 }],
    fetchMedicineUsageDictionary: async () => [],
    fetchAvailablePharmacies: async () => [{ name: '合成药房', idSto: 'SYN-STORE', idDept: 'SYN-DEPT' }],
    fetchMedicineProDetail: async () => ({
      active: true, productName: '合成片', productId: 'SYN-PRIVATE-CATALOG-ID',
      dose: '1', doseUnit: '片', defaultSingleDose: '1', defaultFrequency: 'BID',
      defaultRoute: '口服', storeId: 'SYN-STORE', specSale: '5mg/片', unitSale: '片',
      raw: { idMedPro: 'SYN-PRIVATE-CATALOG-ID', idSto: 'SYN-STORE', unitDose: '片',
        dose: '1', unitPre: '片', unitSale: '片', unitSaleFactor: 1, priceSale: 2 },
    }),
    getContextScope: () => ({ orgCode: 'SYN-ORG', tenantId: 'SYN-TENANT' }),
    fetchAvailableMedicineInventory: async () => [{
      storeId: 'SYN-STORE', productId: 'SYN-PRIVATE-CATALOG-ID', availableQuantity: 100, unitPrice: 2,
    }],
    checkMedicineInventoryEnough: async () => ({ code: 200, message: '' }),
    fetchMedicineStoreIds: async () => [],
    fetchExecutionDepartments: async () => [],
    getDefaultExecDeptId: () => '',
  };
  return { ...await original<any>(), getHisAdapter: () => adapter };
});
vi.mock('@/services/llm', async original => ({
  ...await original<any>(),
  analyzePatientRisks: vi.fn(async () => []),
  chat: async (...args: any[]) => {
    if (args[4]?.traceContext?.scene === 'voice-consultation-diagnosis') return host.diagnosis(...args);
    if (args[4]?.traceContext?.scene === 'clinical-result-regeneration') return host.regenerate(...args);
    throw new Error('Synthetic test: unrelated model offline');
  },
  chatFast: (...args: any[]) => args[4]?.traceContext?.scene === 'outpatient-emr-analysis'
    ? host.model(...args)
    : Promise.resolve(JSON.stringify({ isNeeded: false, severity: 'none', items: [] })),
}));
vi.mock('@/services/consultationUserLog', async original => ({
  ...await original<any>(),
  submitConsultationUserLog: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@features/outpatient-emr/api/outpatientEmrTemplateSnapshotService', () => ({
  resolveOutpatientEmrTemplateSnapshot: vi.fn().mockResolvedValue({ cacheHit: false }),
  persistOutpatientEmrTemplateSnapshot: vi.fn().mockImplementation(input => syntheticReceipt(input)),
}));
vi.mock('@tauri-apps/plugin-http', async original => ({
  ...await original<any>(),
  fetch: async () => { throw new Error('Synthetic test: HTTP offline'); },
}));

let app: App | undefined;
let container: HTMLDivElement;
async function settle(): Promise<void> {
  await nextTick();
  await new Promise(resolve => setTimeout(resolve, 10));
  await nextTick();
}

beforeEach(() => {
  clearVoiceOutpatientEmrRecordDraftCache();
  host.received.length = 0;
  host.listeners.clear();
  host.toast.mockClear();
  host.examLabCatalog.mockReset().mockResolvedValue([]);
  medicalDataService.clearAvailableExamLabItems();
  host.diagnosis.mockReset().mockResolvedValue('[]');
  host.model.mockReset();
  host.regenerate.mockReset();
  host.model.mockResolvedValue(JSON.stringify({ 主诉文本: '咳嗽3天', 现病史文本: '受凉后咳嗽3天，无发热。' }));
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal('fetch', async () => { throw new Error('Synthetic test: browser HTTP offline'); });
  if (!Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText')) {
    Object.defineProperty(HTMLElement.prototype, 'innerText', {
      configurable: true,
      get() { return this.textContent || ''; },
      set(value: string) { this.textContent = value; },
    });
  }
  if (!HTMLElement.prototype.scrollTo) {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value() {} });
  }
});
afterEach(async () => {
  vi.unstubAllEnvs();
  app?.unmount();
  app = undefined;
  container?.remove();
  await settle();
  vi.unstubAllGlobals();
});

function templateContext(): VoiceOutpatientEmrStartContext {
  return {
    visitId: 'SYN-VOICE-TPL-VISIT',
    template: {
      templateId: 'SYN-VOICE-TPL', templateName: '合成 HIS 内科布局', requestId: 'SYN-VOICE-TPL-REQUEST',
      targetFieldIds: ['主诉文本', '现病史文本'],
      templateHtml: '<table><tbody><tr><td>HIS 自定义门诊抬头</td></tr></tbody></table>'
        + '<section data-id="article-chief" data-article="主诉" data-name="主诉"><h3>HIS 主诉栏</h3>'
        + '<span data-id="主诉文本" data-name="主诉文本" data-type="text" data-readonly="false"><span class="tag-value"></span></span></section>'
        + '<section data-id="article-history" data-article="现病史" data-name="现病史"><h3>HIS 病史栏</h3>'
        + '<span data-id="现病史文本" data-name="现病史文本" data-type="text" data-readonly="false"><span class="tag-value"></span></span></section>',
      templateDefinition: JSON.stringify([
        { ID: 'article-chief', NAME: '主诉', ARTICLE: '主诉', eles: [
          { ID: '主诉文本', NAME: '主诉文本', TYPE: 'text', READONLY: false, VALUE: '', TEXT: '' },
        ] },
        { ID: 'article-history', NAME: '现病史', ARTICLE: '现病史', eles: [
          { ID: '现病史文本', NAME: '现病史文本', TYPE: 'text', READONLY: false, VALUE: '', TEXT: '' },
        ] },
      ]),
    },
  };
}

function fiveFieldTemplateContext(hiddenVitals: boolean, vitalField = '体温'): VoiceOutpatientEmrStartContext {
  const context = templateContext();
  const extra = [
    { id: 'past', title: '既往史', fields: ['请输入既往史'] },
    { id: 'exam', title: '体格检查', fields: [vitalField, '其他体格检查'] },
    { id: 'notes', title: '注意事项及宣教', fields: ['注意事项文本'] },
  ];
  const definition = JSON.parse(context.template.templateDefinition);
  for (const chapter of extra) {
    context.template.targetFieldIds.push(...chapter.fields);
    context.template.templateHtml += `<section data-id="${chapter.id}" data-article="${chapter.title}" data-name="${chapter.title}">`
      + chapter.fields.map(id => `<span data-id="${id}" data-name="${id}" data-type="text" data-readonly="false"></span>`).join('') + '</section>';
    definition.push({ ID: chapter.id, NAME: chapter.title, ARTICLE: chapter.title, eles: chapter.fields.map(id => ({
      ID: id, NAME: id, TYPE: 'text', READONLY: false, VALUE: '', TEXT: '',
    })) });
  }
  context.template.templateDefinition = JSON.stringify(definition);
  const persist = vi.mocked(snapshots.persistOutpatientEmrTemplateSnapshot);
  const previous = persist.getMockImplementation()!;
  persist.mockImplementation(async input => {
    const receipt = syntheticReceipt(input);
    receipt.fieldPolicy!.fieldVisibility = { [vitalField]: !hiddenVitals };
    receipt.fieldPolicy!.fields = receipt.fieldPolicy!.fields.map(rule => rule.fieldId === '体温'
      ? { ...rule, aiSuitable: false, promptSource: 'not_ai', resolvedPrompt: null, unmentionedDefault: null } : rule);
    return receipt;
  });
  onTestFinished(() => { persist.mockImplementation(previous); });
  return context;
}

function syntheticVoicePatient(visitId: string, gender: string) {
  return buildPatientContext({ payload: {
    patientId: 'SYN-VOICE-TPL-PATIENT', visitId, patientName: '合成患者', gender, ageText: '55岁',
  } })!;
}

async function mountResultView(render: () => VNode): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  app = createApp(defineComponent({ setup: () => render }));
  app.use(createPinia());
  app.provide('showToast', host.toast);
  app.mount(container);
  await settle();
}

async function mountResult(
  context: VoiceOutpatientEmrStartContext,
  factsReady: Ref<boolean> = ref(true),
  capturing: Ref<boolean> = ref(false),
  treatments: ClinicalResultInput['treatments'] = [],
  editorSnapshot?: VoiceEditorSnapshot,
  patientGender = '男',
  factSuggestions: ClinicalResultInput['factSuggestions'] = [],
  options: {
    legacyCache?: boolean;
    seedVoiceCache?: boolean;
    reopenFromCache?: boolean;
    templateError?: string;
    fieldValues?: Record<string, string | null>;
    snapshotId?: string;
    policyRevision?: number;
    decoded?: { templateHtml: string; templateDefinition: string };
    streaming?: Ref<boolean>;
    failed?: Ref<boolean>;
    onCancel?: () => void;
    onRetryGeneration?: () => void;
    chapters?: Array<Pick<NonNullable<ClinicalResultInput['voiceTemplateDocument']>['chapters'][number], 'chapterId' | 'title' | 'fieldIds'>>;
    cachedChapterTexts?: Record<string, string>;
    record?: Partial<ReturnType<typeof buildOutpatientRecord>>;
    diagnoses?: ClinicalResultInput['diagnoses'];
  } = {},
): Promise<ReturnType<typeof vi.fn>> {
  const generated = {
    ...buildOutpatientRecord({ chiefComplaint: '咳嗽3天', historyOfPresentIllness: '受凉后咳嗽3天，无发热。', ...options.record }),
    pastMedicalHistory: options.record?.pastMedicalHistory ?? '',
  };
  const intent: ClinicalResultInput = {
    ...generated, allergyHistory: '', currentMedicationHistory: '', symptoms: ['咳嗽'], negativeSymptoms: ['发热'],
    diagnoses: options.diagnoses ?? [{ name: '急性上呼吸道感染', code: 'J06.900', matchedItem: { id: 'SYN-DX', name: '急性上呼吸道感染', code: 'J06.900' } }],
    treatments, treatmentPlan: '', healthEducation: '', outpatientRecord: generated, factSuggestions,
    recommendationPolicy: { autoFetchTreatments: false, allowTreatmentRefresh: false },
    generation: { status: 'complete', readySections: ['record_core', 'history_context', 'diagnoses', 'record_suggestions', 'record_extra'] },
  };
  const { template } = context;
  const source = options.decoded || template;
  if (options.templateError) intent.voiceTemplateError = options.templateError;
  else if (!options.legacyCache) intent.voiceTemplateDraft = {
    visitId: context.visitId, templateId: template.templateId, requestId: template.requestId,
    snapshotId: options.snapshotId ?? 'SYN-SNAPSHOT', policyRevision: options.policyRevision ?? 0, ruleSetVersion: OUTPATIENT_EMR_PROMPT_VERSION,
    templateHash: await hashOutpatientEmrTemplate(source.templateHtml, source.templateDefinition),
    targetFieldIds: [...template.targetFieldIds], fieldValues: options.fieldValues ?? {},
  };
  if (options.chapters && intent.voiceTemplateDraft) {
    const prepared = await prepareVoiceOutpatientRecognitionTemplate(context, [], () => true);
    expect(prepared).toBeDefined();
    intent.voiceTemplateDocument = buildVoiceOutpatientEmrDocument(prepared!, options.fieldValues);
    expect(intent.voiceTemplateDocument.chapters.map(chapter => ({
      chapterId: chapter.chapterId, title: chapter.title, fieldIds: chapter.editableFieldIds,
    }))).toEqual(expect.arrayContaining(options.chapters));
    for (const chapter of intent.voiceTemplateDocument.chapters) {
      if (options.cachedChapterTexts?.[chapter.chapterId]) chapter.text = options.cachedChapterTexts[chapter.chapterId];
    }
  }
  const streamingIntent: ClinicalResultInput = {
    ...intent, voiceTemplateDraft: undefined, generation: { ...intent.generation!, status: 'streaming' },
  };
  const patient = syntheticVoicePatient(context.visitId, patientGender);
  if (editorSnapshot || options.seedVoiceCache) persistVoiceConsultationCacheEntry({
    consultationId: context.visitId, ownerScope: getVoiceConsultationCacheScope(patient),
    intentResult: intent, transcribedText: '合成同轮语音', savedAt: Date.now(),
    editorSnapshot: editorSnapshot && { ...editorSnapshot, consultationRoundId: 'SYN-VOICE-TPL-ROUND' },
  });
  const closed = vi.fn();
  await mountResultView(() => capturing.value
    ? h(VoiceCapsule, { onStop: () => { capturing.value = false; } })
    : h(VoiceConsultationNew, {
      initialPatientData: patient, intentResult: factsReady.value ? (options.failed?.value
        ? { ...intent, generation: { ...intent.generation!, status: 'error', message: '合成超时，已保留当前内容。' } }
        : options.streaming?.value ? streamingIntent : intent) : null,
      intentSource: options.reopenFromCache || editorSnapshot || options.legacyCache || options.cachedChapterTexts ? 'cache' : 'llm', channel: 'voice',
      consultationRoundId: 'SYN-VOICE-TPL-ROUND', voiceOutpatientEmrContext: context, onClose: closed,
      onCancel: options.onCancel, onRetryGeneration: options.onRetryGeneration,
    }));
  return closed;
}

function submit(): HTMLButtonElement {
  return container.querySelector<HTMLButtonElement>('.footer-submit-btn')!;
}

function field(id: string): HTMLElement {
  return recordLine(id.replace(/文本$/u, ''))?.closest<HTMLElement>('.record-field')!;
}

async function editField(id: string, text: string): Promise<void> {
  const target = field(id);
  target.querySelector<HTMLElement>('.clinical-record-line')!.click();
  await nextTick();
  const editor = target.querySelector<HTMLElement>('[role="textbox"][contenteditable="plaintext-only"]')!;
  editor.innerText = text;
  editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
  editor.dispatchEvent(new FocusEvent('blur'));
  await nextTick();
}

function recordLabels(): string[] {
  return Array.from(container.querySelectorAll('.vcn-left-panel .clinical-record-line label'))
    .map(label => label.textContent?.trim() || '');
}

function recordLine(title: string): HTMLElement {
  return Array.from(container.querySelectorAll<HTMLElement>('.vcn-left-panel .clinical-record-line'))
    .find(line => line.querySelector('label')?.textContent === title + '：')!;
}

function recordText(title: string): string {
  const copy = recordLine(title).cloneNode(true) as HTMLElement;
  copy.querySelectorAll('label, .clinical-record-annotation-sign').forEach(node => node.remove());
  copy.querySelectorAll('.clinical-record-annotation').forEach(node => { node.textContent = node.textContent?.trim() || ''; });
  return copy.textContent?.trim() || '';
}

async function openSectionEditor(title: string): Promise<HTMLElement> {
  const trigger = container.querySelector<HTMLButtonElement>('.writeback-scope-trigger')!;
  if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
  await nextTick();
  const details = await vi.waitFor(() => {
    const review = container.querySelector<HTMLDetailsElement>('.template-review');
    expect(review).not.toBeNull();
    return review!;
  });
  details.open = true;
  return Array.from(details.querySelectorAll('fieldset')).find(group => group.querySelector('legend')?.textContent === title)!;
}

function changeSectionText(group: HTMLElement, title: string, value: string): void {
  const input = group.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${title}"]`)!;
  input.value = value;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function clickButton(root: HTMLElement, text: string): void {
  Array.from(root.querySelectorAll('button')).find(button => button.textContent?.trim() === text)!.click();
}

function familyTemplateContext(): VoiceOutpatientEmrStartContext {
  const context = templateContext();
  context.template.targetFieldIds.push('家族史分类', '家族史说明');
  context.template.templateHtml += '<section data-id="family" data-article="家族史" data-name="家族史">'
    + '<span data-id="家族史分类" data-name="家族史分类" data-type="select" data-readonly="false"></span>家族'
    + '<span data-id="家族史说明" data-name="家族史说明" data-type="text" data-readonly="false"></span>。</section>';
  const chapters = JSON.parse(context.template.templateDefinition);
  chapters.push({ ID: 'family', NAME: '家族史', ARTICLE: '家族史', eles: [
    { ID: '家族史分类', NAME: '家族史分类', TYPE: 'select', READONLY: false, VALUE: '', TEXT: '',
      BINDINGDATA: [{ VALUE: '1', TEXT: '有' }, { VALUE: '0', TEXT: '无' }] },
    { ID: '家族史说明', NAME: '家族史说明', TYPE: 'text', READONLY: false, VALUE: '', TEXT: '' },
  ] });
  context.template.templateDefinition = JSON.stringify(chapters);
  host.model.mockResolvedValue(JSON.stringify({ 主诉文本: '咳嗽3天', 现病史文本: '无发热', 家族史分类: '无', 家族史说明: '遗传病史' }));
  return context;
}

async function feedback(requestId: string, consultationId = 'SYN-VOICE-TPL-VISIT', status = 'success'): Promise<void> {
  for (const callback of host.listeners.get('consultation-reference-feedback') || []) {
    callback({ payload: { requestId, consultationId, referenceType: 'batch', action: 'batch', status } });
  }
  await settle();
}

function catalogLab(id: string, name: string, lisCategory = 'SYN-LIS') {
  return {
    id, idSrv: id, code: id, name, naSrv: name, category: '检验', sdSrv: '41', idDeptExec: 'SYN-LAB-DEPT',
    jsonField: JSON.stringify({ idLisCategory: lisCategory, fgCombination: '1' }),
  };
}

function cachedLab(row: ReturnType<typeof catalogLab>): TreatmentRecommendation {
  return { type: 'lab_test', sourceType: 'inferred', name: row.name, reason: '合成检验目的',
    matchedItem: row, matchStatus: 'exact', selected: true, execDept: row.idDeptExec, insuranceType: '1' };
}

function chronicRefillIntent(record: ReturnType<typeof buildOutpatientRecord>): ClinicalResultInput {
  return {
    ...record, outpatientRecord: record, channel: 'chronic-refill',
    allergyHistory: '', currentMedicationHistory: '', symptoms: [], negativeSymptoms: [],
    diagnoses: [{ name: '高血压', code: 'I10', matchedItem: { id: 'SYN-DX', name: '高血压', code: 'I10' } }],
    treatments: [], treatmentPlan: '', healthEducation: '',
    recommendationPolicy: { autoFetchTreatments: false, allowTreatmentRefresh: false },
    generation: { status: 'streaming', readySections: ['record_core', 'history_context', 'diagnoses', 'review_plan', 'recommended_medicines'] },
  };
}

function chronicRefillPlan(record: ReturnType<typeof buildOutpatientRecord>) {
  const result = chronicRefillIntent(record);
  result.diagnoses.push({ name: '糖尿病', code: 'E11', matchedItem: { id: 'SYN-DM', name: '糖尿病', code: 'E11' } });
  result.treatments = [{
    type: 'medicine', name: '合成片', selected: true, sourceType: 'explicit', dosage: '1', dosageUnit: '片',
    days: '7', frequency: '每日两次', frequencyKey: 'BID', route: '口服', usage: '餐后',
    totalQty: '14', totalUnit: '片', spec: '5mg/片', totalManualEdited: true,
    matchedItem: { id: 'SYN-PRIVATE-CATALOG-ID', name: '合成片', storeIds: ['SYN-STORE'] }, matchStatus: 'exact',
  }];
  return result;
}

async function mountChronicEntry() {
  const view = ref<ViewType>('reception-capsule');
  const patient = ref<AppPatient | null>(null);
  const intent = shallowRef<ClinicalResultInput | null>(null);
  const source = ref<'llm' | 'cache' | null>(null);
  const round = ref<string | null>(null);
  const closed = vi.fn();
  let listeners!: ReturnType<typeof useEventListeners>;
  const shell = defineComponent({ setup() {
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient: patient });
    const reception = useReceptionSessionController(patient);
    const session = useGeneratedClinicalResultSession({
      intentResult: intent, intentSource: source, consultationRoundId: round,
      resetCurrentSession: () => { intent.value = null; },
      openResultView: async () => { view.value = 'voice-consultation'; },
      cloneResult: value => JSON.parse(JSON.stringify(value)),
    });
    listeners = useEventListeners({
      currentView: view, currentPatient: patient, isWorking: ref(true), showToast: host.toast,
      receiveOutpatientEmrTemplate: workflow.receiveTemplate, bindChronicRefillTemplate: workflow.prepareChronicRefillTemplate,
      prepareVoiceOutpatientEmr: workflow.prepareFromStartVoice, refreshVoiceOutpatientEmr: workflow.refreshTemplate,
      clearVoiceOutpatientEmr: workflow.clear, receptionSession: reception, generatedClinicalResultSession: session,
      appWindow: ref(null), transitioning: ref(false), isHovered: ref(false), hoveredBtnIndex: ref(-1), ringMenuRef: ref(null),
      inpatientEmrRequest: ref(null), exiting: ref(false), resizeTimeoutRef: ref(null), handleWindowMove: vi.fn(),
      persistCurrentWindowSize: vi.fn(), hasCachedVoiceResult: () => false, hasActiveVoiceResult: () => Boolean(intent.value),
      resetVoiceSessionState: vi.fn(), clearVoiceConsultationCache: vi.fn(), clearMinimizedConsultationSessions: vi.fn(),
      queueConsultationAssistTrigger: vi.fn(),
      workMode: { enterWorkMode: vi.fn(), openReceptionCapsule: vi.fn(), resizeReceptionCapsule: vi.fn(), exitWork: vi.fn() },
      navigation: {
        openConsultation: vi.fn(), openVoiceConsultation: vi.fn(), openTreatmentPlan: vi.fn(), openOutpatientFollowUp: vi.fn(),
        openReportInterpretation: vi.fn(), openInpatientEmr: vi.fn(), openDifferentialDiagnosis: vi.fn(),
        startVoiceInteraction: async () => { view.value = 'voice-interaction'; },
      },
    });
    return () => {
      if (view.value === 'voice-consultation') return h(ConsultationResultPage, {
        initialPatientData: patient.value ?? undefined, intentResult: intent.value, intentSource: source.value,
        consultationRoundId: round.value, channel: intent.value?.channel,
        voiceOutpatientEmrContext: intent.value?.channel === 'chronic-refill' ? workflow.chronicRefillContext.value : workflow.startContext.value,
        onClose: closed,
      });
      if (view.value === 'voice-interaction') return h(VoiceCapsule);
      return h(ReceptionCapsule, {
        patientName: reception.patientName.value, gender: reception.patientGender.value, ageText: reception.patientAgeText.value,
        risks: reception.risks.value, analyzing: reception.isAnalyzing.value,
        chronicRefillCandidate: reception.chronicRefillCandidate.value, chronicRefillGenerating: reception.chronicRefillGenerating.value,
        onConfirmChronicRefill: listeners.confirmChronicRefill,
      });
    };
  } });
  await mountResultView(() => h(shell));
  await listeners.registerAllListeners();
  onTestFinished(() => listeners.unregisterAllListeners());

  const events: Record<string, string> = {
    '/consultation/receive': 'receive-patient', '/consultation/start-voice': 'start-voice-consultation',
    '/consultation/reference-feedback': 'consultation-reference-feedback',
  };
  const post = vi.fn(async (path: string, payload: unknown) => {
    const event = events[path];
    const callbacks = host.listeners.get(event);
    if (!callbacks?.size) throw Error('No native event listener for ' + path);
    for (const callback of callbacks) callback({ event, id: 1, payload: JSON.parse(JSON.stringify(payload)) });
    return { status: 'success' };
  });
  const module = { exports: {} };
  runInNewContext(sdkSource, { module, exports: module.exports, console });
  const Sdk = module.exports as new () => MedHermes & {
    _http: { post: typeof post };
    _callWithFallback: (httpCall: () => Promise<unknown>) => Promise<unknown>;
    _resumeEventChannelIfNeeded: () => void;
    _ensureInteractionChannel: () => void;
    _dispatchEnvelope: (envelope: unknown) => void;
  };
  const sdk = new Sdk();
  sdk._http.post = post;
  sdk._callWithFallback = call => call();
  sdk._resumeEventChannelIfNeeded = vi.fn();
  sdk._ensureInteractionChannel = vi.fn();
  return { sdk, post, closed };
}

describe('voice result with an HIS outpatient template', () => {
  it.each([
    { channel: 'chronic-refill', withTemplate: true },
    { channel: 'chronic-refill', withTemplate: false },
    { channel: 'voice', withTemplate: true },
  ] as const)('preserves $channel progress through the production result page with template = $withTemplate', async ({ channel, withTemplate }) => {
    if (!withTemplate) vi.stubEnv('VITE_OUTPATIENT_EMR_TEMPLATE_MODE', 'fixed');
    const context = fiveFieldTemplateContext(false);
    const patient = syntheticVoicePatient(context.visitId, '男');
    const record = buildOutpatientRecord({ chiefComplaint: '合成复诊主诉', historyOfPresentIllness: '合成病历内容' });
    const result = shallowRef<ClinicalResultInput>({
      ...chronicRefillIntent(record), channel,
      generation: { status: 'streaming', readySections: ['record_core', 'history_context', 'diagnoses'] },
    });
    if (withTemplate) await prepareVoiceOutpatientRecognitionTemplate(context, [], () => true);
    await mountResultView(() => h(ConsultationResultPage, {
      initialPatientData: patient, intentResult: result.value, intentSource: 'llm', channel: result.value.channel,
      consultationRoundId: 'SYN-FIRST-PARTIAL', voiceOutpatientEmrContext: withTemplate ? context : null,
    }));
    const progress = () => container.querySelector('.generation-progress')!.textContent;
    expect(container.querySelector('.has-voice-template') !== null).toBe(withTemplate);
    if (channel === 'voice') {
      expect(progress()).toContain('正在整理诊疗路由');
      expect(progress()).not.toContain('复诊核查');
      return;
    }
    expect(progress()).toContain('正在整理复诊核查');
    expect(progress()).not.toContain('诊疗路由');
    if (withTemplate) expect(recordText('主诉')).toBe('未记录');
    result.value = { ...result.value, generation: {
      status: 'streaming', readySections: [...result.value.generation!.readySections, 'review_plan'],
    } };
    await nextTick();
    expect(progress()).toContain('正在整理用药方案');
    expect(container.querySelector('.has-voice-template') !== null).toBe(withTemplate);
  });

  it('uses the template from a single startVoice after plain reception throughout capsule refill, review and SDK writeback', async () => {
    const { visitId, template } = templateContext();
    template.requestId = 'SYN-START-B-REQUEST';
    template.templateId = 'SYN-START-B';
    const paper = new DOMParser().parseFromString(template.templateHtml, 'text/html');
    paper.querySelector('[data-id="article-chief"]')!.before(paper.querySelector('[data-id="article-history"]')!);
    template.templateHtml = paper.body.innerHTML;
    const record = buildOutpatientRecord({ chiefComplaint: '合成高血压复诊', historyOfPresentIllness: '本次复诊核实用药。' });
    const plan = chronicRefillPlan(record);
    const assess = vi.spyOn(receptionRisk, 'assessChronicRefillCandidate').mockReturnValue({
      diagnosis: '高血压', diagnoses: ['高血压'], diagnosisGroups: ['高血压'], medications: [], chronicVisitCount: 1,
      chronicVisits: [], diagnosisEvidenceText: '', medicationEvidenceText: '', evidenceText: '',
    });
    let finishGeneration!: () => void;
    const generation = new Promise<void>(resolve => { finishGeneration = resolve; });
    const generate = vi.spyOn(receptionRisk, 'generateChronicRefillRecord').mockImplementation(async (_patient, _scope, options) => {
      options?.onPartial?.(plan);
      await generation;
      return plan;
    });
    onTestFinished(() => { assess.mockRestore(); generate.mockRestore(); });
    let finishMapping!: (value: string) => void;
    host.model.mockReturnValue(new Promise<string>(resolve => { finishMapping = resolve; }));

    const { sdk, post, closed } = await mountChronicEntry();
    const patient = { idPi: 'SYN-CAPSULE', idVis: visitId };
    await sdk.receivePatient(patient.idPi, { idVis: visitId });
    await vi.waitFor(() => expect(container.querySelector('.rc-refill-action')?.textContent).toContain('复诊配药'));
    // A click may occur while the native start event is still loading the template.
    const resolveSnapshot = vi.mocked(snapshots.resolveOutpatientEmrTemplateSnapshot);
    const readSnapshot = resolveSnapshot.getMockImplementation()!;
    let finishPreparation!: () => void;
    const preparation = new Promise<void>(resolve => { finishPreparation = resolve; });
    resolveSnapshot.mockImplementationOnce(async input => { await preparation; return readSnapshot(input); });
    const voiceStart = { ...patient, naPi: '合成患者', sdSexText: '男', ageText: '55岁', outpatientEmr: template };
    await sdk.startVoice(voiceStart);
    await vi.waitFor(() => expect(resolveSnapshot).toHaveBeenCalledWith(expect.objectContaining({ templateId: template.templateId })));
    container.querySelector<HTMLButtonElement>('.rc-refill-action')!.click();
    expect(generate).not.toHaveBeenCalled();
    finishPreparation();
    await vi.waitFor(() => expect(recordLabels()).toEqual(['现病史：', '主诉：']));
    expect(recordText('主诉')).toBe('未记录');
    expect(recordText('现病史')).toBe('未记录');
    const assertLocked = async () => {
      recordLine('主诉').click();
      await nextTick();
      expect(container.querySelector('.vcn-left-panel [contenteditable="plaintext-only"]')).toBeNull();
      expect(submit().disabled).toBe(true);
      submit().click();
      expect(host.received).toHaveLength(0);
    };
    await assertLocked();
    expect(host.model).not.toHaveBeenCalled();
    finishGeneration();
    await vi.waitFor(() => expect(host.model).toHaveBeenCalledTimes(1));
    await assertLocked();
    finishMapping(JSON.stringify({ 主诉文本: record.chiefComplaint, 现病史文本: record.historyOfPresentIllness }));
    await vi.waitFor(() => expect(submit().disabled).toBe(false));

    const edited = '高血压复诊续方，已核实现用药';
    await editField('主诉文本', edited);
    const secondary = Array.from(container.querySelectorAll<HTMLElement>('.vcn-diagnosis-item'))
      .find(item => item.textContent?.includes('糖尿病'))!;
    clickButton(secondary, '移除');
    await vi.waitFor(() => expect(secondary.classList.contains('selected')).toBe(false));
    const medicine = container.querySelector<HTMLButtonElement>('button[aria-label="将合成片移出方案"]')!;
    medicine.click();
    await vi.waitFor(() => expect(medicine.getAttribute('aria-pressed')).toBe('false'));
    medicine.click();
    await vi.waitFor(() => expect(medicine.getAttribute('aria-pressed')).toBe('true'));
    expect(recordText('主诉')).toBe(edited);
    expect(recordLabels()).toEqual(['现病史：', '主诉：']);
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    const payload = host.received[0];
    expect(payload).toMatchObject({
      visitId, requestId: template.requestId, resultType: 'record-confirmed',
      templateMetadata: { templateId: template.templateId, templateHash: await hashOutpatientEmrTemplate(template.templateHtml, template.templateDefinition) },
      fieldValues: { 主诉文本: edited, 现病史文本: record.historyOfPresentIllness },
      diagList: [{ naDiag: '高血压' }], orderList: [{ idSrv: 'SYN-PRIVATE-CATALOG-ID', naSrv: '合成片', amount: 14, fgQy: '1' }],
    });
    expect(payload).not.toHaveProperty('templateBindingSource');
    const saved = vi.fn();
    sdk.on('record-confirmed', saved);
    sdk._dispatchEnvelope({ event: { id: 'SYN-CAPSULE-SAVE', type: 'record-confirmed', consultationId: visitId, payload } });
    expect(saved).toHaveBeenCalledExactlyOnceWith(payload);
    await sdk.sendFeedback(template.requestId, 'success', '合成 HIS 保存成功');
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
    expect(post.mock.calls.slice(0, 2)).toEqual([
      ['/consultation/receive', patient], ['/consultation/start-voice', voiceStart],
    ]);
    expect(post.mock.calls.map(([path]) => path)).toEqual([
      '/consultation/receive', '/consultation/start-voice', '/consultation/reference-feedback',
    ]);
    expect(generate).toHaveBeenCalledOnce();
    expect(host.model).toHaveBeenCalledOnce();
  });

  it('shows the empty HIS document during streaming and template mapping, then writes reviewed fields', async () => {
    const context = fiveFieldTemplateContext(true);
    const paper = new DOMParser().parseFromString(context.template.templateHtml, 'text/html');
    paper.querySelector('[data-id="article-chief"]')!.before(paper.querySelector('[data-id="article-history"]')!);
    context.template.templateHtml = paper.body.innerHTML;
    await prepareVoiceOutpatientRecognitionTemplate(context, [], () => true);
    const patient = syntheticVoicePatient(context.visitId, '男');
    const record = buildOutpatientRecord({
      chiefComplaint: '高血压复诊配药', historyOfPresentIllness: '既往确诊高血压，本次复诊配药。',
      pastMedicalHistory: '有高血压病史。', physicalExam: '体温38.7℃。', familyHistory: '父亲有高血压史。',
      chronicFollowUp: true,
    });
    const result = shallowRef(chronicRefillIntent(record));
    let finishMapping!: (value: string) => void;
    host.model.mockReturnValue(new Promise<string>(resolve => { finishMapping = resolve; }));
    await mountResultView(() => h(VoiceConsultationNew, {
      initialPatientData: patient, intentResult: result.value, channel: 'chronic-refill', intentSource: 'llm',
      consultationRoundId: 'SYN-CHRONIC-ROUND', voiceOutpatientEmrContext: context,
    }));

    const panel = container.querySelector<HTMLElement>('.vcn-left-panel')!;
    const expectReadonlyPreview = async () => {
      expect(recordLabels().slice(0, 2)).toEqual(['现病史：', '主诉：']);
      expect(recordText('主诉')).toBe('未记录');
      expect(recordText('现病史')).toBe('未记录');
      expect(panel.textContent).not.toContain('38.7');
      expect(panel.textContent).not.toContain('父亲有高血压史');
      recordLine('主诉').click();
      await nextTick();
      expect(panel.querySelector('[contenteditable="plaintext-only"], [contenteditable="true"]')).toBeNull();
      expect(submit().disabled).toBe(true);
      submit().click();
      expect(host.received).toEqual([]);
    };
    expect(container.textContent).toContain('正在整理健康指导');
    await expectReadonlyPreview();
    expect(host.model).not.toHaveBeenCalled();

    const advice = '记录家庭血压，复诊时带上测量记录。';
    result.value = {
      ...result.value, healthEducation: advice, outpatientRecord: { ...record, precautions: advice },
      generation: { status: 'streaming', readySections: [...result.value.generation!.readySections, 'record_extra'] },
    };
    await nextTick();
    expect(panel.textContent).not.toContain(advice);
    result.value = { ...result.value, generation: { ...result.value.generation!, status: 'complete' } };
    await vi.waitFor(() => expect(host.model).toHaveBeenCalled());
    await expectReadonlyPreview();

    finishMapping(JSON.stringify({ 主诉文本: record.chiefComplaint, 现病史文本: record.historyOfPresentIllness }));
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    expect(recordText('主诉')).toBe(record.chiefComplaint);
    expect(recordLabels().slice(0, 2)).toEqual(['现病史：', '主诉：']);
    expect(recordLabels()).toContain('注意事项及宣教：');
    await editField('主诉文本', '高血压复诊续方，已核实');
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0]).toMatchObject({
      requestId: context.template.requestId, resultType: 'record-confirmed',
      templateMetadata: { templateId: context.template.templateId },
      fieldValues: { 主诉文本: '高血压复诊续方，已核实', 现病史文本: record.historyOfPresentIllness },
    });
  });

  it.each(['receivePatient', 'startVoice'] as const)('uses the template from %s for the first chronic preview, editing and writeback', async (entry) => {
    const previous = templateContext();
    const patient = ref(syntheticVoicePatient(previous.visitId, '男'));
    const workflow = useVoiceOutpatientEmrWorkflow({ currentPatient: patient });
    const patientInfo = { idPi: patient.value.idPi, idVis: previous.visitId };
    await workflow.prepareFromStartVoice({ ...patientInfo, outpatientEmr: previous.template });
    const next = {
      templateId: 'SYN-REFILL-HISTORY', templateName: '合成慢病史单章', requestId: 'SYN-REFILL-REQUEST',
      targetFieldIds: ['既往史文本'],
      templateHtml: '<section data-id="past" data-name="既往史" data-article="既往史">'
        + '<span data-id="既往史文本" data-name="既往史文本" data-type="text" data-readonly="false"></span></section>',
      templateDefinition: JSON.stringify([{ ID: 'past', NAME: '既往史', ARTICLE: '既往史',
        eles: [{ ID: '既往史文本', NAME: '既往史文本', TYPE: 'text', READONLY: false, TEXT: '', VALUE: '' }] }]),
    };
    const payload = { ...patientInfo, outpatientEmr: next };
    if (entry === 'receivePatient') workflow.receiveTemplate(patientInfo.idPi!, payload);
    else await workflow.prepareFromStartVoice(payload);
    expect(await workflow.prepareChronicRefillTemplate(true)).toBe('his-template');

    const record = buildOutpatientRecord({
      chiefComplaint: '复诊配药', historyOfPresentIllness: '本次复诊核实用药。', pastMedicalHistory: '既往高血压。', chronicFollowUp: true,
    });
    const result = shallowRef(chronicRefillIntent(record));
    await mountResultView(() => h(VoiceConsultationNew, {
      initialPatientData: patient.value, channel: 'chronic-refill', consultationRoundId: 'SYN-REFILL-ROUND',
      intentResult: result.value, intentSource: 'llm', voiceOutpatientEmrContext: workflow.chronicRefillContext.value,
    }));
    await vi.waitFor(() => expect(recordLabels()).toEqual(['既往史：']));
    expect(recordText('既往史')).toBe('未记录');
    expect(submit().disabled).toBe(true);
    expect(host.model).not.toHaveBeenCalled();

    host.model.mockResolvedValue(JSON.stringify({ 既往史文本: record.pastMedicalHistory }));
    result.value = { ...result.value, generation: { status: 'complete', readySections: [] } };
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    expect(recordLabels()).toEqual(['既往史：']);
    await editField('既往史文本', '医生已核实高血压病史。');
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0]).toMatchObject({
      requestId: next.requestId, templateMetadata: { templateId: next.templateId },
    });
    expect(host.received[0].fieldValues).toEqual({ 既往史文本: '医生已核实高血压病史。' });
    expect(host.received[0].templateBindingSource).toBe(entry === 'receivePatient' ? 'reception' : undefined);
  });

  it('drops the previous chronic preview and its late field mapping when the visit changes', async () => {
    const first = templateContext();
    const second = templateContext();
    second.visitId = 'SYN-SECOND-VISIT';
    second.template.requestId = 'SYN-SECOND-REQUEST';
    const paper = new DOMParser().parseFromString(second.template.templateHtml, 'text/html');
    paper.querySelector('[data-id="article-chief"]')!.before(paper.querySelector('[data-id="article-history"]')!);
    second.template.templateHtml = paper.body.innerHTML;
    await prepareVoiceOutpatientRecognitionTemplate(first, [], () => true);
    await prepareVoiceOutpatientRecognitionTemplate(second, [], () => true);
    const firstRecord = buildOutpatientRecord({ chiefComplaint: '首次合成慢病复诊', historyOfPresentIllness: '本轮核实用药。' });
    const nextRecord = buildOutpatientRecord({ chiefComplaint: '另次合成慢病复诊', historyOfPresentIllness: '本轮复查血压。' });
    const active = shallowRef(first);
    const result = shallowRef<ClinicalResultInput | null>(chronicRefillIntent(firstRecord));
    let finishFirst!: (value: string) => void;
    host.model.mockReturnValue(new Promise<string>(resolve => { finishFirst = resolve; }));
    await mountResultView(() => h(VoiceConsultationNew, {
      initialPatientData: syntheticVoicePatient(active.value.visitId, '男'),
      intentResult: result.value, channel: 'chronic-refill', intentSource: 'llm',
      consultationRoundId: active.value.visitId, voiceOutpatientEmrContext: active.value,
    }));
    const panel = container.querySelector<HTMLElement>('.vcn-left-panel')!;
    expect(recordLabels()).toEqual(['主诉：', '现病史：']);
    expect(recordText('主诉')).toBe('未记录');
    const firstResult = result.value!;
    result.value = { ...firstResult, generation: { ...firstResult.generation!, status: 'complete' } };
    await vi.waitFor(() => expect(host.model).toHaveBeenCalled());
    active.value = second;
    result.value = null;
    await nextTick();
    expect(panel.textContent).not.toContain(firstRecord.chiefComplaint);
    result.value = chronicRefillIntent(nextRecord);
    await vi.waitFor(() => expect(recordLabels()).toEqual(['现病史：', '主诉：']));
    finishFirst(JSON.stringify({ 主诉文本: '旧模板迟到结果' }));
    await settle();
    expect(recordText('主诉')).toBe('未记录');
    expect(panel.textContent).not.toContain(nextRecord.chiefComplaint);
    expect(panel.textContent).not.toContain(firstRecord.chiefComplaint);
    expect(panel.textContent).not.toContain('旧模板迟到结果');
    expect(submit().disabled).toBe(true);
  });

  it.each([true, false])('preserves the suspended refill editor and the original pending writeback (HIS template %s)', async withTemplate => {
    if (!withTemplate) vi.stubEnv('VITE_OUTPATIENT_EMR_TEMPLATE_MODE', 'fixed');
    const context = templateContext();
    const patient = syntheticVoicePatient(context.visitId, '男');
    const record = buildOutpatientRecord({ chiefComplaint: '合成慢病复诊', historyOfPresentIllness: '核对本次用药。' });
    const result = shallowRef(chronicRefillPlan(record));
    const suspended = ref(false);
    const closed = vi.fn();
    const round = 'SYN-SUSPENDED-REFILL';
    if (withTemplate) await prepareVoiceOutpatientRecognitionTemplate(context, [], () => true);
    host.model.mockResolvedValue(JSON.stringify({ 主诉文本: record.chiefComplaint, 现病史文本: record.historyOfPresentIllness }));
    await mountResultView(() => h(ConsultationResultPage, {
      initialPatientData: patient, intentResult: result.value, intentSource: 'llm', channel: 'chronic-refill',
      consultationRoundId: round, voiceOutpatientEmrContext: withTemplate ? context : null, suspended: suspended.value,
      onClose: closed,
    }));
    const root = container.querySelector<HTMLElement>('.voice-consultation-new')!;
    suspended.value = true;
    await nextTick();
    expect(root.style.display).toBe('none');
    result.value = { ...result.value, generation: { ...result.value.generation!, status: 'complete' } };
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    suspended.value = false;
    await nextTick();
    expect(root.style.display).not.toBe('none');
    // A template paragraph commits on blur. Collapse while the caret is still inside it.
    recordLine('主诉').click();
    await nextTick();
    const input = container.querySelector<HTMLElement>('.vcn-left-panel [contenteditable="plaintext-only"]')!;
    input.focus();
    input.innerText = '医生修改后的慢病主诉';
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    suspended.value = true;
    await nextTick();
    suspended.value = false;
    await nextTick();
    expect(recordText('主诉')).toBe('医生修改后的慢病主诉');
    const medication = container.querySelector<HTMLButtonElement>('button[aria-label="将合成片移出方案"]')!;
    medication.click();
    await nextTick();
    const scope = container.querySelector<HTMLButtonElement>('.writeback-scope-trigger')!;
    scope.click(); await nextTick();
    const diagnosis = Array.from(container.querySelectorAll<HTMLButtonElement>('.writeback-scope-check-row'))
      .find(row => row.textContent?.includes('诊断') && row.getAttribute('aria-checked') === 'true')!;
    diagnosis.click(); await nextTick();
    scope.click(); await nextTick();

    clickButton(container, '补充说明'); await nextTick();
    const supplement = () => document.querySelector<HTMLTextAreaElement>('.supplement-textarea');
    supplement()!.value = '尚未提交的补充文字';
    supplement()!.dispatchEvent(new Event('input', { bubbles: true }));
    suspended.value = true;
    await nextTick();
    expect(supplement()).toBeNull();
    suspended.value = false;
    await nextTick();
    expect(supplement()!.value).toBe('尚未提交的补充文字');
    document.querySelector<HTMLButtonElement>('.supplement-dialog [aria-label="关闭"]')!.click();
    await nextTick();
    expect(recordText('主诉')).toBe('医生修改后的慢病主诉');
    expect(medication.getAttribute('aria-pressed')).toBe('false');
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    const payload = host.received[0];
    expect(payload).toMatchObject({ writebackScope: { includeDiagnosis: false }, orderList: [] });
    expect(payload).not.toHaveProperty('diagList');
    if (withTemplate) expect(payload).toMatchObject({ requestId: context.template.requestId, fieldValues: { 主诉文本: '医生修改后的慢病主诉' } });
    suspended.value = true; await nextTick();
    await feedback('SYN-WRONG-REQUEST', context.visitId);
    await feedback(payload.requestId, context.visitId, 'pending');
    suspended.value = false; await nextTick();
    expect(submit().disabled).toBe(true);
    expect(closed).not.toHaveBeenCalled();
    submit().click();
    suspended.value = true; await nextTick();
    await feedback(payload.requestId, context.visitId);
    expect(closed).toHaveBeenCalledExactlyOnceWith(round);
    expect(host.received).toHaveLength(1);
    expect(host.model).toHaveBeenCalledTimes(withTemplate ? 1 : 0);
    expect(getVoiceConsultationEditorSnapshot(patient)).toBeNull();
  });

  it('keeps the completed chronic template while the doctor edits, selects diagnoses and changes the medication plan', async () => {
    const context = templateContext();
    const patient = syntheticVoicePatient(context.visitId, '男');
    await prepareVoiceOutpatientRecognitionTemplate(context, [], () => true);
    const record = buildOutpatientRecord({ chiefComplaint: '高血压复诊配药', historyOfPresentIllness: '既往确诊高血压。' });
    const result = chronicRefillPlan(record);
    result.generation = { ...result.generation!, status: 'complete' };
    host.model.mockResolvedValue(JSON.stringify({ 主诉文本: record.chiefComplaint, 现病史文本: record.historyOfPresentIllness }));
    await mountResultView(() => h(VoiceConsultationNew, {
      initialPatientData: patient, intentResult: result, intentSource: 'llm', channel: 'chronic-refill',
      consultationRoundId: 'SYN-CHRONIC-EDIT', voiceOutpatientEmrContext: context,
    }));
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    expect(host.model).toHaveBeenCalledTimes(1);
    const input = JSON.parse(host.model.mock.calls[0][0][1].content.split('\n')[1]);
    expect(input.recordContext.structuredFacts.diagnoses.map((item: { name: string }) => item.name)).toEqual(['高血压', '糖尿病']);
    expect(input.recordContext.structuredFacts.orders).toMatchObject([{ name: '合成片' }]);
    const originalHistoryLine = recordLine('现病史');

    await editField('主诉文本', '高血压复诊，已核实现用药');
    await settle();
    expect(host.model).toHaveBeenCalledTimes(1);
    const diagnosis = Array.from(container.querySelectorAll<HTMLElement>('.vcn-diagnosis-item'))
      .find(item => item.textContent?.includes('糖尿病'))!;
    expect(diagnosis.classList.contains('selected')).toBe(true);
    clickButton(diagnosis, '移除');
    await settle();
    expect(diagnosis.classList.contains('selected')).toBe(false);
    expect(host.model).toHaveBeenCalledTimes(1);
    const medication = container.querySelector<HTMLButtonElement>('button[aria-label="将合成片移出方案"]')!;
    expect(medication).not.toBeNull();
    medication.click();
    await settle();
    expect(medication.getAttribute('aria-pressed')).toBe('false');
    medication.click();
    await vi.waitFor(() => expect(medication.getAttribute('aria-pressed')).toBe('true'));
    expect(host.model).toHaveBeenCalledTimes(1);
    medication.click();
    await nextTick();
    expect(medication.getAttribute('aria-pressed')).toBe('false');
    expect(host.model).toHaveBeenCalledTimes(1);
    expect(recordLine('现病史')).toBe(originalHistoryLine);
    expect(recordText('主诉')).toBe('高血压复诊，已核实现用药');
    expect(submit().disabled).toBe(false);
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0]).toMatchObject({
      requestId: context.template.requestId, fieldValues: { 主诉文本: '高血压复诊，已核实现用药' },
      diagList: [{ naDiag: '高血压' }], orderList: [],
    });
    expect(host.model).toHaveBeenCalledTimes(1);
  });

  it.each(['streaming', 'error'] as const)('keeps interrupted chronic template sections empty and read-only when opened as %s', async (status) => {
    const context = fiveFieldTemplateContext(false);
    const patient = syntheticVoicePatient(context.visitId, '男');
    const record = buildOutpatientRecord({ chiefComplaint: '中断前已到达的慢病主诉', historyOfPresentIllness: '中断前已到达的复诊史。' });
    const result = shallowRef(chronicRefillIntent(record));
    result.value.generation = { ...result.value.generation!, status };
    await mountResultView(() => h(VoiceConsultationNew, {
      initialPatientData: patient, intentResult: result.value, intentSource: 'llm', channel: 'chronic-refill',
      consultationRoundId: 'SYN-INTERRUPTED', voiceOutpatientEmrContext: context,
    }));
    if (status === 'streaming') {
      await vi.waitFor(() => expect(recordText('主诉')).toBe('未记录'));
      result.value = { ...result.value, generation: { ...result.value.generation!, status: 'error' } };
    }
    await settle();
    await vi.waitFor(() => expect(recordText('主诉')).toBe('未记录'));
    recordLine('主诉').click();
    await nextTick();
    expect(container.querySelector('.vcn-left-panel [contenteditable="plaintext-only"]')).toBeNull();
    expect(submit().disabled).toBe(true);
    expect(host.model).not.toHaveBeenCalled();
  });

  it('keeps reviewed chapters and a single analysis while editing a chronic result with 29 selected source fields', async () => {
    const context = templateContext();
    const targetFieldIds = [
      '主诉文本', '持续时间', '时间单位', '呕吐标志', '腹泻标志', '诱因', '胃纳', '夜寐',
      '手术史标志', '输血史标志', '过敏史标志', '肝炎史标志', '结核史标志', '疟疾史标志', '高血压病史标志',
      '糖尿病史标志', '肝炎史补充', '疟疾史补充', '高血压病史补充', '输血史补充',
      '体温', '脉搏', '收缩压', '舒张压', '辅助检查结果文本', '西医诊断', '医嘱其他补充', '注意事项文本', '医师签名时间',
    ];
    const source = new DOMParser().parseFromString(internalMedicineHtml, 'text/html');
    source.querySelector('[data-id="疟疾史补充"]')!.setAttribute('hidden', '');
    Object.assign(context.template, {
      templateHtml: source.body.innerHTML, templateDefinition: internalMedicineDefinition, targetFieldIds,
    });
    const prepared = await prepareVoiceOutpatientRecognitionTemplate(context, [], () => true);
    const modelIds = prepared!.fields.map(field => field.id).sort();
    expect(targetFieldIds).toHaveLength(29);
    expect(modelIds).not.toContain('疟疾史补充');
    expect(modelIds.length).toBeLessThan(targetFieldIds.length);
    const patient = syntheticVoicePatient(context.visitId, '男');
    const record = buildOutpatientRecord({ chiefComplaint: '本轮高血压配药', historyOfPresentIllness: '合成复诊依据。' });
    const round = ref('SYN-29-FIRST');
    const result = shallowRef(chronicRefillIntent(record));
    result.value.diagnoses.push({ name: '糖尿病', code: 'E11', matchedItem: { id: 'SYN-29-DM', name: '糖尿病', code: 'E11' } });
    host.model.mockResolvedValue(JSON.stringify({ 主诉文本: record.chiefComplaint, 持续时间: '2', 时间单位: '天' }));
    await mountResultView(() => h(VoiceConsultationNew, {
      initialPatientData: patient, intentResult: result.value, intentSource: 'llm', channel: 'chronic-refill',
      consultationRoundId: round.value, voiceOutpatientEmrContext: context,
    }));
    expect(recordText('主诉')).toBe('未记录');
    expect(host.model).not.toHaveBeenCalled();
    result.value = { ...result.value, generation: { ...result.value.generation!, status: 'complete' } };
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    const modelInput = JSON.parse(host.model.mock.calls[0][0][1].content.split('\n')[1]);
    expect(modelInput.template.fields.map((field: { id: string }) => field.id).sort()).toEqual(modelIds);
    const unchangedChapter = recordLine('现病史');
    await editField('主诉', '医生已核对本轮慢病主诉');
    const diagnosis = Array.from(container.querySelectorAll<HTMLElement>('.vcn-diagnosis-item'))
      .find(item => item.textContent?.includes('糖尿病'))!;
    clickButton(diagnosis, '移除');
    await settle();
    expect(recordLine('现病史')).toBe(unchangedChapter);
    expect(recordText('主诉')).toBe('医生已核对本轮慢病主诉');
    expect(submit().disabled).toBe(false);
    expect(host.model).toHaveBeenCalledOnce();
    const nextRecord = buildOutpatientRecord({ chiefComplaint: '下一轮合成复诊', historyOfPresentIllness: '下一轮复诊史。' });
    round.value = 'SYN-29-SECOND';
    result.value = chronicRefillIntent(nextRecord);
    await settle();
    expect(recordText('主诉')).toBe('未记录');
    expect(container.textContent).not.toContain('医生已核对本轮慢病主诉');
    expect(submit().disabled).toBe(true);
    expect(host.model).toHaveBeenCalledOnce();
  });

  it('maps only the edited compound chapter of a completed chronic refill', async () => {
    const context = fiveFieldTemplateContext(false, '收缩压');
    const patient = syntheticVoicePatient(context.visitId, '男');
    const record = buildOutpatientRecord({ chiefComplaint: '高血压复诊配药', historyOfPresentIllness: '既往确诊高血压。' });
    const result = chronicRefillIntent(record);
    result.generation = { ...result.generation!, status: 'complete' };
    host.model.mockResolvedValueOnce(JSON.stringify({ 主诉文本: record.chiefComplaint, 收缩压: '120', 其他体格检查: '双肺呼吸音清。' }));
    await mountResultView(() => h(VoiceConsultationNew, {
      initialPatientData: patient, intentResult: result, intentSource: 'llm', channel: 'chronic-refill',
      consultationRoundId: 'SYN-CHRONIC-EXAM', voiceOutpatientEmrContext: context,
    }));
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    expect(host.model).toHaveBeenCalledTimes(1);

    let finishMapping!: (text: string) => void;
    host.model.mockReturnValue(new Promise<string>(resolve => { finishMapping = resolve; }));
    const exam = '收缩压128mmHg，双肺呼吸音粗。';
    await editField('体格检查', exam);
    await vi.waitFor(() => expect(host.model).toHaveBeenCalledTimes(2));
    const input = JSON.parse(host.model.mock.calls[1][0][1].content.split('\n')[1]);
    expect(input.recordContext).toMatchObject({ chapterId: 'exam', recordText: exam });
    expect(input.template.fields.map((field: { id: string }) => field.id).sort()).toEqual(['其他体格检查', '收缩压']);
    expect(recordText('体格检查')).toBe(exam);
    submit().click();
    await settle();
    expect(host.received).toHaveLength(0);
    finishMapping(JSON.stringify({ 收缩压: '128', 其他体格检查: '双肺呼吸音粗。' }));
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0].fieldValues).toMatchObject({ 主诉文本: record.chiefComplaint, 收缩压: '128', 其他体格检查: '双肺呼吸音粗。' });
    expect(host.model).toHaveBeenCalledTimes(2);
  });

  it('reopens the same completed field generation and submits it without another model call', async () => {
    const context = familyTemplateContext();
    await mountResult(context, ref(true), ref(false), [], undefined, '男', [], { legacyCache: true, seedVoiceCache: true });
    await vi.waitFor(() => expect(recordText('家族史')).toContain('遗传病史'));
    expect(host.model).toHaveBeenCalledOnce();
    app!.unmount();
    app = undefined;
    container.remove();

    await mountResult(context, ref(true), ref(false), [], undefined, '男', [], { legacyCache: true, reopenFromCache: true });
    await vi.waitFor(() => expect(recordText('家族史')).toContain('遗传病史'));
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0].fieldValues).toMatchObject({ 家族史说明: '遗传病史' });
    expect(host.model).toHaveBeenCalledOnce();
  });

  it('reopens cached labs against current service IDs and writes only the surviving order with fresh metadata', async () => {
    const context = templateContext();
    const removed = catalogLab('SYN-OLD', '合成旧检验');
    const retained = catalogLab('SYN-KEEP', '合成保留检验');
    const draft = { fieldValues: { 主诉文本: '合成病历内容' } };
    host.examLabCatalog.mockResolvedValue([removed, retained]);
    await mountResult(context, ref(true), ref(false), [], { treatments: [cachedLab(removed), cachedLab(retained)] }, '女', [], draft);
    await vi.waitFor(() => {
      expect(container.textContent).toContain(removed.name);
      expect(container.textContent).toContain(retained.name);
    });
    app!.unmount();
    app = undefined;
    container.remove();
    const cached = getVoiceConsultationEditorSnapshot(syntheticVoicePatient(context.visitId, '女'));
    expect(cached?.treatments).toHaveLength(2);

    const sameName = catalogLab('SYN-DIFFERENT', removed.name);
    const current = catalogLab(retained.id, retained.name, 'SYN-CURRENT-LIS');
    host.examLabCatalog.mockResolvedValue([sameName, current]);
    const beforeReopen = host.examLabCatalog.mock.calls.length;
    await mountResult(context, ref(true), ref(false), [], undefined, '女', [], { ...draft, reopenFromCache: true });
    await vi.waitFor(() => {
      expect(host.examLabCatalog.mock.calls.length).toBeGreaterThan(beforeReopen);
      expect(container.textContent).not.toContain(removed.name);
      expect(container.textContent).toContain(retained.name);
      expect(recordText('主诉')).toBe(draft.fieldValues.主诉文本);
      expect(submit().disabled).toBe(false);
    });
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0]).toMatchObject({
      fieldValues: draft.fieldValues, diagList: [expect.objectContaining({ naDiag: '急性上呼吸道感染' })],
      orderList: [expect.objectContaining({ idSrv: current.id, naSrv: current.name, jsonField: current.jsonField })],
    });
  });

  it.each(['removed', 'offline'] as const)('stops writeback when a selected lab becomes %s after the page opened', async failure => {
    const context = templateContext();
    const lab = catalogLab('SYN-LAB', '合成已选检验');
    const unselected = catalogLab('SYN-UNSELECTED', '合成未勾选的自动推荐检验');
    const treatments = [cachedLab(lab), { ...cachedLab(unselected), selected: false }];
    host.examLabCatalog.mockResolvedValue([lab, unselected]);
    await mountResult(context, ref(true), ref(false), [], { treatments }, '女', [], {
      fieldValues: { 主诉文本: '医生保留的主诉' },
    });
    await vi.waitFor(() => {
      expect(container.querySelector(`button[aria-label="将${lab.name}移出方案"]`)?.getAttribute('aria-pressed')).toBe('true');
      expect(container.querySelector(`button[aria-label="将${unselected.name}纳入方案"]`)?.getAttribute('aria-pressed')).toBe('false');
      expect(submit().disabled).toBe(false);
    });
    const beforeSubmit = host.examLabCatalog.mock.calls.length;
    if (failure === 'removed') host.examLabCatalog.mockResolvedValue([catalogLab('SYN-NEW-ID', lab.name)]);
    else host.examLabCatalog.mockRejectedValue(new Error('合成目录不可用'));
    host.toast.mockClear();
    submit().click();
    await vi.waitFor(() => {
      expect(host.examLabCatalog.mock.calls.length).toBeGreaterThan(beforeSubmit);
      expect(host.toast).toHaveBeenCalled();
      expect(submit().disabled).toBe(false);
    });
    expect(host.received).toHaveLength(0);
    expect(recordText('主诉')).toBe('医生保留的主诉');
    if (failure === 'removed') {
      expect(container.querySelector('.vcn-treatment-item')).toBeNull();
      expect(container.textContent).not.toContain(unselected.name);
      expect(host.toast).toHaveBeenCalledWith(expect.stringContaining('当前不可开立'), 'warning');
    } else {
      const labButton = container.querySelector(`button[aria-label="将${lab.name}移出方案"]`);
      expect(labButton?.getAttribute('aria-pressed')).toBe('true');
      expect(host.toast).toHaveBeenCalledWith(expect.stringContaining('目录暂不可用'), 'warning');
      host.examLabCatalog.mockResolvedValue([lab, unselected]);
      submit().click();
      await vi.waitFor(() => expect(host.received).toHaveLength(1));
      expect(host.received[0]).toMatchObject({ fieldValues: { 主诉文本: '医生保留的主诉' },
        orderList: [expect.objectContaining({ idSrv: lab.id })] });
    }
  });

  it('writes a record-only selection without querying the lab catalog again', async () => {
    const context = templateContext();
    const lab = catalogLab('SYN-LAB', '合成未回写检验');
    host.examLabCatalog.mockResolvedValue([lab]);
    let allowTemplate!: () => void;
    const templateGate = new Promise<void>(resolve => { allowTemplate = resolve; });
    const resolveSnapshot = vi.mocked(snapshots.resolveOutpatientEmrTemplateSnapshot);
    const resolveNormally = resolveSnapshot.getMockImplementation()!;
    resolveSnapshot.mockImplementationOnce(async input => {
      await templateGate;
      return resolveNormally(input);
    });
    await mountResult(context, ref(true), ref(false), [], { treatments: [cachedLab(lab)] }, '女', [], {
      fieldValues: { 主诉文本: '医生单独回写的主诉' },
    });
    await vi.waitFor(() => expect(container.textContent).toContain(lab.name));
    container.querySelector<HTMLButtonElement>('.writeback-scope-trigger')!.click();
    await nextTick();
    const labels = ['检查、检验与处置', '诊断'];
    const scopeOption = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('.writeback-scope-check-row')]
      .find(button => button.querySelector('strong')?.textContent === label)!;
    for (const label of labels) {
      const row = scopeOption(label);
      expect(row.getAttribute('aria-checked')).toBe('true');
      expect(row.disabled).toBe(false);
      row.click();
      await nextTick();
      expect(row.getAttribute('aria-checked')).toBe('false');
    }
    expect(submit().disabled).toBe(true);
    allowTemplate();
    await vi.waitFor(() => {
      expect(recordText('主诉')).toBe('医生单独回写的主诉');
      expect(scopeOption('门诊病历').disabled).toBe(false);
    });
    for (const label of labels) expect(scopeOption(label).getAttribute('aria-checked')).toBe('false');
    // The clinician customized the scope before the template arrived. Newly available chapters require a choice.
    expect(scopeOption('门诊病历').getAttribute('aria-checked')).toBe('false');
    scopeOption('门诊病历').click();
    await nextTick();
    expect(scopeOption('门诊病历').getAttribute('aria-checked')).toBe('true');
    expect(submit().disabled).toBe(false);
    host.examLabCatalog.mockClear().mockRejectedValue(new Error('合成目录不可用'));
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.examLabCatalog).not.toHaveBeenCalled();
    expect(host.received[0]).toMatchObject({ fieldValues: { 主诉文本: '医生单独回写的主诉' }, orderList: [],
      writebackScope: { includeDiagnosis: false, orderTypes: [] } });
  });

  it.each(['collapse', 'success'] as const)('restores the doctor-reviewed paragraphs and template controls after %s', async mode => {
    const context = fiveFieldTemplateContext(false);
    const fixed = '本科门诊密切随访。';
    context.template.templateHtml = context.template.templateHtml.replace(/<\/section>$/u, fixed + '</section>');
    const initial = {
      record: { precautions: '休息两天。' },
      fieldValues: { 主诉文本: '咳嗽三天', 现病史文本: '受凉后咳嗽。', 注意事项文本: mode === 'success' ? '' : '休息两天。' + fixed },
      chapters: [{ chapterId: 'notes', title: '注意事项及宣教', fieldIds: ['注意事项文本'] }],
    };
    const closed = await mountResult(context, ref(true), ref(false), [], undefined, '女', [], { ...initial, seedVoiceCache: true });
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    const advice = recordText('注意事项及宣教');
    expect(advice.endsWith('休息两天。' + fixed)).toBe(true);
    expect(advice.split(fixed)).toHaveLength(2);
    const reviewed = {
      主诉文本: '咳嗽四天', 现病史文本: '受凉后咳嗽，今日缓解。',
      注意事项文本: advice.slice(0, -fixed.length) + '按约复诊。',
    };
    await editField('主诉', reviewed.主诉文本);
    await editField('现病史', reviewed.现病史文本);
    await editField('注意事项及宣教', reviewed.注意事项文本 + fixed);

    if (mode === 'success') {
      submit().click();
      await vi.waitFor(() => expect(host.received).toHaveLength(1));
      expect(host.received[0].fieldValues).toMatchObject(reviewed);
      await feedback(context.template.requestId, context.visitId);
      expect(closed).toHaveBeenCalledOnce();
    }
    app!.unmount();
    app = undefined;
    container.remove();
    const snapshot = getVoiceConsultationEditorSnapshot(syntheticVoicePatient(context.visitId, '女'));
    expect(snapshot?.templateReview).toMatchObject({
      visitId: context.visitId,
      requestId: context.template.requestId,
      chapters: expect.arrayContaining([
        expect.objectContaining({ chapterId: 'article-chief', text: reviewed.主诉文本 }),
        expect.objectContaining({ chapterId: 'article-history', text: reviewed.现病史文本 }),
        expect.objectContaining({ chapterId: 'notes', text: reviewed.注意事项文本 + fixed }),
      ]),
    });

    await mountResult(context, ref(true), ref(false), [], undefined, '女', [], { ...initial, reopenFromCache: true });
    await vi.waitFor(() => {
      expect(recordText('主诉')).toBe(reviewed.主诉文本);
      expect(recordText('现病史')).toBe(reviewed.现病史文本);
      expect(recordText('注意事项及宣教')).toBe(reviewed.注意事项文本 + fixed);
      expect(submit().disabled).toBe(false);
    });
    submit().click();
    const expectedWrites = mode === 'success' ? 2 : 1;
    await vi.waitFor(() => expect(host.received).toHaveLength(expectedWrites));
    const result = host.received[expectedWrites - 1];
    expect(result.requestId).toBe(context.template.requestId);
    expect(result.fieldValues).toMatchObject(reviewed);
    expect(result.emrFieldValues).toMatchObject(reviewed);
  });

  it('reopens a legacy advice paragraph with one template ending and writes only the control body', async () => {
    const context = fiveFieldTemplateContext(false);
    const fixed = '本科门诊密切随访。';
    context.template.templateHtml = context.template.templateHtml.replace(/<\/section>$/u, fixed + '</section>');
    const body = '请携记录复诊。';
    await mountResult(context, ref(true), ref(false), [], { precautions: body + fixed }, '女', [], {
      fieldValues: { 主诉文本: '咳嗽', 注意事项文本: '' },
      chapters: [{ chapterId: 'notes', title: '注意事项及宣教', fieldIds: ['注意事项文本'] }],
    });
    await vi.waitFor(() => expect(recordText('注意事项及宣教')).toBe(body + fixed));
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0].fieldValues.注意事项文本).toBe(body);
    expect(host.received[0].emrFieldValues.注意事项文本).toBe(body);
  });

  it.each(['mapped', 'failed', 'empty', 'measurement-only'] as const)('waits for the selected examination revision before writing (%s)', async outcome => {
    const context = fiveFieldTemplateContext(false, '收缩压');
    const initial = { 主诉文本: '咳嗽', 收缩压: '120', ...(outcome === 'measurement-only' ? {} : { 其他体格检查: '双肺呼吸音清。' }) };
    if (outcome === 'measurement-only') {
      context.template.targetFieldIds = context.template.targetFieldIds.filter(id => id !== '其他体格检查');
    }
    await mountResult(context, ref(true), ref(false), [], undefined, '女', [], { fieldValues: initial });
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    let finish!: (value: string) => void;
    let fail!: (reason: Error) => void;
    host.model.mockImplementation(() => new Promise<string>((resolve, reject) => { finish = resolve; fail = reject; }));
    const revised = '收缩压128mmHg，双肺呼吸音粗。';
    await editField('体格检查', revised);
    submit().click();
    await vi.waitFor(() => expect(host.model).toHaveBeenCalledOnce());
    await settle();
    expect(host.received).toEqual([]);
    if (outcome === 'mapped') {
      finish(JSON.stringify({ 收缩压: '128', 其他体格检查: '双肺呼吸音粗。' }));
      await vi.waitFor(() => expect(host.received).toHaveLength(1));
      const result = host.received[0];
      for (const values of [result.fieldValues, result.emrFieldValues]) {
        expect(values).toMatchObject({ 收缩压: '128', 其他体格检查: '双肺呼吸音粗。' });
      }
      expect(result.outpatientRecord.physicalExam).toContain('双肺呼吸音粗');
      return;
    }
    if (outcome === 'failed') fail(new Error('合成映射失败'));
    else finish(JSON.stringify(outcome === 'measurement-only' ? { 收缩压: '128' } : { 收缩压: '', 其他体格检查: '' }));
    await vi.waitFor(() => {
      const message = [container.querySelector('[role="alert"]')?.textContent, ...host.toast.mock.calls.map(call => call[0])].join(' ');
      expect(message).toMatch(/核对|映射|修订|承载/);
      expect(recordText('体格检查')).toBe(revised);
    });
    expect(host.received).toHaveLength(0);
    const trigger = container.querySelector<HTMLButtonElement>('.writeback-scope-trigger')!;
    if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
    await nextTick();
    const row = [...container.querySelectorAll<HTMLButtonElement>('.writeback-scope-check-row.is-field')]
      .find(button => button.textContent?.includes('体格检查'))!;
    expect(row.getAttribute('aria-checked')).toBe('true');
    row.click();
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    const result = host.received[0];
    expect(result.fieldValues.主诉文本).toBe(initial.主诉文本);
    for (const values of [result.fieldValues, result.emrFieldValues]) {
      expect(values).not.toHaveProperty('收缩压');
      expect(values).not.toHaveProperty('其他体格检查');
    }
    expect(result.writebackScope.recordFields).not.toContain('physicalExam');
  });

  it('allows abandonment while generating without waiting for user-log upload', async () => {
    const onCancel = vi.fn();
    await mountResult(templateContext(), ref(true), ref(false), [], undefined, '男', [], { streaming: ref(true), onCancel });
    const cancel = container.querySelector<HTMLButtonElement>('.footer-cancel-btn')!;
    expect(cancel.disabled).toBe(false);
    vi.mocked(submitConsultationUserLog).mockImplementationOnce(() => new Promise(() => {}));
    cancel.click(); await nextTick();
    container.querySelector<HTMLButtonElement>('.confirm-btn.danger')!.click(); await nextTick();
    expect(onCancel).toHaveBeenCalledOnce(); expect(host.received).toEqual([]);
  });

  it('preserves doctor edits on generation error, blocks writeback and offers an explicit retry', async () => {
    const failed = ref(false); const retry = vi.fn();
    await mountResult(templateContext(), ref(true), ref(false), [], undefined, '男', [], { failed, onRetryGeneration: retry });
    await vi.waitFor(() => expect(field('主诉文本')?.textContent).toContain('咳嗽3天'));
    await editField('主诉文本', '医生保留的修订');
    const diagnosisCalls = host.diagnosis.mock.calls.length;
    failed.value = true; await settle();
    expect(recordText('主诉')).toBe('医生保留的修订');
    expect(submit().disabled).toBe(true);
    expect(host.diagnosis.mock.calls.length).toBe(diagnosisCalls);
    const alert = container.querySelector<HTMLElement>('[role="alert"]')!;
    expect(alert.textContent).toContain('合成超时');
    alert.querySelector<HTMLButtonElement>('button')!.click(); await nextTick();
    expect(retry).toHaveBeenCalledOnce(); expect(host.received).toEqual([]);
  });
  it('refreshes the saved split-field rule for a doctor supplement and submits the reviewed raw controls', async () => {
    const { templateHtml, templateDefinition, templateId, templateName } = policyWire.request;
    const context = { visitId: 'SYN-VOICE-TPL-VISIT', template: { templateId, templateName, templateHtml, templateDefinition,
      requestId: 'SYN-SUPPLEMENT', targetFieldIds: ['symptom', 'duration', 'manualRemark'] } };
    const api = await vi.importActual<typeof snapshots>('@features/outpatient-emr/api/outpatientEmrTemplateSnapshotService');
    const http = vi.spyOn(regionalClient, 'regionalPost').mockResolvedValue(policyWire.configured);
    const resolve = vi.mocked(snapshots.resolveOutpatientEmrTemplateSnapshot);
    const previous = resolve.getMockImplementation()!;
    resolve.mockImplementation(api.resolveOutpatientEmrTemplateSnapshot);
    onTestFinished(() => { http.mockRestore(); resolve.mockImplementation(previous); });
    host.diagnosis.mockResolvedValue(JSON.stringify([{ id: 'SYN-DX', code: 'J06.900', name: '急性上呼吸道感染', rate: '95%' }]));
    host.regenerate.mockResolvedValue(JSON.stringify({ templateFieldValues: { duration: '4', manualRemark: '越权的模型值' } }));
    await mountResult(context, ref(true), ref(false), [], undefined, '男', [], {
      snapshotId: policyWire.configured.id, policyRevision: 2, fieldValues: { symptom: '咳嗽', duration: '3' }, diagnoses: [],
    });
    await vi.waitFor(() => expect(recordText('主诉')).toBe('咳嗽3天'));
    const beforeSupplement = http.mock.calls.length;
    container.querySelector<HTMLButtonElement>('[aria-label="补充说明并重新生成病历"]')!.click();
    await settle();
    const supplement = document.querySelector<HTMLTextAreaElement>('.supplement-textarea')!;
    supplement.value = '患者核对咳嗽已经4天';
    supplement.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();
    document.querySelector<HTMLButtonElement>('.supplement-dialog .primary-button')!.click();
    await vi.waitFor(() => expect(host.regenerate).toHaveBeenCalledOnce());
    const [system, data] = host.regenerate.mock.calls[0][0];
    const request = JSON.parse(data.content.split('输入数据如下：\n\n')[1]);
    expect(http.mock.calls.slice(beforeSupplement).map(([path]) => path)).toContain('/v1/client/outpatient-emr/templates/snapshots/resolve');
    expect(system.content.split('持续时间由相邻栏填写。')).toHaveLength(2);
    expect(JSON.stringify(request.templateReferenceChapters)).toContain('HIS已登记');
    expect(request.templateChapters.flatMap((chapter: { editableFieldIds: string[] }) => chapter.editableFieldIds)).toEqual(['symptom', 'duration']);
    await vi.waitFor(() => expect(recordText('主诉')).toBe('咳嗽4天'));
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0].fieldValues).toMatchObject({ symptom: '咳嗽', duration: '4' });
    expect(JSON.stringify(host.received[0])).not.toContain('越权的模型值');
    expect(host.received[0].outpatientRecord.chiefComplaint).toBe('症状名称：咳嗽；持续时间：4');
  });

  it('opens the clinical document when transcription is confirmed and decodes its HIS field metadata once', async () => {
    const capturing = ref(true);
    const factsReady = ref(false);
    const context = templateContext();
    const source = {
      schemaVersion: 'outpatient-emr-template-decoded.v1',
      templateHtml: '<script>unsafe()</script>' + context.template.templateHtml,
      templateDefinition: context.template.templateDefinition,
    };
    context.template.templateHtml = 'data:text/html;charset=utf-8;base64,PHNlY3Rpb24+';
    context.template.templateDefinition = 'data:application/json;charset=utf-8;base64,W10=';
    let finishDecode!: (value: typeof source) => void;
    const decoding = new Promise<typeof source>(resolve => { finishDecode = resolve; });
    const post = vi.spyOn(regionalClient, 'regionalPost').mockReturnValueOnce(decoding);
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    const spies = [
      post,
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null),
      vi.spyOn(audioRecorder, 'start').mockResolvedValue(undefined),
      vi.spyOn(audioRecorder, 'stop').mockResolvedValue(new Blob(['synthetic recording'], { type: 'audio/wav' })),
      vi.spyOn(RealtimeSpeechService.prototype, 'start').mockResolvedValue(undefined),
      vi.spyOn(RealtimeSpeechService.prototype, 'finish').mockResolvedValue('合成转写'),
    ];
    onTestFinished(() => { spies.forEach(spy => spy.mockRestore()); });

    await mountResult(context, factsReady, capturing, [], undefined, '男', [], { decoded: source });
    expect(container.querySelector('[aria-label="门诊病历模板预览"]')).toBeNull();
    expect(post).not.toHaveBeenCalled();
    container.querySelector<HTMLButtonElement>('button[title="结束接诊"]')!.click();
    const confirm = await vi.waitFor(() => {
      const button = container.querySelector<HTMLButtonElement>('.stopped-actions .confirm');
      expect(button?.disabled).toBe(false);
      return button!;
    });
    expect(container.textContent).toContain('合成转写');
    expect(container.querySelector('[aria-label="门诊病历模板预览"]')).toBeNull();
    expect(post).not.toHaveBeenCalled();
    confirm.click();

    await vi.waitFor(() => expect(post).toHaveBeenCalled());
    expect(recordLabels()).toEqual([]);
    expect(container.textContent).not.toContain('HIS 自定义门诊抬头');
    expect(post).toHaveBeenCalledWith('/v1/client/outpatient-emr/templates/decode', {
      schemaVersion: 'outpatient-emr-template-decode.v1',
      templateHtml: context.template.templateHtml,
      templateDefinition: context.template.templateDefinition,
    });
    finishDecode(source);
    await settle();
    expect(recordLabels().every(title => ['主诉：', '现病史：'].includes(title))).toBe(true);
    expect(container.querySelector('.vcn-left-panel script, .template-document')).toBeNull();
    expect(container.textContent).not.toContain('HIS 自定义门诊抬头');
    expect(host.model).not.toHaveBeenCalled();
    expect(submit().disabled).toBe(true);
    factsReady.value = true;
    await vi.waitFor(() => expect(field('主诉文本')?.querySelector('.clinical-record-line')).toBeTruthy());
    expect(post.mock.calls.filter(([path]) => path.endsWith('templates/decode'))).toHaveLength(1);
    expect(host.received).toEqual([]);
  });

  it('finalizes the same rendered paragraphs and annotations without starting another model or applying template prose', async () => {
    const streaming = ref(true);
    const context = familyTemplateContext();
    const suggestion = {
      id: 'synthetic-suggestion', field: 'historyOfPresentIllness', question: '核对伴随症状',
      negativeRecordText: '无发热', rationale: '合成依据', priority: 'critical', status: 'pending',
    } as const;
    await mountResult(context, ref(true), ref(false), [], undefined, '女', [suggestion], {
      streaming, fieldValues: { 主诉文本: '咳嗽3天', 现病史文本: '受凉后咳嗽3天，无发热。', 家族史分类: '有', 家族史说明: '合成说明' },
      chapters: [
        { chapterId: 'article-chief', title: '主诉', fieldIds: ['主诉文本'] },
        { chapterId: 'article-history', title: '现病史', fieldIds: ['现病史文本'] },
        { chapterId: 'family', title: '家族史', fieldIds: ['家族史分类', '家族史说明'] },
      ],
    });
    const lines = () => Array.from(container.querySelectorAll('.record-fields .clinical-record-line'));
    const before = lines();
    const texts = before.map(line => line.textContent);
    const annotation = recordLine('现病史').querySelector('[data-clinical-fact-id="synthetic-suggestion"]');
    expect(recordLabels()).toEqual(['主诉：', '现病史：', '家族史：']);
    expect(annotation).not.toBeNull();
    expect(submit().disabled).toBe(true);
    streaming.value = false;
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    for (const [index, line] of lines().entries()) expect(line).toBe(before[index]);
    expect(lines().map(line => line.textContent)).toEqual(texts);
    expect(recordLine('现病史').querySelector('[data-clinical-fact-id="synthetic-suggestion"]')).toBe(annotation);
    expect(host.model).not.toHaveBeenCalled();
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0].outpatientRecord.historyOfPresentIllness).toBe('受凉后咳嗽3天，无发热。');
    expect(host.received[0].fieldValues.现病史文本).toBe('受凉后咳嗽3天，无发热。');
    expect(host.received[0].dictionarySelections.家族史分类.value).toBe('1');
  });

  it('requires an explicit retry after initial template preparation fails', async () => {
    await mountResult(templateContext(), ref(true), ref(false), [], undefined, '男', [], {
      templateError: '本次门诊模板准备失败，已保留语音病历。',
    });
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain('模板准备失败'));
    expect(recordLabels()).toEqual([]);
    expect(submit().disabled).toBe(true);
    expect(host.model).not.toHaveBeenCalled();
    clickButton(container, '重试模板回写字段');
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    expect(host.model).toHaveBeenCalledTimes(1);
    expect(recordLabels()).toEqual(['主诉：', '现病史：']);
    expect(recordLine('现病史').textContent).toContain('咳嗽3天');
  });

  it.each([false, true])('renders saved visibility rules without treating hidden fields as a preparation failure (all hidden=%s)', async allHidden => {
    const { templateHtml, templateDefinition, templateId, templateName } = policyWire.request;
    const context = { visitId: 'SYN-VOICE-TPL-VISIT', template: { templateId, templateName, templateHtml, templateDefinition,
      requestId: 'SYN-VOICE-VISIBILITY', targetFieldIds: ['symptom', 'duration', 'manualRemark'] } };
    const api = await vi.importActual<typeof snapshots>('@features/outpatient-emr/api/outpatientEmrTemplateSnapshotService');
    const response = { ...policyWire.configured, fieldPolicy: { ...policyWire.configured.fieldPolicy,
      fieldVisibility: allHidden ? { symptom: false, duration: false, manualRemark: false } : { symptom: false } } };
    const http = vi.spyOn(regionalClient, 'regionalPost').mockImplementation(async (_path, request) => {
      if (!(request as { supportsFieldVisibility?: boolean }).supportsFieldVisibility) {
        throw new Error('此版本配置了字段展示，请升级客户端后重试');
      }
      return response as any;
    });
    const resolve = vi.mocked(snapshots.resolveOutpatientEmrTemplateSnapshot);
    const previous = resolve.getMockImplementation()!;
    resolve.mockImplementation(api.resolveOutpatientEmrTemplateSnapshot);
    onTestFinished(() => { http.mockRestore(); resolve.mockImplementation(previous); });
    const prepared = await prepareVoiceOutpatientRecognitionTemplate(context, [], () => true);
    expect(prepared?.identity.snapshotId).toBe(response.id);
    expect(prepared?.fields.map(field => field.id)).toEqual(expect.arrayContaining(['symptom', 'duration']));
    await mountResult(context, ref(true), ref(false), [], undefined, '男', [], {
      snapshotId: response.id, policyRevision: response.fieldPolicy.revision, fieldValues: { symptom: '咳嗽', duration: '3' },
    });
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    expect(http).toHaveBeenCalledWith('/v1/client/outpatient-emr/templates/snapshots/resolve',
      expect.objectContaining({ supportsFieldVisibility: true }));
    expect(container.querySelector('.template-status [role="alert"]')).toBeNull();
    expect(container.querySelector('.vcn-left-panel [data-outpatient-emr-field-id="symptom"]')).toBeNull();
    const body = container.querySelector('.record-fields')!;
    expect(body.textContent).not.toContain('咳嗽');
    if (allHidden) expect(body.textContent?.trim()).toBe('');
    else expect(body.querySelector('[data-outpatient-emr-field-id="duration"]')?.textContent).toContain('3');
    expect(host.model).not.toHaveBeenCalled();
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0].fieldValues).toMatchObject({ symptom: '咳嗽', duration: '3' });
  });

  it.each([[false, false], [false, true], [true, false], [true, true]] as const)('binds examination candidates and education to template leaves (hidden vitals=%s, cache=%s)', async (hiddenVitals, cache) => {
    const context = fiveFieldTemplateContext(hiddenVitals);
    const suggestions = [{ id: 'SYN-EXAM', field: 'physicalExam', question: '核查腹部体征',
      negativeRecordText: '腹软，无反跳痛。', rationale: '合成待核查项', priority: 'critical', status: 'pending', chapterId: 'exam' }] as const;
    await mountResult(context, ref(true), ref(false), [], undefined, '女', [...suggestions], {
      fieldValues: { 主诉文本: '上腹痛半天', 现病史文本: '持续性上腹痛半天，未呕吐。', 请输入既往史: '', 其他体格检查: '', 注意事项文本: '' },
      record: { chiefComplaint: '上腹痛半天', historyOfPresentIllness: '持续性上腹痛半天，未呕吐。',
        pastMedicalHistory: '', physicalExam: '', precautions: '按医嘱复诊，携带检查报告。' },
      cachedChapterTexts: cache ? { exam: '其他体格检查：旧的自动章节预览。' } : undefined,
    });
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    const exam = recordLine('体格检查');
    expect(recordText('体格检查')).toBe('腹软，无反跳痛。');
    expect(exam.textContent).not.toContain('其他体格检查：');
    expect(exam.querySelector('[data-clinical-fact-id="SYN-EXAM"]')).not.toBeNull();
    expect(recordText('注意事项及宣教')).toContain('携带检查报告');
    expect(recordText('既往史')).toContain('未记录');
    if (hiddenVitals) expect(container.querySelector('[data-outpatient-emr-field-id="体温"]')).toBeNull();
    expect(host.model).not.toHaveBeenCalled();
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    const result = host.received[0];
    for (const values of [result.fieldValues, result.emrFieldValues]) {
      expect(values.其他体格检查).toBe('腹软，无反跳痛。');
      expect(values.注意事项文本).toContain('携带检查报告');
      expect(values).not.toHaveProperty('请输入既往史');
    }
    expect(Object.keys(result.fieldValues).every(id => context.template.targetFieldIds.includes(id))).toBe(true);
  });

  it('normalizes fragmented source captions and chapter punctuation in the result without changing submitted field keys', async () => {
    const context = templateContext();
    context.template.templateHtml = context.template.templateHtml.replace(
      'data-name="主诉"><h3>HIS 主诉栏</h3>',
      'data-name="主诉 ："><span>主</span><span>诉 </span><span> ： </span>',
    );
    const fieldValues = { 主诉文本: '咳嗽三天。', 现病史文本: '受凉后出现咳嗽。' };
    await mountResult(context, ref(true), ref(false), [], undefined, '女', [], { fieldValues });
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    expect(recordLabels()).toEqual(['主诉：', '现病史：']);
    expect(recordText('主诉')).toBe(fieldValues.主诉文本);
    expect(recordText('现病史')).toBe(fieldValues.现病史文本);
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0].fieldValues).toEqual(fieldValues);
    expect(host.received[0].emrFieldValues).toMatchObject(fieldValues);
    expect(host.model).not.toHaveBeenCalled();
  });

  it('renders required history items as plain template prose and writes doctor edits under the original field ID', async () => {
    const context = fiveFieldTemplateContext(false);
    const body = '类似发病史未详；乙肝、结核、肺炎史未详；哮喘、过敏性鼻炎史未详；手术、外伤、输血史未详；药物过敏史未详。';
    await mountResult(context, ref(true), ref(false), [], undefined, '女', [{
      id: 'SYN-HPI-EXTRA', field: 'historyOfPresentIllness', question: '核对是否咯血',
      negativeRecordText: '无咯血。', rationale: '合成额外候选', priority: 'general', status: 'pending',
    }], { fieldValues: { 主诉文本: '咳嗽3天', 现病史文本: '患者咳嗽3天。', 请输入既往史: body },
      record: { pastMedicalHistory: '' } });
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    expect(recordText('既往史')).toBe(body);
    expect(recordLine('既往史').textContent).not.toContain('请输入既往史：');
    expect(recordLine('既往史').querySelector('.clinical-record-annotation')).toBeNull();
    expect(recordLine('现病史').querySelector('[data-clinical-fact-id="SYN-HPI-EXTRA"]')).not.toBeNull();
    const edited = body.replace('药物过敏史未详', '医生核对：青霉素过敏');
    await editField('既往史', edited);
    expect(host.model).not.toHaveBeenCalled();
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0].fieldValues.请输入既往史).toBe(edited);
    expect(host.received[0].emrFieldValues.请输入既往史).toBe(edited);
    expect(host.received[0].pastMedicalHistory).toBe(edited);
    // The separate validation projection still follows the original section-compose metadata.
    expect(host.received[0].outpatientRecord.pastMedicalHistory).toBe(`请输入既往史：${edited}`);
  });

  it.each(['清空', '移除', '修改'] as const)('keeps a %s decision on the visible examination leaf without a second model call', async action => {
    const context = fiveFieldTemplateContext(true);
    await mountResult(context, ref(true), ref(false), [], undefined, '女', [{
      id: 'SYN-EXAM', field: 'physicalExam', question: '核查腹部体征', negativeRecordText: '腹软，无反跳痛。',
      rationale: '合成待核查项', priority: 'critical', status: 'pending',
    }], { fieldValues: { 主诉文本: '上腹痛半天', 其他体格检查: '', 注意事项文本: '' } });
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    const expected = action === '修改' ? '医生记录的腹部体征。' : '';
    if (action === '移除') {
      recordLine('体格检查').querySelector<HTMLButtonElement>('[data-clinical-fact-id="SYN-EXAM"]')!.click();
      await nextTick();
      clickButton(recordLine('体格检查'), '移除');
    } else {
      await editField('体格检查', expected);
    }
    await vi.waitFor(() => expect(recordText('体格检查')).toBe(expected || '未记录（点击补充）'));
    expect(host.model).not.toHaveBeenCalled();
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0].fieldValues.其他体格检查).toBe(expected);
    expect(host.received[0].emrFieldValues.其他体格检查).toBe(expected);
  });

  it('renders the mapped draft in the original sections, preserves doctor edits and sends one combined result', async () => {
    const closed = await mountResult(templateContext());
    await vi.waitFor(() => expect(field('主诉文本')?.textContent).toContain('咳嗽3天'));
    expect(host.model).not.toHaveBeenCalled();
    expect(host.received).toEqual([]);
    expect(container.querySelector('.template-document')).toBeNull();
    expect(container.textContent).not.toMatch(/HIS 自定义门诊抬头|HIS 主诉栏|HIS 病史栏/);
    expect(recordLabels()).toEqual(['主诉：', '现病史：']);
    expect(field('现病史文本').querySelector('.clinical-record-annotation.is-positive')?.textContent).toContain('咳嗽');

    await editField('主诉文本', '医生确认：咳嗽、咽痛3天');
    expect(recordText('主诉')).toBe('医生确认：咳嗽、咽痛3天');
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));

    const payload = host.received[0];
    expect(payload).toMatchObject({
      consultationId: 'SYN-VOICE-TPL-VISIT', requestId: 'SYN-VOICE-TPL-REQUEST',
      resultType: 'record-confirmed', emrType: 'outpatient-emr', referenceStatus: 'pending',
      fieldValues: { 主诉文本: '医生确认：咳嗽、咽痛3天', 现病史文本: '受凉后咳嗽3天，无发热。' },
      emrFieldValues: { 主诉文本: '医生确认：咳嗽、咽痛3天', 现病史文本: '受凉后咳嗽3天，无发热。' },
      outpatientRecord: { chiefComplaint: '医生确认：咳嗽、咽痛3天', historyOfPresentIllness: '受凉后咳嗽3天，无发热。' },
      diagList: [expect.objectContaining({ naDiag: '急性上呼吸道感染' })], orderList: [],
    });
    expect(payload.templateMetadata.templateId).toBe('SYN-VOICE-TPL');
    await vi.waitFor(() => expect(submit().disabled).toBe(true));
    submit().click();
    expect(host.received).toHaveLength(1);
    await feedback('OLD-REQUEST');
    await feedback(payload.requestId, 'OTHER-VISIT');
    expect(closed).not.toHaveBeenCalled();
    await feedback(payload.requestId);
    await feedback(payload.requestId);
    expect(closed).toHaveBeenCalledExactlyOnceWith('SYN-VOICE-TPL-ROUND');
  });

  it('renders the current source chapters for a female patient when a restored result lacks a chapter document', async () => {
    await mountResult(templateContext(), ref(true), ref(false), [], undefined, '女');
    await vi.waitFor(() => expect(field('主诉文本')?.textContent).toContain('咳嗽3天'));
    expect(recordLabels()).toEqual(['主诉：', '现病史：']);
    expect(container.textContent).not.toContain('HIS 自定义门诊抬头');
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0].fieldValues).not.toHaveProperty('月经史');
    expect(host.received[0].writebackScope.recordFields).not.toContain('menstrualHistory');
    expect(host.received[0].outpatientRecord).not.toHaveProperty('menstrualHistory');
  });

  it('retains source order and independent chapters through streaming, editing and the one confirmed result', async () => {
    const context = templateContext();
    const fieldValues = {
      辅助检查结果文本: '检验单尚待补充。', 注意事项文本: '留存报告。', 体温: '37.4', 主诉文本: '合成主诉。',
      时间单位: '天', 持续时间: '2', 肝炎史标志: '0', 医嘱其他补充: '合成医嘱。', 西医诊断: '待查',
    };
    Object.assign(context.template, {
      templateHtml: internalMedicineHtml, templateDefinition: internalMedicineDefinition,
      targetFieldIds: Object.keys(fieldValues),
    });
    const chapters = [
      { chapterId: '主诉', title: '主诉', fieldIds: ['主诉文本'] },
      { chapterId: '现病史', title: '现病史', fieldIds: ['持续时间', '时间单位'] },
      { chapterId: '既往史', title: '既往史', fieldIds: ['肝炎史标志'] },
      { chapterId: '体格检查', title: '体格检查', fieldIds: ['体温'] },
      { chapterId: '辅助检查', title: '辅助检查', fieldIds: ['辅助检查结果文本'] },
      { chapterId: '门急诊诊断', title: '西医诊断', fieldIds: ['西医诊断'] },
      { chapterId: '处理', title: '医嘱', fieldIds: ['医嘱其他补充'] },
      { chapterId: '注意事项', title: '注意事项及宣教', fieldIds: ['注意事项文本'] },
    ];
    const streaming = ref(true);
    const suggestion = {
      id: 'synth-history', field: 'historyOfPresentIllness', question: '核对伴随症状',
      negativeRecordText: '无发热', rationale: '合成依据', priority: 'critical', status: 'pending',
    } as const;
    await mountResult(context, ref(true), ref(false), [], undefined, '女', [suggestion], { streaming, fieldValues, chapters });
    const lines = () => Array.from(container.querySelectorAll('.record-fields .clinical-record-line'));
    const titles = chapters.map(chapter => chapter.title + '：');
    await vi.waitFor(() => expect(recordLabels()).toEqual(titles));
    const before = lines();
    const contents = before.map(line => line.textContent);
    const mark = recordLine('现病史').querySelector('[data-clinical-fact-id="synth-history"]');
    expect(mark).not.toBeNull();
    expect(contents[4]).toContain('检验单尚待补充。');
    expect(submit().disabled).toBe(true);
    streaming.value = false;
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    expect(lines().map(line => line.textContent)).toEqual(contents);
    lines().forEach((line, i) => expect(line).toBe(before[i]));
    expect(recordLine('现病史').querySelector('[data-clinical-fact-id="synth-history"]')).toBe(mark);
    await editField('辅助检查', '医生核对检验报告。');
    expect(recordLine('辅助检查').textContent).toContain('医生核对检验报告。');
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    const result = host.received[0];
    expect(result.fieldValues).toMatchObject({ 辅助检查结果文本: '医生核对检验报告。', 西医诊断: '待查', 医嘱其他补充: '合成医嘱。' });
    expect(result.emrFieldValues.辅助检查结果文本).toBe('医生核对检验报告。');
    expect(result.outpatientRecord).not.toHaveProperty('menstrualHistory');
    expect(Object.values(result.outpatientRecord)).not.toContain('医生核对检验报告。');
    expect(host.model).not.toHaveBeenCalled();
  });

  it('uses first-pass history and vitals and keeps read-only and out-of-scope source IDs out of HIS bindings', async () => {
    const context = templateContext();
    const source = document.createElement('template');
    source.innerHTML = internalMedicineHtml;
    source.content.querySelector<HTMLElement>('[data-id="舒张压"]')!.dataset.readonly = 'true';
    const definition = JSON.parse(internalMedicineDefinition) as Array<{ eles: Array<{ ID: string; READONLY: boolean }> }>;
    definition.flatMap(chapter => chapter.eles).find(item => item.ID === '舒张压')!.READONLY = true;
    const fieldValues = { 肝炎史标志: '1', 体温: '37.8', 收缩压: '128' };
    // Diastolic pressure is read-only. Pulse is writable. Both are visible in the source,
    // but the HIS did not request either ID even though the reviewed prose contains both values.
    Object.assign(context.template, {
      templateHtml: source.innerHTML, templateDefinition: JSON.stringify(definition),
      targetFieldIds: Object.keys(fieldValues),
    });
    const cachedHistory = '合成病例报告有肝炎史。';
    const cachedExam = '体温37.8℃，脉搏88次/分，血压128/74mmHg。';
    await mountResult(context, ref(true), ref(false), [], undefined, '女', [], {
      record: { pastMedicalHistory: '否认肝炎史。', physicalExam: '体温36.1℃，脉搏68次/分，血压104/62mmHg。' },
      fieldValues,
      cachedChapterTexts: { 既往史: cachedHistory, 体格检查: cachedExam },
      chapters: [
        { chapterId: '既往史', title: '既往史', fieldIds: ['肝炎史标志'] },
        { chapterId: '体格检查', title: '体格检查', fieldIds: ['体温', '收缩压'] },
      ],
    });
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    const history = recordText('既往史');
    const exam = recordText('体格检查');
    expect(history).toBe('有乙肝');
    expect(exam).toContain('37.8');
    expect(exam).toContain('128');
    expect(exam).not.toContain('88');
    expect(exam).not.toContain('74');
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    const payload = host.received[0];
    expect(payload.pastMedicalHistory).toBe(history);
    expect(payload.outpatientRecord).toMatchObject({ pastMedicalHistory: '肝炎史：有', physicalExam: '体温：37.8；收缩压：128' });
    expect(payload.fieldValues).toEqual({ 肝炎史标志: '有', 体温: '37.8', 收缩压: '128' });
    expect(payload.dictionarySelections.肝炎史标志).toEqual({ value: '1', text: '有' });
    expect(payload.emrFieldValues).toMatchObject(fieldValues);
    expect(payload.emrFieldValues).not.toHaveProperty('舒张压');
    expect(payload.emrFieldValues).not.toHaveProperty('脉搏');
    expect(payload.emrFieldValues).not.toHaveProperty('结核史标志');
    expect(payload.templateMetadata.fields.map((item: { id: string }) => item.id).sort()).toEqual(Object.keys(fieldValues).sort());
    expect(host.model).not.toHaveBeenCalled();
  });

  it('restores source field values when cached chapter prose consists of a field name or a template sentence', async () => {
    const context = familyTemplateContext();
    await mountResult(context, ref(true), ref(false), [], undefined, '男', [], {
      fieldValues: { 主诉文本: '咽痛两天', 现病史文本: '{现病史文本}', 家族史分类: '1', 家族史说明: '高血压史' },
      cachedChapterTexts: { 'article-chief': '主诉文本', 'article-history': '待核实的旧现病史。', family: '自由书写的既往家族情况。' },
      chapters: [{ chapterId: 'article-chief', title: '主诉', fieldIds: ['主诉文本'] }],
    });
    await vi.waitFor(() => expect(recordText('主诉')).toBe('咽痛两天'));
    expect(recordText('现病史')).toBe('未记录');
    expect(recordText('家族史')).toBe('有家族高血压史。');
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0].fieldValues).toEqual({ 主诉文本: '咽痛两天', 家族史分类: '有', 家族史说明: '高血压史' });
    expect(host.received[0].outpatientRecord).not.toHaveProperty('historyOfPresentIllness');
  });

  it('keeps a doctor-entered placeholder out of the document and the confirmed HIS field set', async () => {
    await mountResult(templateContext(), ref(true), ref(false), [], undefined, '女', [], {
      fieldValues: { 主诉文本: '首次记录', 现病史文本: '合成现病史' },
    });
    await vi.waitFor(() => expect(recordText('主诉')).toBe('首次记录'));
    await editField('主诉', '请输入主诉文本');
    expect(recordText('主诉')).toBe('未记录');
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0].fieldValues).toEqual({ 现病史文本: '合成现病史' });
    expect(host.received[0].outpatientRecord).not.toHaveProperty('chiefComplaint');
  });

  it.each(['诊断', '补录病历字段'] as const)('only submits the reviewed selection (%s) when source prose has empty structured fields', async selection => {
    const context = templateContext();
    Object.assign(context.template, {
      templateHtml: internalMedicineHtml, templateDefinition: internalMedicineDefinition,
      targetFieldIds: ['持续时间', '时间单位', '体重'],
    });
    const historyText = '发病后间歇头晕，具体时长待核对。';
    const examText = '查体配合，体重尚待测量。';
    await mountResult(context, ref(true), ref(false), [], undefined, '女', [], {
      fieldValues: {},
      diagnoses: selection === '诊断' ? undefined : [],
      cachedChapterTexts: { 现病史: historyText, 体格检查: examText },
      chapters: [
        { chapterId: '现病史', title: '现病史', fieldIds: ['持续时间', '时间单位'] },
        { chapterId: '体格检查', title: '体格检查', fieldIds: ['体重'] },
      ],
    });
    const group = await openSectionEditor('现病史');
    const scopeRow = (label: string) => Array.from(container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]'))
      .find(row => row.querySelector('.writeback-scope-row-copy > :first-child')?.textContent === label)!;
    const history = scopeRow('现病史');
    const exam = scopeRow('体格检查');
    const diagnosis = scopeRow('诊断');
    await vi.waitFor(() => {
      expect(recordText('现病史')).toBe('未记录');
      expect(recordText('体格检查')).toBe('未记录');
      expect(history.disabled).toBe(true);
      expect(exam.disabled).toBe(true);
      expect(history.getAttribute('aria-checked')).toBe('false');
      expect(diagnosis.disabled).toBe(selection !== '诊断');
    });
    if (diagnosis.getAttribute('aria-checked') === 'true') diagnosis.click();
    await vi.waitFor(() => expect(submit().disabled).toBe(true));
    submit().click();
    expect(host.received).toHaveLength(0);

    if (selection === '诊断') {
      diagnosis.click();
    } else {
      changeSectionText(group, '持续时间', '2');
      await vi.waitFor(() => {
        expect(history.disabled).toBe(false);
        expect(exam.disabled).toBe(true);
        expect(container.textContent).not.toMatch(/可回写 \d+\/\d+ 项模板字段/);
      });
      if (history.getAttribute('aria-checked') !== 'true') history.click();
    }
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    const payload = host.received[0];
    const withHistory = selection === '补录病历字段';
    expect(payload.fieldValues).toEqual(withHistory ? { 持续时间: '2' } : {});
    expect(payload.templateMetadata.fields.map((item: { id: string }) => item.id)).toEqual(withHistory ? ['持续时间'] : []);
    expect(payload.dictionarySelections).toEqual({});
    expect(payload.writebackScope).toMatchObject({
      recordFields: withHistory ? ['historyOfPresentIllness'] : [], includeDiagnosis: !withHistory, orderTypes: [],
    });
    expect(payload.orderList).toEqual([]);
    if (withHistory) {
      expect(payload.diagList).toBeUndefined();
      expect(payload.emrFieldValues.持续时间).toBe('2');
      expect(payload.emrFieldValues).not.toHaveProperty('时间单位');
      expect(payload.emrFieldValues).not.toHaveProperty('体重');
      expect(payload.outpatientRecord.historyOfPresentIllness).toContain('2');
      expect(payload.outpatientRecord.historyOfPresentIllness).not.toContain(historyText);
    } else {
      expect(payload.diagList).toHaveLength(1);
      expect(payload.outpatientRecord).toBeUndefined();
    }
    expect(host.model).not.toHaveBeenCalled();
  });

  it('writes unmentioned past-history presence flags as ordinary 无 values without per-item adoption', async () => {
    const context = templateContext();
    Object.assign(context.template, {
      templateHtml: internalMedicineHtml, templateDefinition: internalMedicineDefinition,
      targetFieldIds: ['肝炎史标志', '结核史标志'],
    });
    const ids = context.template.targetFieldIds;
    await mountResult(context, ref(true), ref(false), [], undefined, '女', [], {
      diagnoses: [], fieldValues: { 肝炎史标志: null, 结核史标志: null },
      chapters: [{ chapterId: '既往史', title: '既往史', fieldIds: ids }],
    });
    const group = await openSectionEditor('既往史');
    const defaults = () => [...group.querySelectorAll('button')].filter(button => button.textContent?.trim() === '确认采用此默认项');
    const row = [...container.querySelectorAll<HTMLButtonElement>('.writeback-scope-check-row.is-field')]
      .find(button => button.textContent?.includes('既往史'))!;
    await vi.waitFor(() => {
      expect(defaults()).toHaveLength(0);
      expect(row.disabled).toBe(false);
      expect(container.textContent).not.toMatch(/可回写 \d+\/\d+ 项模板字段/);
    });
    for (const id of ids) expect(group.querySelector<HTMLSelectElement>(`select[aria-label="${id}"]`)?.value).toBe('无');
    if (row.getAttribute('aria-checked') !== 'true') row.click();
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    const payload = host.received[0];
    expect(payload.fieldValues).toEqual({ 肝炎史标志: '无', 结核史标志: '无' });
    expect(payload.dictionarySelections).toEqual({
      肝炎史标志: { value: '0', text: '无' }, 结核史标志: { value: '0', text: '无' },
    });
    expect(payload.emrFieldValues.肝炎史标志).toBe('0');
    expect(payload.emrFieldValues.结核史标志).toBe('0');
  });

  it.each([
    { layout: 'text', channel: 'voice' },
    { layout: 'select', channel: 'voice' },
    { layout: 'select', channel: 'chronic-refill' },
  ] as const)('uses only current $layout controls for $channel after the administrator includes historical fields', async ({ layout, channel }) => {
    const terms = ['类似发病史', '乙肝', '结核', '肺炎史', '哮喘史', '过敏性鼻炎史', '手术史、创伤史', '输血史', '药物过敏史'];
    const ids = terms.map((_, index) => '有无' + (index + 1));
    const dictionary = [{ TEXT: '有', VALUE: '1' }, { TEXT: '无', VALUE: '2' }];
    function historySource(type: 'text' | 'select') {
      const targetFieldIds = type === 'text' ? ['既往史全文'] : ids;
      const leaves = targetFieldIds.map(id => ({ ID: id, NAME: id, TYPE: type, READONLY: false, TEXT: '', VALUE: '',
        ...(type === 'select' ? { BINDINGDATA: dictionary } : {}) }));
      const html = leaves.map((f, i) => `<span data-id="${f.ID}" data-name="${f.NAME}" data-type="${type}" data-readonly="false"></span>`
        + (type === 'select' ? terms[i] : '')).join('，');
      return { targetFieldIds, templateHtml: `<section data-id="past" data-name="既往史" data-article="既往史">${html}</section>`,
        templateDefinition: JSON.stringify([{ ID: 'past', NAME: '既往史', ARTICLE: '既往史', eles: leaves }]) };
    }
    const baseline = historySource('text');
    const selections = historySource('select');
    const source = layout === 'text' ? baseline : selections;
    const context = templateContext();
    Object.assign(context.template, source);
    const fields = [baseline, selections].flatMap(s => parseOutpatientEmrTemplate(s.templateHtml, s.templateDefinition, s.targetFieldIds).fields);
    const policy = syntheticFieldPolicy(fields);
    policy.fields.forEach(rule => {
      rule.meaning = terms[ids.indexOf(rule.fieldId)] ?? '既往史全文';
      rule.resolvedPrompt = '人工维护：' + rule.meaning;
      rule.promptSource = 'custom';
    });
    const resolve = vi.mocked(snapshots.resolveOutpatientEmrTemplateSnapshot);
    const previous = resolve.getMockImplementation()!;
    resolve.mockResolvedValue({ schemaVersion: 'outpatient-emr-template-pair-resolution.v2', cacheHit: true, id: 'SYN-SNAPSHOT',
      templateId: context.template.templateId, templateHash: await hashOutpatientEmrTemplate(baseline.templateHtml, baseline.templateDefinition),
      receivedAt: 1, parseResult: { schemaVersion: 'outpatient-emr-template-pair.v1', fields }, fieldPolicy: policy });
    onTestFinished(() => { resolve.mockImplementation(previous); });
    const priorReads = resolve.mock.calls.length;
    const priorRegistrations = vi.mocked(snapshots.persistOutpatientEmrTemplateSnapshot).mock.calls.length;
    await prepareVoiceOutpatientRecognitionTemplate(context, [], () => true);
    const prepared = (await prepareVoiceOutpatientRecognitionTemplate(context, [], () => true))!;
    expect(resolve.mock.calls.length - priorReads).toBe(2);
    expect(vi.mocked(snapshots.persistOutpatientEmrTemplateSnapshot).mock.calls.length - priorRegistrations).toBe(0);
    expect(prepared.fields.map(field => field.id)).toEqual(source.targetFieldIds);
    expect(prepared.chapters[0].fields.map(slot => slot.field.id)).toEqual(source.targetFieldIds);
    expect(prepared.fieldRules).toContain('人工维护：' + (layout === 'text' ? '既往史全文' : '乙肝'));
    const fieldValues = layout === 'text' ? { 既往史全文: '合成既往史' } : Object.fromEntries(ids.map(id => [id, null]));
    if (channel === 'chronic-refill') {
      const patient = syntheticVoicePatient(context.visitId, '男');
      const record = {
        ...buildOutpatientRecord({ chiefComplaint: '高血压复诊配药', historyOfPresentIllness: '本次复诊配药。' }),
        pastMedicalHistory: '有药物过敏史。',
      };
      const intent = chronicRefillIntent(record);
      intent.generation = { ...intent.generation!, status: 'complete' };
      host.model.mockResolvedValueOnce(JSON.stringify(fieldValues));
      await mountResultView(() => h(VoiceConsultationNew, {
        initialPatientData: patient, intentResult: intent, intentSource: 'llm', channel,
        consultationRoundId: 'SYN-REFILL-PAST-FLAGS', voiceOutpatientEmrContext: context,
      }));
      const expectedText = terms.map((term, index) => (index === 8 ? '有' : '无') + term).join('，');
      await vi.waitFor(() => expect(recordText('既往史')).toBe(expectedText));
      const section = await openSectionEditor('既往史');
      expect(section.querySelector('[data-outpatient-emr-field-id="有无1"]')?.getAttribute('data-outpatient-emr-source'))
        .toBe('unmentioned-default');
      const cleared = section.querySelector<HTMLSelectElement>('select[aria-label="结核"]')!;
      cleared.value = '';
      cleared.dispatchEvent(new Event('change', { bubbles: true }));
      await vi.waitFor(() => expect(recordText('既往史')).not.toContain('结核'));
      await vi.waitFor(() => expect(submit().disabled).toBe(false));
      submit().click();
      await vi.waitFor(() => expect(host.received).toHaveLength(1));
      expect(host.received[0].emrFieldValues).toMatchObject({ 有无1: '2', 有无9: '1' });
      expect(host.received[0].emrFieldValues).not.toHaveProperty('有无3');
      expect(host.model).toHaveBeenCalledOnce();
      return;
    }
    await mountResult(context, ref(true), ref(false), [], undefined, '男', [], {
      fieldValues, diagnoses: [], chapters: [{ chapterId: 'past', title: '既往史', fieldIds: source.targetFieldIds }],
    });
    if (layout === 'text') {
      await vi.waitFor(() => expect(recordText('既往史')).toContain('合成既往史'));
      expect(container.querySelector('[data-outpatient-emr-field-id="有无1"]')).toBeNull();
      return;
    }
    const section = await openSectionEditor('既往史');
    const selects = [...section.querySelectorAll('select')];
    expect(selects.map(el => el.getAttribute('aria-label'))).toEqual(terms);
    expect(section.querySelectorAll('button')).toHaveLength(0);
    const allergy = selects[8];
    expect(allergy.getAttribute('aria-label')).toBe('药物过敏史');
    allergy.value = '有';
    allergy.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(recordText('既往史'))
      .toBe(terms.map((term, index) => (index === 8 ? '有' : '无') + term).join('，')));
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0].fieldValues).toEqual({
      ...Object.fromEntries(ids.slice(0, 8).map(id => [id, '无'])), 有无9: '有',
    });
    expect(host.received[0].dictionarySelections.有无9).toEqual({ value: '1', text: '有' });
    expect(host.received[0].emrFieldValues).toMatchObject({ 有无1: '2', 有无9: '1' });
    expect(host.model).not.toHaveBeenCalled();
  });

  it('edits two source chapters independently when both have the same standard category', async () => {
    const context = templateContext();
    const definitions = [
      { ID: 'initial', NAME: '首诊主诉', ARTICLE: '主诉', field: '初诊描述' },
      { ID: 'followup', NAME: '复诊主诉', ARTICLE: '主诉', field: '复诊描述' },
    ];
    context.template.templateHtml = definitions.map(({ ID, NAME, ARTICLE, field }) =>
      `<p data-id="${ID}" data-article="${ARTICLE}" data-name="${NAME}"><span data-id="${field}" data-name="${field}" data-type="text" data-readonly="false"></span></p>`,
    ).join('');
    context.template.templateDefinition = JSON.stringify(definitions.map(({ field, ...section }) => ({
      ...section, eles: [{ ID: field, NAME: field, TYPE: 'text', READONLY: false, VALUE: '', TEXT: '' }],
    })));
    context.template.targetFieldIds = ['复诊描述', '初诊描述'];
    const fieldValues = { 初诊描述: '初诊时咳嗽。', 复诊描述: '复诊时好转。' };
    const chapters = definitions.map(section => ({
      chapterId: section.ID, title: section.NAME, fieldIds: [section.field],
    }));
    host.model.mockResolvedValue(JSON.stringify({ 复诊描述: '复诊时已无咳嗽。' }));
    await mountResult(context, ref(true), ref(false), [], undefined, '女', [], { fieldValues, chapters });
    await vi.waitFor(() => expect(recordLabels()).toEqual(['首诊主诉：', '复诊主诉：']));
    await editField('复诊主诉', '复诊时已无咳嗽。');
    expect(recordText('首诊主诉')).toContain('初诊时咳嗽。');
    container.querySelector<HTMLButtonElement>('.writeback-scope-trigger')!.click();
    await nextTick();
    const choices = [...container.querySelectorAll<HTMLButtonElement>('.writeback-scope-check-row.is-field')];
    const initial = choices.find(button => button.textContent?.includes('首诊主诉'))!;
    const followup = choices.find(button => button.textContent?.includes('复诊主诉'))!;
    expect(initial.getAttribute('aria-checked')).toBe('true');
    await vi.waitFor(() => expect(followup.getAttribute('aria-checked')).toBe('true'));
    initial.click();
    await vi.waitFor(() => expect(initial.getAttribute('aria-checked')).toBe('false'));
    expect(followup.getAttribute('aria-checked')).toBe('true');
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    const payload = host.received[0];
    expect(payload.fieldValues).toEqual({ 复诊描述: '复诊时已无咳嗽。' });
    expect(payload.emrFieldValues).toHaveProperty('复诊描述', '复诊时已无咳嗽。');
    expect(payload.emrFieldValues).not.toHaveProperty('初诊描述');
    expect(payload.templateMetadata.fields.map((item: { id: string }) => item.id)).toEqual(['复诊描述']);
  });

  it('keeps separate HIS identities for dictionary and text values in the same clinical section', async () => {
    const context = familyTemplateContext();
    context.template.templateHtml = '<header>合成患者 SYN-VOICE-TPL-PATIENT SYN-VOICE-TPL-VISIT</header>'
      + context.template.templateHtml;
    await mountResult(context, ref(true), ref(false), [], undefined, '男', [], {
      record: { familyHistory: '家族情况详见本次问诊。' }, fieldValues: { 家族史分类: '无', 家族史说明: '遗传病史' },
    });
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    expect(recordLine('家族史').textContent).toContain('无家族遗传病史。');
    expect(host.model).not.toHaveBeenCalled();
    const group = await openSectionEditor('家族史');
    const select = group.querySelector<HTMLSelectElement>('select[aria-label="家族史分类"]')!;
    expect(select.selectedOptions[0].textContent).toBe('无');
    select.value = '有';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    changeSectionText(group, '家族史说明', '肿瘤史');
    await nextTick();
    expect(recordLine('家族史').textContent).toContain('有家族肿瘤史。');
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0]).toMatchObject({
      fieldValues: { 家族史分类: '有', 家族史说明: '肿瘤史' },
      dictionarySelections: { 家族史分类: { value: '1', text: '有' } },
      emrFieldValues: { 家族史分类: '1', 家族史说明: '肿瘤史', 家族史文本: '有家族肿瘤史。' },
      familyHistory: '有家族肿瘤史。',
      outpatientRecord: { familyHistory: '家族史分类：有；家族史说明：肿瘤史' },
    });
    expect(host.received[0].emrFieldValues).not.toHaveProperty('家族传染病史标志');
    expect(host.received[0].emrFieldValues).not.toHaveProperty('家族精神病史标志');
  });

  it.each(['移除', '应用'] as const)('keeps the main paragraph in reading mode after the %s action and writes the reviewed phrase', async action => {
    const suggestion = {
      id: 'SYN-AI', field: 'historyOfPresentIllness', question: '核对伴随症状',
      negativeRecordText: '否认晕厥', rationale: '合成核对项', priority: 'critical', status: 'pending',
    } as const;
    await mountResult(templateContext(), ref(true), ref(false), [], undefined, '男', [suggestion]);
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    const history = recordLine('现病史');
    const annotation = history.querySelector<HTMLButtonElement>('[data-clinical-fact-id="SYN-AI"]')!;
    expect(annotation.classList.contains('is-critical')).toBe(true);
    annotation.click();
    await nextTick();
    const expected = action === '移除' ? '受凉后咳嗽3天，无发热。' : '受凉后咳嗽3天，无发热。否认腹痛。';
    if (action === '应用') {
      clickButton(history, '调整');
      await nextTick();
      const draft = history.querySelector<HTMLTextAreaElement>('[aria-label="调整 AI 病历表述"]')!;
      draft.value = '否认腹痛';
      draft.dispatchEvent(new Event('input', { bubbles: true }));
      await nextTick();
    }
    clickButton(recordLine('现病史'), action);
    await vi.waitFor(() => {
      const current = recordLine('现病史');
      expect(current).toBe(history);
      expect(current.querySelector('[contenteditable]')).toBeNull();
      expect(current.querySelector('[data-clinical-fact-id="SYN-AI"]')).toBeNull();
      expect(recordText('现病史')).toBe(expected);
    });
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0].outpatientRecord.historyOfPresentIllness).toBe(expected);
    expect(host.received[0].fieldValues.现病史文本).toEqual(expected);
  });

  it('keeps a doctor-cleared mapped text field selectable and respects an explicit deselection', async () => {
    await mountResult(templateContext());
    await vi.waitFor(() => expect(field('主诉文本')?.textContent).toContain('咳嗽3天'));
    for (const id of ['主诉文本', '现病史文本']) {
      await editField(id, '');
      expect(field(id).textContent).toContain('未记录');
    }
    container.querySelector<HTMLButtonElement>('.writeback-scope-trigger')!.click();
    await nextTick();
    const rows = Array.from(container.querySelectorAll<HTMLButtonElement>('.writeback-scope-check-row.is-field'));
    const chiefComplaint = rows.find(row => row.textContent?.includes('主诉'))!;
    const history = rows.find(row => row.textContent?.includes('现病史'))!;
    await vi.waitFor(() => {
      expect(chiefComplaint.disabled).toBe(false);
      expect(history.disabled).toBe(false);
    });
    history.click();
    await nextTick();
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0].fieldValues).toEqual({ 主诉文本: '' });
    expect(host.received[0].outpatientRecord).toEqual({ schemaVersion: 'outpatient-record.v1', chiefComplaint: '' });
  });

  it('sends only selected record fields during a background diagnosis refresh', async () => {
    let finishDiagnosis!: (value: string) => void;
    host.diagnosis.mockReturnValue(new Promise<string>(resolve => { finishDiagnosis = resolve; }));
    await mountResult(templateContext());
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    container.querySelector<HTMLButtonElement>('[title="基于当前病历重新生成诊断建议"]')!.click();
    await vi.waitFor(() => expect(host.diagnosis).toHaveBeenCalledOnce());
    expect(submit().disabled).toBe(true);
    container.querySelector<HTMLButtonElement>('.writeback-scope-trigger')!.click();
    await nextTick();
    const diagnosis = Array.from(container.querySelectorAll<HTMLButtonElement>('.writeback-scope-check-row'))
      .find(row => row.querySelector('strong')?.textContent === '诊断')!;
    diagnosis.click();
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0].diagList).toBeUndefined();
    expect(host.received[0].fieldValues).toEqual({ 主诉文本: '咳嗽3天', 现病史文本: '受凉后咳嗽3天，无发热。' });
    finishDiagnosis('[]');
    await settle();
    expect(host.received).toHaveLength(1);
    expect(field('主诉文本').textContent).toContain('咳嗽3天');
  });

  it('refreshes diagnosis with the chief complaint and present illness the doctor just edited', async () => {
    await mountResult(templateContext());
    await vi.waitFor(() => expect(field('主诉文本')?.textContent).toContain('咳嗽3天'));
    await editField('主诉文本', '合成新主诉：咽痛四天');
    await editField('现病史文本', '合成新现病史：今晨出现声音嘶哑');
    const refresh = container.querySelector<HTMLButtonElement>('[title="基于当前病历重新生成诊断建议"]')!;
    await vi.waitFor(() => expect(refresh.disabled).toBe(false));
    refresh.click();
    await vi.waitFor(() => expect(host.diagnosis).toHaveBeenCalledTimes(1));
    const [messages] = host.diagnosis.mock.calls[0];
    const input = messages[messages.length - 1].content;
    expect(input).toContain('合成新主诉：咽痛四天');
    expect(input).toContain('合成新现病史：今晨出现声音嘶哑');
    expect(input).not.toContain('受凉后咳嗽3天，无发热');
  });

  it('sends the selected diagnosis when the restored editor has no narrative', async () => {
    await mountResult(templateContext(), ref(true), ref(false), [], {
      chiefComplaint: '', historyOfPresentIllness: '', pastMedicalHistory: '', personalHistory: '',
      menstrualHistory: '', maritalReproductiveHistory: '', familyHistory: '', physicalExam: '', precautions: '',
    }, '男', [], { legacyCache: true });
    await vi.waitFor(() => {
      const calls = host.model.mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      const input = JSON.parse(calls[calls.length - 1][0][1].content.split('\n')[1]);
      expect(input.recordContext.recordText).toBeUndefined();
      expect(input.recordContext.structuredFacts.diagnoses).toMatchObject([{ code: 'J06.900' }]);
    });
    expect(host.received).toEqual([]);
  });

  it('delivers selected prescription details to the model before writeback', async () => {
    await mountResult(templateContext(), ref(true), ref(false), [
      { type: 'medicine', name: '合成片', selected: true, sourceType: 'explicit', dosage: '1',
        dosageUnit: '片', days: '7', frequency: '每日两次', frequencyKey: 'BID', usage: '餐后', route: '口服',
        totalQty: '14', totalUnit: '片', totalManualEdited: true, spec: '5mg/片', remark: '合成医嘱备注',
        matchedItem: { id: 'SYN-PRIVATE-CATALOG-ID', name: '合成片', storeIds: ['SYN-STORE'] }, matchStatus: 'exact' },
      { type: 'procedure', name: '未选的合成治疗', selected: false },
    ], undefined, '男', [], { legacyCache: true });
    await vi.waitFor(() => {
      const last = host.model.mock.calls[host.model.mock.calls.length - 1];
      const clinicalInput = JSON.parse(last![0][1].content.split('\n')[1]);
      expect(clinicalInput.recordContext.structuredFacts.orders).toMatchObject([{
        name: '合成片', dosage: '1', dosageUnit: '片', days: '7', frequency: '每日两次', route: '口服',
        totalQty: '14', totalUnit: '片', spec: '5mg/片', remark: '合成医嘱备注',
      }]);
      expect(last![0][1].content).not.toContain('SYN-PRIVATE-CATALOG-ID');
      expect(last![0][1].content).not.toContain('未选的合成治疗');
    });
    expect(host.received).toHaveLength(0);
  });

  it('sends doctor edits including unmapped fields with a supplement while an unrelated dictionary is optional', async () => {
    const context = templateContext();
    context.template.targetFieldIds.push('复查部位', '确认标志');
    context.template.templateHtml += '<section data-id="extra" data-article="自定义段" data-name="自定义段">'
      + '<span data-id="复查部位" data-name="复查部位" data-type="text" data-readonly="false"></span>'
      + '<span data-id="确认标志" data-name="确认标志" data-type="select" data-readonly="false"></span></section>';
    const chapters = JSON.parse(context.template.templateDefinition);
    chapters.push({ ID: 'extra', NAME: '自定义段', ARTICLE: '自定义段', eles: [
      { ID: '复查部位', NAME: '复查部位', TYPE: 'text', READONLY: false, VALUE: '', TEXT: '' },
      { ID: '确认标志', NAME: '确认标志', TYPE: 'select', READONLY: false, VALUE: '', TEXT: '',
        BINDINGDATA: [{ VALUE: '1', TEXT: '是' }, { VALUE: '0', TEXT: '否' }] },
    ] });
    context.template.templateDefinition = JSON.stringify(chapters);
    host.model.mockResolvedValue(JSON.stringify({ 主诉文本: '咳嗽3天', 现病史文本: '无发热', 复查部位: '', 确认标志: '' }));
    host.regenerate.mockRejectedValue(new Error('合成请求已捕获'));
    await mountResult(context);
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    expect(recordLine('自定义段')).toBeTruthy();
    await editField('主诉文本', '医生修订为咳嗽四天');
    const group = await openSectionEditor('自定义段');
    changeSectionText(group, '复查部位', '医生核对为左上肢');
    await nextTick();
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    container.querySelector<HTMLButtonElement>('[aria-label="补充说明并重新生成病历"]')!.click();
    await settle();
    const supplement = document.querySelector<HTMLTextAreaElement>('.supplement-textarea')!;
    supplement.value = '合成医生补充';
    supplement.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();
    document.querySelector<HTMLButtonElement>('.supplement-dialog .primary-button')!.click();
    await vi.waitFor(() => expect(host.regenerate).toHaveBeenCalledTimes(1));
    const request = JSON.parse(host.regenerate.mock.calls[0][0][1].content.split('输入数据如下：\n\n')[1]);
    expect(request.doctorSupplement).toBe('合成医生补充');
    expect(recordLine('自定义段')).toBeTruthy();
    expect(request.templateFields).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: '主诉文本', source: 'doctor', value: '医生修订为咳嗽四天' }),
      expect.objectContaining({ id: '复查部位', recordField: null, source: 'doctor', value: '医生核对为左上肢' }),
    ]));
    expect(host.received).toHaveLength(0);
  });

  it.each(['parse', 'model'] as const)('retains the clinical document and applies the paired-field writeback gate on %s failure', async (failure) => {
    const context = templateContext();
    if (failure === 'parse') context.template.templateDefinition = '[';
    else host.model.mockRejectedValue(new Error('合成模板模型失败'));
    const closed = await mountResult(context, ref(true), ref(false), [], undefined, '男', [], { legacyCache: true });
    await vi.waitFor(() => expect(container.querySelector('.vcn-left-panel [role="alert"]')).not.toBeNull());
    if (failure === 'parse') expect(recordLabels()).toEqual([]);
    else expect(recordLabels()).toEqual(['主诉：', '现病史：']);
    expect(container.querySelector('.template-document')).toBeNull();
    expect(submit().disabled).toBe(failure === 'parse');
    submit().click();
    await settle();
    expect(closed).not.toHaveBeenCalled();
    if (failure === 'parse') {
      expect(host.model).not.toHaveBeenCalled();
      expect(host.received).toEqual([]);
    } else {
      await vi.waitFor(() => expect(host.received).toHaveLength(1));
      expect(host.received[0]).toMatchObject({
        fieldValues: { 主诉文本: '咳嗽3天', 现病史文本: '受凉后咳嗽3天，无发热。' },
        diagList: [expect.objectContaining({ naDiag: '急性上呼吸道感染' })],
      });
    }
  });

  it.each(['success', 'custom-only', 'diagnosis-failure'] as const)('regenerates the custom chapter and its compound HIS fields in the same supplement response (%s)', async mode => {
    const context = familyTemplateContext();
    context.template.templateHtml = context.template.templateHtml.replace(
      'data-id="family" data-article="家族史" data-name="家族史"', 'data-id="family" data-article="家族史" data-name="随访补记"',
    );
    const definitions = JSON.parse(context.template.templateDefinition);
    definitions.find((section: { ID: string }) => section.ID === 'family').NAME = '随访补记';
    const customOnly = mode === 'custom-only';
    if (customOnly) {
      context.template.templateHtml = context.template.templateHtml.slice(context.template.templateHtml.indexOf('<section data-id="family"'));
      context.template.targetFieldIds = ['家族史分类', '家族史说明'];
    }
    context.template.templateDefinition = JSON.stringify(customOnly ? definitions.filter((chapter: { ID: string }) => chapter.ID === 'family') : definitions);
    const text = '母亲有高血压史。';
    if (mode !== 'diagnosis-failure') {
      host.diagnosis.mockResolvedValue(JSON.stringify([{ id: 'SYN-DX', code: 'J06.900', name: '急性上呼吸道感染', rate: '95%' }]));
    }
    host.regenerate.mockResolvedValue(JSON.stringify({ ...(customOnly ? { chiefComplaint: '', historyOfPresentIllness: '' } : {}), chapterTexts: { family: text }, templateFieldValues: {
      ...(customOnly ? {} : { 主诉文本: '合成补录后新主诉' }), 家族史分类: null, 家族史说明: '高血压史',
    } }));
    await mountResult(context, ref(true), ref(false), [], undefined, '男', [], {
      ...(customOnly ? { record: { chiefComplaint: '', historyOfPresentIllness: '' } } : {}),
      fieldValues: { ...(customOnly ? {} : { 主诉文本: '咳嗽3天', 现病史文本: '受凉后咳嗽3天' }), 家族史分类: '有', 家族史说明: '肿瘤史' },
      chapters: [
        ...(customOnly ? [] : [
          { chapterId: 'article-chief', title: '主诉', fieldIds: ['主诉文本'] },
          { chapterId: 'article-history', title: '现病史', fieldIds: ['现病史文本'] },
        ]),
        { chapterId: 'family', title: '随访补记', fieldIds: ['家族史分类', '家族史说明'] },
      ],
    });
    await vi.waitFor(() => expect(recordText('随访补记')).toBe('有家族肿瘤史。'));
    container.querySelector<HTMLButtonElement>('[aria-label="补充说明并重新生成病历"]')!.click();
    await settle();
    const supplement = document.querySelector<HTMLTextAreaElement>('.supplement-textarea')!;
    supplement.value = '医生核对母亲有高血压史';
    supplement.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();
    document.querySelector<HTMLButtonElement>('.supplement-dialog .primary-button')!.click();
    const expectedText = mode === 'diagnosis-failure' ? '有家族肿瘤史。' : '有家族高血压史。';
    await vi.waitFor(() => expect(host.regenerate).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(recordLine('随访补记')?.textContent).toContain(expectedText));
    if (customOnly) expect(host.diagnosis).not.toHaveBeenCalled();
    else {
      await vi.waitFor(() => expect(host.diagnosis).toHaveBeenCalledOnce());
      expect(JSON.stringify(host.diagnosis.mock.calls[0][0])).toContain('合成补录后新主诉');
      expect(recordText('主诉')).toBe(mode === 'diagnosis-failure' ? '咳嗽3天' : '合成补录后新主诉');
    }
    expect(host.model).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    submit().click();
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received[0]).toMatchObject({
      fieldValues: { 家族史分类: '有', 家族史说明: mode === 'diagnosis-failure' ? '肿瘤史' : '高血压史' },
      familyHistory: expectedText,
      outpatientRecord: { familyHistory: '家族史分类：有；家族史说明：' + (mode === 'diagnosis-failure' ? '肿瘤史' : '高血压史') },
    });
  });
});
