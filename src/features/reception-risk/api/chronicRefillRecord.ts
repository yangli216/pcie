import { chatStream } from '@/services/llm';
import { medicalDataService } from '@/services/medicalData';
import type { AppPatient } from '@/types/appState';
import {
  getPatientContextAgeText,
  getPatientContextAllergyHistory,
  getPatientContextCurrentMedicationHistory,
  getPatientContextGenderText,
  getPatientContextMenstrualHistory,
  getPatientContextMaritalReproductiveHistory,
  getPatientContextPastMedicalHistory,
  getPatientContextPersonalHistory,
  getPatientContextFamilyHistory,
} from '@/utils/patientContext';
import {
  loadAvailableMedicineInventoryContext,
  buildOutpatientRecord,
  completePhysicalExamSuggestions,
  isFemaleHistoryEligible,
  normalizeClinicalRecordFactSuggestions,
  type ClinicalRecordFactSuggestionResponse,
  type ClinicalRecordFactSuggestion,
  type AvailableMedicineInventoryCatalogItem,
  normalizeGeneratedClinicalRecordNarrative,
  resolveHistoryRecordTemplate,
  parseLLMJson,
  type ClinicalResultGenerationStage,
  type ClinicalResultDiagnosis,
  type ClinicalResultInput,
} from '@features/clinical-result';
import { buildTemplateSourceRecord } from '@features/clinical-result/outpatientRecord';
import {
  applyChronicRefillMedicationScope,
  type ChronicRefillCandidate,
} from '../lib/chronicRefillAssessment';
import {
  normalizeChronicRefillConfirmationPlan,
  type ChronicRefillConfirmationPlan,
  type RawChronicRefillConfirmationPlan,
} from '../lib/chronicRefillConfirmation';
import { normalizeChronicRefillHistoryOfPresentIllness } from '@features/clinical-result/lib/chronicRefillReviewRecordText';
import {
  buildChronicRefillInventoryTreatments,
  type ChronicRefillMedicineInput,
  type ChronicRefillMedicineRecommendation,
} from '../lib/chronicRefillInventory';
import {
  applyChronicRefillRecordStreamEvent,
  createChronicRefillRecordStreamAccumulator,
  createChronicRefillRecordStreamParser,
} from '../lib/chronicRefillRecordStream';
import {
  buildChronicRefillInventoryPromptContext,
  buildChronicRefillMedicationScopePromptContext,
  buildCompactChronicRefillHistoryEvidence,
} from '../lib/chronicRefillPromptContext';
import { getAutoIncludedChronicRefillMedicationAttributions } from '../lib/chronicRefillMedicationAttribution';
import {
  chronicRefillTimingTracker,
  type ChronicRefillTimingSession,
} from '../model/chronicRefillTimingTracker';

export interface ChronicRefillRecordGenerationOptions {
  onProgress?: (stage: Extract<
    ClinicalResultGenerationStage,
    'generating-content' | 'finalizing-result'
  >) => void;
  onPartial?: (result: ClinicalResultInput) => void;
  chronicRefillTemplateRecord?: true;
  sessionId?: string;
  timing?: ChronicRefillTimingSession;
  entrySource?: 'reception-capsule' | 'voice-transcript';
}

interface ChronicRefillDraft {
  physicalExamSuggestions?: ClinicalRecordFactSuggestionResponse['items'];
  recordSuggestions?: ClinicalRecordFactSuggestionResponse['items'];
  chiefComplaint?: string;
  historyOfPresentIllness?: string;
  pastMedicalHistory?: string;
  currentMedicationHistory?: string;
  treatmentPlan?: string;
  healthEducation?: string;
  recommendedMedicines?: ChronicRefillMedicineInput[];
  reviewPlan?: RawChronicRefillConfirmationPlan;
  medicationScope?: unknown;
}

interface NormalizedChronicRefillDraft {
  factSuggestions: ClinicalRecordFactSuggestion[];
  chiefComplaint: string;
  historyOfPresentIllness: string;
  currentMedicationHistory: string;
  treatmentPlan: string;
  healthEducation: string;
  recommendedMedicines: ChronicRefillMedicineInput[];
  reviewPlan: ChronicRefillConfirmationPlan;
}

function isPatientFactHistory(value: string, candidate: ChronicRefillCandidate): boolean {
  if (value.length < 30 || /未提供新发不适信息/u.test(value)) return false;
  const compactValue = value.replace(/\s+/gu, '');
  const containsHistoricalMedicine = candidate.medications
    .map(standardizeMedicineName)
    .filter(Boolean)
    .some((name) => compactValue.includes(name.replace(/\s+/gu, '')));
  if (containsHistoricalMedicine) return false;
  return !/(?:当前(?:有效)?库存|库存内|可续方药品|可参考药品|推荐药品|推荐使用|建议使用|后续治疗方案为|待(?:医生)?核实|(?:近期|既往|长期|曾经|目前)?(?:用药|服药|开具|处方)|口服|每次\s*\d|每(?:日|天)\s*\d+\s*次|\d+\s*天|共\s*\d+\s*(?:盒|瓶|片|粒|支|袋)|规律(?:服药|用药)|按时服药|依从性良好|病情(?:控制)?平稳|控制(?:良好|平稳)|无明显(?:相关)?不适|未见(?:明显)?不良反应|监测(?:结果|指标)?(?:正常|平稳))/u.test(value);
}

function normalizeChronicRefillHealthEducation(value: unknown, fallback: string): string {
  const text = typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
  if (!text) return fallback;
  if (/(?:注意休息|1\s*周内复诊|一\s*周内复诊|上级医院进一步(?:检查|治疗|诊治))/u.test(text)) {
    return fallback;
  }
  return Array.from(text).slice(0, 160).join('').replace(/[，,；;：:\s]+$/u, '');
}

function normalizeMedicineRecommendation(
  value: unknown,
  inventoryByRef: ReadonlyMap<string, AvailableMedicineInventoryCatalogItem>,
): ChronicRefillMedicineInput | null {
  if (typeof value === 'string') {
    return value.trim() || null;
  }
  if (!value || typeof value !== 'object') return null;
  const source = value as Record<string, unknown>;
  const inventoryRef = typeof source.ref === 'string' ? source.ref.trim() : '';
  const referencedInventory = inventoryRef ? inventoryByRef.get(inventoryRef) : undefined;
  const name = referencedInventory?.productName
    || (typeof source.name === 'string' ? source.name.trim() : '');
  if (!name) return null;

  const result: ChronicRefillMedicineRecommendation = {
    name,
    ...(referencedInventory?.spec ? { spec: referencedInventory.spec } : {}),
  };
  const textFields: Array<keyof Omit<ChronicRefillMedicineRecommendation, 'name'>> = [
    ...(referencedInventory ? [] : ['spec'] as const),
    'targetDose',
    'targetDoseUnit',
    'frequency',
    'frequencyKey',
    'route',
    'routeKey',
    'usage',
    'days',
    'reason',
  ];
  textFields.forEach((field) => {
    const fieldValue = source[field];
    const normalized = typeof fieldValue === 'string'
      ? fieldValue.trim()
      : (typeof fieldValue === 'number' && Number.isFinite(fieldValue) ? String(fieldValue) : '');
    if (normalized) {
      result[field] = normalized;
    }
  });
  if (!result.targetDose) {
    const legacyDosage = source.dosage;
    result.targetDose = typeof legacyDosage === 'string'
      ? legacyDosage.trim()
      : (typeof legacyDosage === 'number' && Number.isFinite(legacyDosage) ? String(legacyDosage) : '');
  }
  if (!result.targetDoseUnit) {
    const legacyDosageUnit = source.dosageUnit;
    result.targetDoseUnit = typeof legacyDosageUnit === 'string' ? legacyDosageUnit.trim() : '';
  }
  return result;
}

function standardizeMedicineName(value: string): string {
  return medicalDataService.matchMedicine(value)?.name
    || value
      .replace(/^[\s☆★*·•]+/u, '')
      .replace(/[（(][^）)]*[）)]/gu, '')
      .replace(/\d+(?:\.\d+)?\s*(?:μg|ug|mg|g|ml|片|粒|支|盒|瓶|袋)/giu, '')
      .trim();
}

function buildHistoricalMedicationNames(candidate: ChronicRefillCandidate): string[] {
  return Array.from(new Set(
    candidate.medications
      .map(standardizeMedicineName)
      .filter(Boolean),
  ));
}

function medicationComparisonKey(value: ChronicRefillMedicineInput): string {
  const name = typeof value === 'string' ? value : value.name;
  return standardizeMedicineName(name).replace(/\s+/gu, '').toLowerCase();
}

function mergeHistoricalMedicationBaseline(
  recommendations: ChronicRefillMedicineInput[],
  candidate: ChronicRefillCandidate,
): ChronicRefillMedicineInput[] {
  const represented = new Set(
    recommendations.map(medicationComparisonKey).filter(Boolean),
  );
  const missingHistoricalMedications = candidate.medications.filter((medication) => {
    const key = medicationComparisonKey(medication);
    if (!key || represented.has(key)) return false;
    represented.add(key);
    return true;
  });
  return [...recommendations, ...missingHistoricalMedications];
}

function isMedicationRecommendationInScope(
  recommendation: ChronicRefillMedicineInput,
  candidate: ChronicRefillCandidate,
): boolean {
  const name = typeof recommendation === 'string' ? recommendation : recommendation.name;
  const normalizedName = standardizeMedicineName(name).replace(/\s+/gu, '');
  if (!normalizedName) return false;
  const isAmbiguousHistoricalMedication = (candidate.medicationAttributions || []).some((item) => (
    standardizeMedicineName(item.medication.name).replace(/\s+/gu, '') === normalizedName
  ));
  if (!isAmbiguousHistoricalMedication) return true;
  return candidate.medications.some((item) => (
    standardizeMedicineName(item).replace(/\s+/gu, '') === normalizedName
  ));
}

function buildInventoryCandidateContext(candidate: ChronicRefillCandidate): {
  medications: string[];
  medicationOrders: NonNullable<ChronicRefillCandidate['medicationOrders']>;
} {
  return {
    medications: Array.from(new Set([
      ...candidate.medications,
      ...(candidate.medicationAttributions || []).map((item) => item.medication.name),
    ].filter(Boolean))),
    medicationOrders: [
      ...(candidate.medicationOrders || []),
      ...(candidate.medicationAttributions || [])
        .filter((item) => item.source === 'structured')
        .map((item) => item.medication),
    ],
  };
}

function buildChronicPastMedicalHistory(patient: AppPatient, candidate: ChronicRefillCandidate): string {
  const diagnoses = Array.from(new Set(
    (candidate.historicalDiagnoses || candidate.diagnoses).map((name) => name.trim()).filter(Boolean),
  ));
  const patientHistory = getPatientContextPastMedicalHistory(patient);
  const confirmedHistory = diagnoses.length > 0 ? `既往确诊${diagnoses.join('、')}。` : '';
  const history = resolveHistoryRecordTemplate(
    'pastMedicalHistory',
    [patientHistory, confirmedHistory, getPatientContextAllergyHistory(patient)].filter(Boolean).join('；'),
    patientHistory,
  );
  // 固定模板的宽泛槽位不能代替具体诊断名（如 2 型糖尿病、甲减）。
  const additionalDiagnoses = diagnoses.filter((name) => !history.includes(name));
  return additionalDiagnoses.length > 0
    ? `${history}既往确诊${additionalDiagnoses.join('、')}。`
    : history;
}

function fallbackDraft(
  candidate: ChronicRefillCandidate,
  availableMedications: string[],
): NormalizedChronicRefillDraft {
  const diagnosisText = candidate.diagnoses.join('、');
  const historicalMedicationNames = buildHistoricalMedicationNames(candidate);
  const medicationText = availableMedications.length > 0
    ? availableMedications.join('、')
    : (candidate.medications.length > 0 ? '当前库存未匹配到可直接续方的历史药品' : '暂无可直接沿用的历史药品');
  return {
    factSuggestions: [],
    chiefComplaint: `${diagnosisText}复诊配药`,
    historyOfPresentIllness: `患者既往确诊${diagnosisText}。今复诊配药。`,
    currentMedicationHistory: historicalMedicationNames.length > 0
      ? historicalMedicationNames.join('、')
      : '历史用药方案待医生核实',
    treatmentPlan: candidate.medications.length > 0 && availableMedications.length > 0
      ? `医生核实病情控制、依从性及禁忌证后，可从当前有效库存中的历史处方药品续方：${medicationText}。`
      : `未取得可直接沿用的历史用药方案，请结合${diagnosisText}、当前病情及有效库存由医生确认后续治疗。`,
    healthEducation: '按医嘱规律服药并记录家庭监测结果；出现症状变化或指标异常时及时复诊。',
    recommendedMedicines: candidate.medications,
    reviewPlan: normalizeChronicRefillConfirmationPlan(null, candidate),
  };
}

function normalizeDraft(
  value: ChronicRefillDraft,
  candidate: ChronicRefillCandidate,
  availableMedications: string[],
  inventoryByRef: ReadonlyMap<string, AvailableMedicineInventoryCatalogItem>,
): NormalizedChronicRefillDraft {
  const fallback = fallbackDraft(candidate, availableMedications);
  const chiefComplaint = normalizeGeneratedClinicalRecordNarrative(
    value.chiefComplaint,
    'chiefComplaint',
  ).text;
  const historyOfPresentIllness = normalizeChronicRefillHistoryOfPresentIllness(
    normalizeGeneratedClinicalRecordNarrative(
      value.historyOfPresentIllness,
      'historyOfPresentIllness',
    ).text,
  );
  const healthEducation = normalizeGeneratedClinicalRecordNarrative(
    value.healthEducation,
    'precautions',
  ).text;
  const modelRecommendedMedicines = Array.isArray(value.recommendedMedicines)
    ? value.recommendedMedicines
      .map((item) => normalizeMedicineRecommendation(item, inventoryByRef))
      .filter((item): item is ChronicRefillMedicineInput => Boolean(item))
      .filter((item) => isMedicationRecommendationInScope(item, candidate))
    : [];
  const recommendedMedicines = mergeHistoricalMedicationBaseline(
    modelRecommendedMedicines,
    candidate,
  );
  const normalizedSuggestions = normalizeClinicalRecordFactSuggestions({
    items: [
      ...(Array.isArray(value.recordSuggestions) ? value.recordSuggestions : []),
      ...(Array.isArray(value.physicalExamSuggestions) ? value.physicalExamSuggestions : []),
    ],
  });
  let historySuggestionCount = 0;
  let physicalExamSuggestionCount = 0;
  const factSuggestions = normalizedSuggestions.filter((item) => {
    if (item.field === 'historyOfPresentIllness') {
      if (historySuggestionCount >= 2) return false;
      if (!/(?:否认|无|未见|不伴)/u.test(item.negativeRecordText)) return false;
      if (/(?:控制|平稳|监测|依从|规律(?:服药|用药)|服药|用药|药物|药品|不良反应|库存|续方|配药)/u.test(item.negativeRecordText)) return false;
      historySuggestionCount += 1;
      return true;
    }
    if (item.field === 'physicalExam' && physicalExamSuggestionCount < 2) {
      physicalExamSuggestionCount += 1;
      return true;
    }
    return false;
  });
  return {
    factSuggestions,
    chiefComplaint: chiefComplaint.length >= 6
      && /复诊|续方|配药/u.test(chiefComplaint)
      && candidate.diagnoses.every((diagnosis) => chiefComplaint.includes(diagnosis))
      ? chiefComplaint
      : fallback.chiefComplaint,
    historyOfPresentIllness: isPatientFactHistory(historyOfPresentIllness, candidate)
      ? historyOfPresentIllness
      : fallback.historyOfPresentIllness,
    currentMedicationHistory: fallback.currentMedicationHistory,
    treatmentPlan: fallback.treatmentPlan,
    healthEducation: normalizeChronicRefillHealthEducation(
      healthEducation,
      fallback.healthEducation,
    ),
    recommendedMedicines,
    reviewPlan: normalizeChronicRefillConfirmationPlan(value.reviewPlan, candidate),
  };
}

function matchDiagnosis(
  diagnosis: string,
  candidate: ChronicRefillCandidate,
): ClinicalResultDiagnosis {
  const matched = medicalDataService.matchDiagnosis(diagnosis);
  return {
    name: diagnosis,
    code: matched?.code || '',
    evidenceText: candidate.diagnosisEvidenceText,
    rationale: '',
    sourceType: 'explicit',
    confidence: 'high',
    matchedItem: matched
      ? { id: matched.id, code: matched.code, name: matched.name }
      : null,
  };
}

function currentVitalSignsText(patient: AppPatient): string {
  const vitals = patient.currentVitalSigns ?? patient.clinical?.currentVitalSigns;
  if (!vitals) return '';
  const values: string[] = [];
  const labels = [
    ['temperature', '体温', '℃'], ['pulseRate', '脉搏', '次/分'], ['heartRate', '心率', '次/分'],
    ['respiratoryRate', '呼吸', '次/分'], ['systolicBloodPressure', '收缩压', 'mmHg'],
    ['diastolicBloodPressure', '舒张压', 'mmHg'], ['heightCm', '身高', 'cm'],
    ['weightKg', '体重', 'kg'], ['waistCm', '腰围', 'cm'],
  ] as const;
  for (const [key, label, unit] of labels) {
    if (vitals[key] != null) values.push(`${label}：${vitals[key]}${unit}`);
  }
  return values.join('；');
}

function buildChronicRefillOutpatientRecord(
  patient: AppPatient,
  candidate: ChronicRefillCandidate,
  draft: NormalizedChronicRefillDraft,
  genericPastHistory: string | undefined,
) {
  const patientGender = getPatientContextGenderText(patient);
  const includeFemaleHistory = isFemaleHistoryEligible({
    gender: patientGender,
    ageText: getPatientContextAgeText(patient),
    ageYears: patient.ageYears ?? patient.demographics?.ageYears,
  });
  const clinical = {
    chiefComplaint: draft.chiefComplaint, historyOfPresentIllness: draft.historyOfPresentIllness,
    precautions: draft.healthEducation,
    ...(includeFemaleHistory && { menstrualHistory: getPatientContextMenstrualHistory(patient),
      maritalReproductiveHistory: getPatientContextMaritalReproductiveHistory(patient) }),
  };
  if (genericPastHistory !== undefined) return buildOutpatientRecord({
    ...clinical, pastMedicalHistory: genericPastHistory,
    diagnosisNames: candidate.diagnoses, chronicFollowUp: true, patientGender,
  });
  const historicalDiagnoses = [...new Set([...(candidate.historicalDiagnoses ?? []), ...candidate.diagnoses])];
  const allergy = getPatientContextAllergyHistory(patient);
  const presentHistory = patient.historyOfPresentIllness || patient.clinical?.historyOfPresentIllness;
  return buildTemplateSourceRecord({
    ...clinical,
    historyOfPresentIllness: [...new Set([clinical.historyOfPresentIllness, presentHistory].filter(Boolean))].join('\n'),
    pastMedicalHistory: [
      getPatientContextPastMedicalHistory(patient),
      historicalDiagnoses.length ? `既往确诊${historicalDiagnoses.join('、')}。` : '',
      allergy ? `过敏史：${allergy}` : '',
    ].filter(Boolean).join('\n'),
    personalHistory: getPatientContextPersonalHistory(patient),
    familyHistory: getPatientContextFamilyHistory(patient),
    physicalExam: currentVitalSignsText(patient),
  });
}

function buildChronicRefillClinicalResult(
  patient: AppPatient,
  candidate: ChronicRefillCandidate,
  draft: NormalizedChronicRefillDraft,
  treatments: ClinicalResultInput['treatments'],
  templateBound?: true,
  generation?: ClinicalResultInput['generation'],
): ClinicalResultInput {
  const pendingTemplateRecord = templateBound && generation?.status === 'streaming';
  const genericPastHistory = templateBound ? undefined : buildChronicPastMedicalHistory(patient, candidate);
  const outpatientRecord = pendingTemplateRecord ? undefined : buildChronicRefillOutpatientRecord(patient, candidate, draft, genericPastHistory);
  if (templateBound) {
    // The refill stream owns the right pane. Template narrative becomes available after that stream finishes.
    generation = generation
      ? { ...generation, readySections: generation.readySections.filter(section =>
        section !== 'record_core' && section !== 'history_context' && section !== 'record_extra' && section !== 'record_suggestions') }
      : { status: 'complete', readySections: ['diagnoses', 'review_plan', 'recommended_medicines', 'record_core', 'history_context', 'record_extra', 'record_suggestions'] };
  }
  return {
    ...(templateBound && { chronicRefillTemplateRecord: true }),
    ...(outpatientRecord && {
      outpatientRecord,
      factSuggestions: completePhysicalExamSuggestions(outpatientRecord, candidate.diagnoses, draft.factSuggestions),
    }),
    chiefComplaint: pendingTemplateRecord ? '' : draft.chiefComplaint,
    historyOfPresentIllness: templateBound ? outpatientRecord?.historyOfPresentIllness ?? '' : draft.historyOfPresentIllness,
    pastMedicalHistory: genericPastHistory ?? outpatientRecord?.pastMedicalHistory ?? '',
    allergyHistory: pendingTemplateRecord ? '' : getPatientContextAllergyHistory(patient) || (templateBound ? '' : '未记录'),
    currentMedicationHistory: !templateBound ? draft.currentMedicationHistory : outpatientRecord ? [
      getPatientContextCurrentMedicationHistory(patient),
      buildHistoricalMedicationNames(candidate).join('、'),
    ].filter(Boolean).join('\n') : '',
    familyHistory: templateBound ? outpatientRecord?.familyHistory ?? '' : '',
    symptoms: [],
    negativeSymptoms: [],
    diagnoses: candidate.diagnoses.map((diagnosis) => matchDiagnosis(diagnosis, candidate)),
    treatments,
    treatmentPlan: draft.treatmentPlan,
    healthEducation: draft.healthEducation,
    recommendationPolicy: {
      autoFetchTreatments: false,
      allowTreatmentRefresh: false,
      allowedTreatmentTypes: ['medicine'],
    },
    chronicRefillReview: generation?.status === 'streaming'
      && !generation.readySections.includes('review_plan')
      ? undefined
      : draft.reviewPlan,
    generation,
    channel: 'chronic-refill',
  };
}

export async function generateChronicRefillRecord(
  patient: AppPatient,
  candidate: ChronicRefillCandidate,
  options?: ChronicRefillRecordGenerationOptions,
): Promise<ClinicalResultInput> {
  const timing = options?.timing || chronicRefillTimingTracker.get(options?.sessionId);
  const baseCandidate = candidate;
  const medicationScopeContext = buildChronicRefillMedicationScopePromptContext(baseCandidate);
  const requiresMedicationScope = medicationScopeContext.itemCount > 0;
  const initialReadySections: NonNullable<ClinicalResultInput['generation']>['readySections'] = [
    'record_core',
    'history_context',
    'diagnoses',
  ];
  if (!requiresMedicationScope) initialReadySections.push('review_plan');
  let resolvedCandidate = baseCandidate;
  let draft = fallbackDraft(resolvedCandidate, []);
  options?.onPartial?.(buildChronicRefillClinicalResult(patient, resolvedCandidate, draft, [], options?.chronicRefillTemplateRecord, {
    status: 'streaming',
    readySections: initialReadySections,
    stage: 'preparing-context',
    message: options?.chronicRefillTemplateRecord ? '正在读取复诊资料与院内药品' : '已整理历史病历，正在读取院内药品',
  }));

  const endInventory = timing?.span('inventory_context_loading');
  const inventoryContext = await loadAvailableMedicineInventoryContext().catch((error) => {
    console.warn('[ChronicRefill] Failed to load available inventory, no refill medicine will be preselected', error);
    return {
      items: [],
      promptContext: '',
      pharmacyCount: 0,
      staleStoreCount: 0,
    };
  });
  endInventory?.(inventoryContext.items.length);

  const endInitialTreatments = timing?.span('initial_inventory_matching');
  const initialTreatments = buildChronicRefillInventoryTreatments(
    baseCandidate.medications,
    inventoryContext.items,
    standardizeMedicineName,
    {
      historicalMedicationOrders: baseCandidate.medicationOrders,
      prescriptionHistoryVisits: baseCandidate.prescriptionHistoryVisits || baseCandidate.chronicVisits,
    },
  );
  const availableMedicationNames = initialTreatments
    .filter((item) => item.matchStatus === 'exact')
    .map((item) => item.name);
  endInitialTreatments?.(availableMedicationNames.length);

  draft = fallbackDraft(resolvedCandidate, availableMedicationNames);
  options?.onProgress?.('generating-content');
  options?.onPartial?.(buildChronicRefillClinicalResult(patient, resolvedCandidate, draft, [], options?.chronicRefillTemplateRecord, {
    status: 'streaming',
    readySections: initialReadySections,
    message: options?.chronicRefillTemplateRecord ? '正在生成复诊核查与用药方案' : '病历基础内容已就绪，正在生成复诊核查与用药方案',
  }));

  const endPromptContextBuild = timing?.span('prompt_context_build');
  const inventoryCandidateContext = buildInventoryCandidateContext(baseCandidate);
  const inventoryCandidateTreatments = buildChronicRefillInventoryTreatments(
    inventoryCandidateContext.medications,
    inventoryContext.items,
    standardizeMedicineName,
    {
      historicalMedicationOrders: inventoryCandidateContext.medicationOrders,
      prescriptionHistoryVisits: baseCandidate.prescriptionHistoryVisits || baseCandidate.chronicVisits,
    },
  );
  const exactInventoryIds = new Set(
    inventoryCandidateTreatments
      .map((item) => item.matchedItem?.id)
      .filter((id): id is string => Boolean(id)),
  );
  const useScopedInventoryPrompt = inventoryCandidateContext.medications.length > 0;
  const inventoryPromptItems = useScopedInventoryPrompt
    ? inventoryContext.items.filter((item) => exactInventoryIds.has(item.productId))
    : inventoryContext.items;
  const inventoryPromptContext = buildChronicRefillInventoryPromptContext(inventoryPromptItems);
  const hasMedicationScope = medicationScopeContext.itemCount > 0;
  const historyEvidence = buildCompactChronicRefillHistoryEvidence(baseCandidate);
  timing?.mark(
    useScopedInventoryPrompt ? 'inventory_prompt_scoped' : 'inventory_prompt_full',
    inventoryPromptItems.length,
  );
  timing?.mark('inventory_prompt_chars', inventoryPromptContext.prompt.length);
  timing?.mark('history_evidence_chars', historyEvidence.length);
  timing?.mark('medication_scope_items', medicationScopeContext.itemCount);
  timing?.mark('medication_scope_groups', medicationScopeContext.groupCount);
  endPromptContextBuild?.(
    inventoryPromptContext.prompt.length + medicationScopeContext.prompt.length + historyEvidence.length,
  );
  const rawDraft: ChronicRefillDraft = { ...draft, reviewPlan: undefined };
  const streamAccumulator = createChronicRefillRecordStreamAccumulator(rawDraft);
  let rawOutput = '';
  let receivedRecommendedMedicines = false;
  let medicationScopeResolved = !requiresMedicationScope;

  const getResolvedAvailableMedicationNames = (): string[] => buildChronicRefillInventoryTreatments(
    resolvedCandidate.medications,
    inventoryContext.items,
    standardizeMedicineName,
    {
      historicalMedicationOrders: resolvedCandidate.medicationOrders,
      prescriptionHistoryVisits: resolvedCandidate.prescriptionHistoryVisits || resolvedCandidate.chronicVisits,
    },
  )
    .filter((item) => item.matchStatus === 'exact')
    .map((item) => item.name);

  const emitStreamPartial = (): void => {
    const resolvedAvailableMedicationNames = getResolvedAvailableMedicationNames();
    draft = normalizeDraft(
      streamAccumulator.draft,
      resolvedCandidate,
      resolvedAvailableMedicationNames,
      inventoryPromptContext.byRef,
    );
    receivedRecommendedMedicines = streamAccumulator.readySections.includes('recommended_medicines');
    const partialTreatments = receivedRecommendedMedicines
      ? buildChronicRefillInventoryTreatments(
        draft.recommendedMedicines,
        inventoryContext.items,
        standardizeMedicineName,
        {
          historicalMedications: resolvedCandidate.medications,
          historicalMedicationOrders: resolvedCandidate.medicationOrders,
          prescriptionHistoryVisits: resolvedCandidate.prescriptionHistoryVisits || resolvedCandidate.chronicVisits,
        },
      )
      : [];
    const readySections = streamAccumulator.readySections.filter((section) => (
      section !== 'review_plan' || medicationScopeResolved
    ));
    options?.onPartial?.(buildChronicRefillClinicalResult(
      patient,
      resolvedCandidate,
      draft,
      partialTreatments,
      options?.chronicRefillTemplateRecord,
      {
        status: 'streaming',
        readySections,
        message: receivedRecommendedMedicines
          ? '用药候选已就绪，正在完成结果校验'
          : options?.chronicRefillTemplateRecord ? '正在整理复诊核查与用药方案' : '病历内容正在逐步生成',
      },
    ));
  };
  const streamParser = createChronicRefillRecordStreamParser((event) => {
    const sectionSize = JSON.stringify(event.data)?.length || 0;
    timing?.mark(`section_${event.event}`, sectionSize);
    applyChronicRefillRecordStreamEvent(streamAccumulator, event);
    if (event.event === 'medication_scope') {
      resolvedCandidate = applyChronicRefillMedicationScope(
        baseCandidate,
        medicationScopeContext.decode(event.data),
      );
      medicationScopeResolved = true;
      const accepted = getAutoIncludedChronicRefillMedicationAttributions(
        resolvedCandidate.medicationAttributions || [],
        new Set(resolvedCandidate.diagnosisGroups),
      );
      timing?.mark('medication_scope_accepted', accepted.length);
      timing?.mark(
        'medication_scope_excluded',
        Math.max(0, (resolvedCandidate.medicationAttributions?.length || 0) - accepted.length),
      );
    }
    if (event.event !== 'done') emitStreamPartial();
  });

  const endRequestBuild = timing?.span('llm_request_build');
  const streamOrder = hasMedicationScope
    ? 'record_core、medication_scope、review_plan、recommended_medicines、record_extra、done'
    : 'record_core、review_plan、recommended_medicines、record_extra、done';
  const patientTraits = [
    getPatientContextGenderText(patient),
    getPatientContextAgeText(patient),
  ].filter(Boolean).join('，') || '未记录';
  const messages: Parameters<typeof chatStream>[0] = [
    {
      role: 'system',
      content: [
        '你是基层门诊慢病复诊配药助手。病历核心、通用核查骨架和基础查体已由程序确定性生成；你只返回增量决策。',
        '慢病范围已由医生确认。所有核查、用药、健康指导和查体补充只能围绕已选慢病，不得把历史共病扩入本次范围，也不得编造当前症状、监测结果、生命体征、依从性、控制程度或不良反应。',
        ...(hasMedicationScope ? [
          'medication_scope是历史药品与已选慢病的归属核查，不是挑选本次推荐或决定续方。请在输出前逐一检查每个M，凡与selected中某个候选慢病有明确直接治疗关系且置信度至少为medium的历史药品，均返回，不要只挑一种或只返回后续推荐药。无关、无法判断或低置信药品不返回；同次诊断及处方仅为历史依据，不证明当前仍在用药。只能使用输入中的M/C引用，不解释。',
          'medication_scope.data格式为 {"accepted":[["M1","C1","h|m"]]}，第三项h=high、m=medium。只允许归入selected中的慢病。',
        ] : []),
        'recommended_medicines只生成药品，不生成检查、检验或处置。库存药必须返回库存ref，由程序恢复名称和规格；无合适库存时才返回规范通用名name。',
        '每个药品结合已选慢病、历史处方摘要和库存规格给出临床目标一次剂量、频次和用法。包装规格不是一次剂量；不得统一写成一次1单位。',
        '药品字段只允许ref或name、targetDose、targetDoseUnit、frequency、frequencyKey、route、routeKey、reason。不得输出dosage、dosageUnit、days、totalQty、totalUnit；这些由程序从可靠历史和药品详情计算。reason不超过40字，只写临床依据，不写剂量或包装算术。',
        'review_plan只补充确定性核查骨架。patch id只允许control-status或current-symptoms；最多2项，每项只含id、question、description、basis，文本简短且不写处方属性。没有更具体内容时patches为空。',
        'record_extra.healthEducation不超过160字，包含与已选慢病相关的规律用药、家庭监测、饮食和复诊提醒。不得写“注意休息”“1周内复诊”或笼统建议。',
        'record_extra.recordSuggestions必须返回1至2条仅作用于historyOfPresentIllness的疾病相关阴性症状和一般情况候选。每项包含field="historyOfPresentIllness"、question、negativeRecordText、rationale、priority；按已选慢病合并组织有临床价值的阴性症状，例如高血压关注头晕、头痛、视物模糊、胸闷、心悸，糖尿病关注多饮、多食、多尿、视物模糊和体重明显变化；可用另一条简洁补充“无失眠，精神、饮食可，大小便无殊，体重无明显增减”等一般情况。客观查体不写入现病史；意识、精神和病容已有HIS独立字段，不补神清、精神佳、无病容等正常查体候选。negativeRecordText必须使用“无/否认/未见/不伴”的规范阴性表述，不写控制平稳、规律服药、监测正常、依从性、不良反应、药品、库存或未选慢病。候选会以AI来源标记合入可编辑现病史，不得描述成问诊已明确事实。',
        '基础查体由程序补齐。physicalExamSuggestions最多2项，只补基础库之外、与已选慢病直接相关的重点专科查体；每项包含field="physicalExam"、question、negativeRecordText、rationale、priority。不得生成测量值，不得把候选当作当前事实或用药依据。没有必要补充时返回空数组。',
        '逐行输出NDJSON，每行一个完整JSON对象，不输出markdown、解释或数组外壳。',
        `严格按${streamOrder}顺序输出。`,
        `record_core固定为{"event":"record_core","data":{}}。review_plan.data格式为{"patches":[{"id":"control-status","question":"...","description":"...","basis":"..."}]}。recommended_medicines.data为药品数组。record_extra.data包含healthEducation、recordSuggestions和physicalExamSuggestions。done.data为空对象。`,
      ].join('\n'),
    },
    {
      role: 'user',
      content: [
        `患者特征：${patientTraits}`,
        `过敏史：${getPatientContextAllergyHistory(patient) || '未记录'}`,
        `已选慢病：${baseCandidate.diagnoses.join('、')}`,
        '已可直接归属的历史处方摘要：',
        historyEvidence === '无可靠历史处方' && hasMedicationScope ? '暂无直接归属的处方；下方混合处方待归类。' : historyEvidence,
        ...(hasMedicationScope ? [
          `待归类药品：${medicationScopeContext.prompt}`,
        ] : []),
        inventoryPromptContext.prompt,
      ].join('\n'),
    },
  ];
  const llmPromptChars = messages.reduce((sum, message) => sum + message.content.length, 0);
  timing?.mark('llm_prompt_chars', llmPromptChars);
  endRequestBuild?.(llmPromptChars);

  let streamChunkCount = 0;
  let previousChunkAt: number | undefined;
  let maxChunkGapMs = 0;
  let streamMetricsRecorded = false;
  const recordStreamMetrics = () => {
    if (streamMetricsRecorded) return;
    streamMetricsRecorded = true;
    timing?.mark('llm_output_chars', rawOutput.length);
    timing?.mark('llm_stream_chunks', streamChunkCount);
    timing?.measure('llm_chunk_gap_max', maxChunkGapMs, streamChunkCount);
  };
  const endLlmStream = timing?.span('llm_stream_total');
  timing?.mark('llm_stream_started');
  try {
    await chatStream(messages, (chunk) => {
      const chunkAt = performance.now();
      if (previousChunkAt !== undefined) {
        maxChunkGapMs = Math.max(maxChunkGapMs, chunkAt - previousChunkAt);
      }
      previousChunkAt = chunkAt;
      streamChunkCount += 1;
      timing?.mark('llm_first_chunk');
      rawOutput += chunk;
      streamParser.push(chunk);
    }, undefined, undefined, undefined, {
      configProfile: 'fast',
      temperature: 0,
      traceContext: {
        scene: options?.entrySource === 'voice-transcript'
          ? 'voice-chronic-refill-record'
          : 'reception-chronic-refill-record',
        sourceModule: 'reception_risk',
        operationModule: 'reception',
        operationAction: options?.entrySource === 'voice-transcript'
          ? 'generate_voice_chronic_refill_record'
          : 'generate_chronic_refill_record',
        title: options?.entrySource === 'voice-transcript'
          ? '语音生成复诊配药病历'
          : '接诊生成复诊配药病历',
      },
    });
    streamParser.flush();
    recordStreamMetrics();
    timing?.mark('llm_stream_completed');
    endLlmStream?.();
    if (streamAccumulator.eventCount === 0 && rawOutput.trim()) {
      const parsedDraft = parseLLMJson<ChronicRefillDraft>(rawOutput);
      if (parsedDraft.medicationScope !== undefined) {
        resolvedCandidate = applyChronicRefillMedicationScope(
          baseCandidate,
          medicationScopeContext.decode(parsedDraft.medicationScope),
        );
      }
      draft = normalizeDraft(
        parsedDraft,
        resolvedCandidate,
        getResolvedAvailableMedicationNames(),
        inventoryPromptContext.byRef,
      );
      receivedRecommendedMedicines = true;
    } else {
      draft = normalizeDraft(
        streamAccumulator.draft,
        resolvedCandidate,
        getResolvedAvailableMedicationNames(),
        inventoryPromptContext.byRef,
      );
    }
  } catch (error) {
    streamParser.flush();
    recordStreamMetrics();
    timing?.mark('llm_stream_completed');
    endLlmStream?.();
    console.warn('[ChronicRefill] Streaming draft stopped, retaining available partial result', error);
    draft = normalizeDraft(
      streamAccumulator.draft,
      resolvedCandidate,
      getResolvedAvailableMedicationNames(),
      inventoryPromptContext.byRef,
    );
  }
  options?.onProgress?.('finalizing-result');
  const endFinalTreatments = timing?.span('final_inventory_treatments');
  const treatments = buildChronicRefillInventoryTreatments(
    draft.recommendedMedicines,
    inventoryContext.items,
    standardizeMedicineName,
    {
      historicalMedications: resolvedCandidate.medications,
      historicalMedicationOrders: resolvedCandidate.medicationOrders,
      prescriptionHistoryVisits: resolvedCandidate.prescriptionHistoryVisits || resolvedCandidate.chronicVisits,
    },
  );
  endFinalTreatments?.(treatments.length);
  timing?.mark('historical_medications_final', resolvedCandidate.medications.length);

  return buildChronicRefillClinicalResult(patient, resolvedCandidate, draft, treatments, options?.chronicRefillTemplateRecord);
}
