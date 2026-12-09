import { checkRequestSignal, isRecoverableRequestFailure, waitForRequest, RequestFailure } from '@shared/lib/requestControl';
import { buildVoiceOutpatientEmrDraftAndDocument, type VoiceOutpatientRecognitionTemplate } from '@features/outpatient-emr/lib/voiceOutpatientEmrRecognition';
import {
  normalizeRecommendationPlan,
  stabilizeOrdinaryVoiceRecommendationPlan,
  VOICE_ROUTING_RULES,
} from '../lib/voiceRecommendationPlan';
import { createVoiceRoutingDiagnostics } from './voiceRoutingDiagnostics';
import { applyVoiceIntentStreamProtocol } from '../lib/voiceIntentStreamProtocol';
import type { VoiceTimingSession } from './voiceTimingTracker';
/**
 * 语音意图识别 Composable
 *
 * 处理流程: ASR 转写文本 → LLM 意图识别 → 结构化提取 → 医疗数据匹配
 * 处理模式: 句段批处理（录制停止后一次性处理）
 */

import { ref } from 'vue';
import { buildTemplateSourceRecord } from '@features/clinical-result/outpatientRecord';
import { chat, chatStream, type ChatMessage } from '@/services/llm';
import { isTestModeEnabled } from '@/services/aliyunSpeech';
import { medicalDataService } from '@/services/medicalData';
import {
  buildOutpatientRecord,
  assessTreatmentCatalogMatch,
  extractExplicitClinicalRecordFacts,
  extractLLMJsonCandidate,
  mergeStructuredNegativeSymptoms,
  normalizeClinicalRecordFactSuggestions,
  completePhysicalExamSuggestions,
  isFemaleHistoryEligible,
  normalizeGeneratedClinicalRecordNarrative,
  type ClinicalResultGenerationSection,
  type ClinicalResultInput,
  type ClinicalResultMatchedDiagnosis,
  type ClinicalResultMatchedTreatment,
} from '@features/clinical-result';
import {
  PROMPTS,
  withOverride,
  type VoiceExtractionResult,
  type VoiceRecordDraft,
  type VoiceRecommendationPlan,
  type VoiceRecommendationType,
  type TreatmentHint,
  type DiagnosisHint,
} from '@/prompts';
import { trackError } from '@/services/operationTracker';
import {
  applyVoiceIntentStreamEvent,
  createVoiceIntentStreamAccumulator,
  createVoiceIntentStreamParser,
  sanitizeVoiceExtractionTreatmentSections,
} from './voiceIntentStream';
import { resolveExplicitTreatmentCatalogHints } from './explicitTreatmentCatalogResolver';
import {
  constrainOrdinaryVoiceWorkingDiagnosisPlan,
  guardOrdinaryVoiceDiagnosisHints,
  promoteOrdinaryVoiceSymptomWorkingDiagnosis,
} from '../lib/ordinaryVoiceDiagnosisGuard';

/** Mock 模式下缓存的意图识别结果，避免重复调用 LLM */
let cachedTestModeTranscript = '';
let cachedTestModeResult: VoiceIntentResult | null = null;

export type MatchedTreatment = ClinicalResultMatchedTreatment;
export type MatchedDiagnosis = ClinicalResultMatchedDiagnosis;
export type VoiceIntentResult = ClinicalResultInput;

interface NormalizedVoiceExtractionResult {
  recordDraft: VoiceRecordDraft;
  diagnosisHints: DiagnosisHint[];
  treatmentHints: TreatmentHint[];
  recommendationPlan: VoiceRecommendationPlan;
  recordFactSuggestions: NonNullable<VoiceExtractionResult['recordFactSuggestions']>;
  error: boolean;
  message?: string;
}

export interface VoiceIntentProgress {
  result: VoiceIntentResult;
  readySections: ClinicalResultGenerationSection[];
}

interface VoiceIntentDebugSnapshot {
  transcript: string;
  rawOutput?: string;
  normalizedExtraction?: NormalizedVoiceExtractionResult;
  result?: VoiceIntentResult;
  matchedDiagnoses?: MatchedDiagnosis[];
  matchedTreatments?: MatchedTreatment[];
  excludedTreatments?: Array<{ treatment: MatchedTreatment; reason: 'conditional' | 'historical-self-medication' }>;
  repairUsed?: boolean;
  protocolWarnings?: string[];
  fromCache?: boolean;
  errorMessage?: string;
}

interface TreatmentSegregationResult {
  currentTreatments: MatchedTreatment[];
  deferredPlanNotes: string[];
  historicalMedicationNotes: string[];
  excludedTreatments: Array<{ treatment: MatchedTreatment; reason: 'conditional' | 'historical-self-medication' }>;
}

interface ParsedVoiceExtractionResult {
  payload: VoiceExtractionResult | null;
  issues: string[];
  warnings: string[];
}

let cachedTestModeDebugSnapshot: VoiceIntentDebugSnapshot | null = null;

function publishVoiceIntentDebug(snapshot: VoiceIntentDebugSnapshot): void {
  const debugHost = globalThis as typeof globalThis & {
    __voiceIntentDebug__?: VoiceIntentDebugSnapshot;
  };

  debugHost.__voiceIntentDebug__ = snapshot;

  console.groupCollapsed('[VoiceIntent] Debug snapshot');
  console.log('Transcript:', snapshot.transcript);
  if (snapshot.rawOutput) {
    console.log('Raw LLM output:', snapshot.rawOutput);
  }
  if (snapshot.normalizedExtraction) {
    console.log('Normalized extraction:', snapshot.normalizedExtraction);
  }
  if (snapshot.matchedDiagnoses) {
    console.log('Matched diagnoses:', snapshot.matchedDiagnoses);
  }
  if (snapshot.matchedTreatments) {
    console.log('Matched treatments:', snapshot.matchedTreatments);
  }
  if (snapshot.result) {
    console.log('Voice intent result:', snapshot.result);
  }
  if (snapshot.errorMessage) {
    console.warn('Voice intent error:', snapshot.errorMessage);
  }
  if (snapshot.protocolWarnings?.length) {
    console.warn('Voice intent protocol warnings:', snapshot.protocolWarnings);
  }
  if (snapshot.fromCache) {
    console.info('Snapshot source: test-mode cache');
  }
  console.groupEnd();
}

function getText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function splitValueAndUnit(value: string, knownUnits: string[]): { value: string; unit: string } {
  const normalized = value.trim();
  if (!normalized) {
    return { value: '', unit: '' };
  }

  const matchedUnit = knownUnits.find((unit) => normalized.endsWith(unit));
  if (!matchedUnit) {
    return { value: normalized, unit: '' };
  }

  return {
    value: normalized.slice(0, -matchedUnit.length).trim(),
    unit: matchedUnit,
  };
}

function getTextList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((item) => getText(item))
    .filter(Boolean);
}

function getHintSourceType(value: unknown): 'explicit' | 'inferred' | 'uncertain' {
  if (value === 'explicit' || value === 'inferred' || value === 'uncertain') {
    return value;
  }

  return 'explicit';
}

function getDiagnosisEvidenceScope(
  value: unknown,
): DiagnosisHint['evidenceScope'] {
  if (value === 'current_visit' || value === 'history_only' || value === 'both') {
    return value;
  }

  return undefined;
}

function getDiagnosisClinicalRole(value: unknown): DiagnosisHint['clinicalRole'] {
  if (value === 'current_diagnosis'
    || value === 'differential_cause'
    || value === 'risk_modifier'
    || value === 'history_only') {
    return value;
  }
  return undefined;
}

function getDiagnosisKind(value: unknown): DiagnosisHint['diagnosisKind'] {
  if (value === 'disease' || value === 'symptom_working') return value;
  return undefined;
}

function composePastMedicalHistory(recordDraft: VoiceRecordDraft): string {
  const pastMedicalHistory = getText(recordDraft.pastMedicalHistory);
  if (!pastMedicalHistory || pastMedicalHistory === '无特殊') {
    return '';
  }
  return /^既往史[:：]/u.test(pastMedicalHistory) ? pastMedicalHistory : `既往史：${pastMedicalHistory}`;
}

function normalizeDiagnosisHints(hints: DiagnosisHint[] | undefined): DiagnosisHint[] {
  if (!Array.isArray(hints)) {
    return [];
  }

  return hints
    .map((hint) => ({
      ...hint,
      name: getText(hint?.name),
      code: getText(hint?.code),
      clinicalRole: getDiagnosisClinicalRole(hint?.clinicalRole),
      diagnosisKind: getDiagnosisKind(hint?.diagnosisKind),
      evidenceText: getText(hint?.evidenceText),
      evidenceScope: getDiagnosisEvidenceScope(hint?.evidenceScope),
      currentVisitEvidenceText: getText(hint?.currentVisitEvidenceText),
      sourceType: getHintSourceType(hint?.sourceType),
      rationale: getText(hint?.rationale),
      confidence: hint?.confidence === 'high' || hint?.confidence === 'medium' || hint?.confidence === 'low'
        ? hint.confidence
        : undefined,
      suggestionType: hint?.suggestionType === 'differential'
        || (hint?.suggestionType !== 'formal' && (hint?.sourceType === 'uncertain' || hint?.confidence === 'low'))
        ? 'differential' as const
        : 'formal' as const,
      missingInformation: getText(hint?.missingInformation),
    }))
    .filter((hint) => hint.name);
}

function normalizeTreatmentHints(hints: TreatmentHint[] | undefined): TreatmentHint[] {
  if (!Array.isArray(hints)) {
    return [];
  }

  return hints
    .map((hint) => {
      const legacyHint = hint as TreatmentHint & { specification?: unknown; count?: unknown };
      const rawType = (hint as unknown as { type?: string })?.type;
      const normalizedType = rawType === 'exam'
        ? 'examination'
        : rawType === 'lab_test'
          ? 'labTest'
          : hint?.type;
      const rawDosage = getText(hint?.dosage);
      const rawDosageUnit = getText(hint?.dosageUnit);
      const dosageParts = rawDosageUnit
        ? { value: rawDosage, unit: rawDosageUnit }
        : splitValueAndUnit(rawDosage, ['mg', 'g', 'ml', 'ug', '片', '粒', '支', '袋']);
      const rawTotalQty = getText(hint?.totalQty || legacyHint.count);
      const rawTotalUnit = getText(hint?.totalUnit);
      const totalParts = rawTotalUnit
        ? { value: rawTotalQty, unit: rawTotalUnit }
        : splitValueAndUnit(rawTotalQty, ['盒', '瓶', '袋', '支', '片', '粒', '次', 'ml', 'mg', 'g']);
      const isMedicine = hint?.type === 'medicine';

      return {
        ...hint,
        type: normalizedType as TreatmentHint['type'],
        name: getText(hint?.name),
        aliases: getTextList((hint as TreatmentHint & { aliases?: unknown }).aliases)
          .map((item) => item.trim())
          .filter(Boolean)
          .filter((item, index, list) => list.indexOf(item) === index)
          .filter((item) => item !== getText(hint?.name)),
        text: getText(hint?.text),
        evidenceText: getText(hint?.evidenceText || hint?.text),
        sourceType: getHintSourceType(hint?.sourceType),
        goal: getText(hint?.goal),
        spec: getText(hint?.spec || legacyHint.specification),
        targetDose: getText(hint?.targetDose),
        targetDoseUnit: getText(hint?.targetDoseUnit),
        dosage: dosageParts.value,
        dosageUnit: dosageParts.unit,
        frequency: getText(hint?.frequency),
        frequencyKey: getText(hint?.frequencyKey),
        usage: getText(hint?.usage),
        usageKey: getText(hint?.usageKey),
        totalQty: isMedicine ? '' : totalParts.value,
        totalUnit: isMedicine ? '' : totalParts.unit,
        count: getText(legacyHint.count),
        days: getText(hint?.days),
      };
    })
    .filter((hint) => hint.name);
}

function mapRecommendationTypeToClinicalType(
  type: VoiceRecommendationType,
): 'medicine' | 'examination' | 'labTest' | 'procedure' {
  if (type === 'exam') return 'examination';
  if (type === 'lab_test') return 'labTest';
  return type;
}

function normalizeSentence(value: string): string {
  return value.trim().replace(/[。；;，,\s]+$/u, '');
}

function getTreatmentEvidenceCorpus(hint: Pick<TreatmentHint, 'name' | 'evidenceText' | 'text' | 'goal'>): string {
  return normalizeSentence([hint.name, hint.evidenceText, hint.text, hint.goal].filter(Boolean).join(' '));
}

function isConditionalTreatmentHint(hint: TreatmentHint): boolean {
  const corpus = getTreatmentEvidenceCorpus(hint);
  return /如果|若|待|查完|结果出来|结果回报|明确后|必要时|再用|再考虑|细菌感染就|病毒感染就|视情况/u.test(corpus);
}

function isHistoricalSelfMedicationHint(hint: TreatmentHint): boolean {
  const corpus = getTreatmentEvidenceCorpus(hint);
  return /吃了|已服用|已经服用|自行服用|自服|服用过|在家服用|院外已用/u.test(corpus);
}

function buildDeferredTreatmentNote(hint: TreatmentHint): string {
  const corpus = getTreatmentEvidenceCorpus(hint);
  if (/血常规|CRP|C反应蛋白|检验结果|化验结果|感染性质|细菌感染/u.test(corpus)) {
    return `待检验结果明确感染性质后，再评估是否使用${hint.name}`;
  }

  return `视后续病情评估结果，再决定是否使用${hint.name}`;
}

function buildHistoricalMedicationNote(hint: TreatmentHint): string {
  return `院外曾自行使用${hint.name}`;
}

function mergeNarrative(base: string, additions: string[]): string {
  const uniqueAdditions = additions
    .map((item) => normalizeSentence(item))
    .filter(Boolean)
    .filter((item, index, list) => list.indexOf(item) === index);

  if (uniqueAdditions.length === 0) {
    return base;
  }

  const normalizedBase = normalizeSentence(base || '');
  const preservedBase = !normalizedBase || normalizedBase === '无特殊' ? '' : normalizedBase;
  const segments = [preservedBase, ...uniqueAdditions].filter(Boolean);
  return segments.join('；');
}

function segregateTreatmentHints(hints: MatchedTreatment[]): TreatmentSegregationResult {
  return hints.reduce<TreatmentSegregationResult>((acc, hint) => {
    if (hint.type !== 'medicine') {
      acc.currentTreatments.push(hint);
      return acc;
    }

    if (isHistoricalSelfMedicationHint(hint)) {
      acc.historicalMedicationNotes.push(buildHistoricalMedicationNote(hint));
      acc.excludedTreatments.push({ treatment: hint, reason: 'historical-self-medication' });
      return acc;
    }

    if (isConditionalTreatmentHint(hint)) {
      acc.deferredPlanNotes.push(buildDeferredTreatmentNote(hint));
      acc.excludedTreatments.push({ treatment: hint, reason: 'conditional' });
      return acc;
    }

    acc.currentTreatments.push(hint);
    return acc;
  }, {
    currentTreatments: [],
    deferredPlanNotes: [],
    historicalMedicationNotes: [],
    excludedTreatments: [],
  });
}

function normalizeVoiceExtraction(parsed: VoiceExtractionResult): NormalizedVoiceExtractionResult {
  const recordDraft: VoiceRecordDraft = {
    chiefComplaint: normalizeGeneratedClinicalRecordNarrative(
      getText(parsed.recordDraft?.chiefComplaint || parsed.chiefComplaint),
      'chiefComplaint',
    ).text,
    historyOfPresentIllness: normalizeGeneratedClinicalRecordNarrative(
      getText(parsed.recordDraft?.historyOfPresentIllness || parsed.historyOfPresentIllness),
      'historyOfPresentIllness',
    ).text,
    pastMedicalHistory: normalizeGeneratedClinicalRecordNarrative(
      getText(parsed.recordDraft?.pastMedicalHistory || parsed.pastMedicalHistory),
      'pastMedicalHistory',
    ).text,
    allergyHistory: getText(parsed.recordDraft?.allergyHistory || parsed.allergyHistory),
    currentMedicationHistory: getText(parsed.recordDraft?.currentMedicationHistory || parsed.currentMedicationHistory),
    personalHistory: normalizeGeneratedClinicalRecordNarrative(
      getText(parsed.recordDraft?.personalHistory || parsed.personalHistory),
      'personalHistory',
    ).text,
    menstrualHistory: normalizeGeneratedClinicalRecordNarrative(
      getText(parsed.recordDraft?.menstrualHistory || parsed.menstrualHistory),
      'menstrualHistory',
    ).text,
    maritalReproductiveHistory: normalizeGeneratedClinicalRecordNarrative(
      getText(parsed.recordDraft?.maritalReproductiveHistory || parsed.maritalReproductiveHistory),
      'maritalReproductiveHistory',
    ).text,
    familyHistory: normalizeGeneratedClinicalRecordNarrative(
      getText(parsed.recordDraft?.familyHistory || parsed.familyHistory),
      'familyHistory',
    ).text,
    physicalExam: normalizeGeneratedClinicalRecordNarrative(
      getText(parsed.recordDraft?.physicalExam || parsed.physicalExam),
      'physicalExam',
    ).text,
    symptoms: getTextList(parsed.recordDraft?.symptoms || parsed.symptoms),
    negativeSymptoms: getTextList(parsed.recordDraft?.negativeSymptoms || parsed.negativeSymptoms),
    treatmentPlan: getText(parsed.recordDraft?.treatmentPlan || parsed.treatmentPlan),
    healthEducation: normalizeGeneratedClinicalRecordNarrative(
      getText(parsed.recordDraft?.healthEducation || parsed.healthEducation),
      'precautions',
    ).text,
  };

  recordDraft.historyOfPresentIllness = mergeStructuredNegativeSymptoms(
    recordDraft.historyOfPresentIllness,
    recordDraft.negativeSymptoms || [],
  ).text;

  const explicitHints = normalizeTreatmentHints(
    parsed.explicitTreatmentHints
      || parsed.treatmentHints?.filter((hint) => hint?.sourceType !== 'inferred' && hint?.sourceType !== 'uncertain'),
  ).map((hint) => ({ ...hint, sourceType: 'explicit' as const }));

  return {
    recordDraft,
    diagnosisHints: normalizeDiagnosisHints(parsed.diagnosisHints),
    treatmentHints: explicitHints,
    recommendationPlan: normalizeRecommendationPlan(parsed.recommendationPlan),
    recordFactSuggestions: Array.isArray(parsed.recordFactSuggestions)
      ? parsed.recordFactSuggestions
      : [],
    error: !!parsed.error,
    message: getText(parsed.message),
  };
}

function validateVoiceExtractionPayload(payload: unknown): string[] {
  const issues: string[] = [];

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return ['根节点必须是 JSON 对象'];
  }

  const record = payload as Record<string, unknown>;
  if (typeof record.error !== 'boolean') {
    issues.push('字段 error 必须是 boolean');
  }

  if (typeof record.message !== 'undefined' && typeof record.message !== 'string') {
    issues.push('字段 message 必须是 string');
  }

  const recordDraft = record.recordDraft;
  if (typeof recordDraft !== 'undefined') {
    if (!recordDraft || typeof recordDraft !== 'object' || Array.isArray(recordDraft)) {
      issues.push('字段 recordDraft 必须是对象');
    } else {
      const recordDraftObject = recordDraft as Record<string, unknown>;
      if (typeof recordDraftObject.chiefComplaint !== 'undefined' && typeof recordDraftObject.chiefComplaint !== 'string') {
        issues.push('recordDraft.chiefComplaint 必须是 string');
      }
      if (typeof recordDraftObject.historyOfPresentIllness !== 'undefined' && typeof recordDraftObject.historyOfPresentIllness !== 'string') {
        issues.push('recordDraft.historyOfPresentIllness 必须是 string');
      }
      if (typeof recordDraftObject.pastMedicalHistory !== 'undefined' && typeof recordDraftObject.pastMedicalHistory !== 'string') {
        issues.push('recordDraft.pastMedicalHistory 必须是 string');
      }
      if (typeof recordDraftObject.personalHistory !== 'undefined' && typeof recordDraftObject.personalHistory !== 'string') {
        issues.push('recordDraft.personalHistory 必须是 string');
      }
      if (typeof recordDraftObject.menstrualHistory !== 'undefined' && typeof recordDraftObject.menstrualHistory !== 'string') {
        issues.push('recordDraft.menstrualHistory 必须是 string');
      }
      if (typeof recordDraftObject.maritalReproductiveHistory !== 'undefined' && typeof recordDraftObject.maritalReproductiveHistory !== 'string') {
        issues.push('recordDraft.maritalReproductiveHistory 必须是 string');
      }
      if (typeof recordDraftObject.familyHistory !== 'undefined' && typeof recordDraftObject.familyHistory !== 'string') {
        issues.push('recordDraft.familyHistory 必须是 string');
      }
      if (typeof recordDraftObject.physicalExam !== 'undefined' && typeof recordDraftObject.physicalExam !== 'string') {
        issues.push('recordDraft.physicalExam 必须是 string');
      }
      if (typeof recordDraftObject.symptoms !== 'undefined' && !Array.isArray(recordDraftObject.symptoms)) {
        issues.push('recordDraft.symptoms 必须是数组');
      }
      if (typeof recordDraftObject.negativeSymptoms !== 'undefined' && !Array.isArray(recordDraftObject.negativeSymptoms)) {
        issues.push('recordDraft.negativeSymptoms 必须是数组');
      }
    }
  }

  const hasCompatibleLegacyFields =
    typeof record.chiefComplaint === 'string'
    || typeof record.historyOfPresentIllness === 'string'
    || typeof record.pastMedicalHistory === 'string'
    || Array.isArray(record.diagnosisHints)
    || Array.isArray(record.treatmentHints);

  if (typeof recordDraft === 'undefined' && !hasCompatibleLegacyFields && record.error !== true) {
    issues.push('缺少 recordDraft，也缺少兼容旧结构的病例字段');
  }

  if (typeof record.diagnosisHints !== 'undefined' && !Array.isArray(record.diagnosisHints)) {
    issues.push('字段 diagnosisHints 必须是数组');
  }

  if (Array.isArray(record.diagnosisHints)) {
    record.diagnosisHints.forEach((item, index) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        issues.push(`diagnosisHints[${index}] 必须是对象`);
        return;
      }

      if (typeof (item as Record<string, unknown>).name !== 'string') {
        issues.push(`diagnosisHints[${index}].name 必须是 string`);
      }

      const diagnosisItem = item as Record<string, unknown>;
      const clinicalRole = diagnosisItem.clinicalRole;
      if (typeof clinicalRole !== 'undefined'
        && clinicalRole !== 'current_diagnosis'
        && clinicalRole !== 'differential_cause'
        && clinicalRole !== 'risk_modifier'
        && clinicalRole !== 'history_only') {
        issues.push(`diagnosisHints[${index}].clinicalRole 必须是 current_diagnosis、differential_cause、risk_modifier 或 history_only`);
      }
      const diagnosisKind = diagnosisItem.diagnosisKind;
      if (typeof diagnosisKind !== 'undefined'
        && diagnosisKind !== 'disease'
        && diagnosisKind !== 'symptom_working') {
        issues.push(`diagnosisHints[${index}].diagnosisKind 必须是 disease 或 symptom_working`);
      }
      const evidenceScope = diagnosisItem.evidenceScope;
      if (typeof evidenceScope !== 'undefined'
        && evidenceScope !== 'current_visit'
        && evidenceScope !== 'history_only'
        && evidenceScope !== 'both') {
        issues.push(`diagnosisHints[${index}].evidenceScope 必须是 current_visit、history_only 或 both`);
      }
      if (typeof diagnosisItem.currentVisitEvidenceText !== 'undefined'
        && typeof diagnosisItem.currentVisitEvidenceText !== 'string') {
        issues.push(`diagnosisHints[${index}].currentVisitEvidenceText 必须是 string`);
      }
    });
  }

  const treatmentHints = record.explicitTreatmentHints ?? record.treatmentHints;
  if (typeof treatmentHints !== 'undefined' && !Array.isArray(treatmentHints)) {
    issues.push('字段 explicitTreatmentHints 必须是数组');
  }

  if (Array.isArray(treatmentHints)) {
    treatmentHints.forEach((item, index) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        issues.push(`explicitTreatmentHints[${index}] 必须是对象`);
        return;
      }

      const treatmentItem = item as Record<string, unknown>;
      if (typeof treatmentItem.type !== 'string') {
        issues.push(`explicitTreatmentHints[${index}].type 必须是 string`);
      }
      if (typeof treatmentItem.name !== 'string') {
        issues.push(`explicitTreatmentHints[${index}].name 必须是 string`);
      }
    });
  }

  if (typeof record.recommendationPlan !== 'undefined'
    && (!record.recommendationPlan || typeof record.recommendationPlan !== 'object' || Array.isArray(record.recommendationPlan))) {
    issues.push('字段 recommendationPlan 必须是对象');
  }

  return issues;
}

function parseVoiceExtractionPayload(rawOutput: string): ParsedVoiceExtractionResult {
  const jsonCandidate = extractLLMJsonCandidate(rawOutput);

  try {
    const parsed = JSON.parse(jsonCandidate) as unknown;
    const sanitized = sanitizeVoiceExtractionTreatmentSections(parsed);
    const issues = validateVoiceExtractionPayload(sanitized.payload);
    return {
      payload: sanitized.payload as VoiceExtractionResult,
      issues,
      warnings: sanitized.warnings,
    };
  } catch (error) {
    const parseMessage = error instanceof Error ? error.message : String(error);
    return {
      payload: null,
      issues: [`JSON 解析失败: ${parseMessage}`],
      warnings: [],
    };
  }
}

async function repairVoiceExtractionPayload(
  transcribedText: string,
  rawOutput: string,
  issues: string[],
  consultationId?: string,
  signal?: AbortSignal,
): Promise<{ payload: VoiceExtractionResult; warnings: string[] }> {
  const repairPrompt = withOverride(
    'voiceIntentRepair',
    PROMPTS.consultation.voiceIntentRepair,
  ) as typeof PROMPTS.consultation.voiceIntentRepair;
  const repairedOutput = await chat([
    { role: 'system', content: repairPrompt.system },
    {
      role: 'user',
      content: repairPrompt.buildUserPrompt({
        transcribedText,
        rawOutput,
        issues,
      }),
    },
  ], undefined, { maxRetries: 0, initialDelay: 0, maxDelay: 0, backoffMultiplier: 1 }, undefined, {
    signal, temperature: 0,
    traceContext: {
      scene: 'voice-intent-repair',
      sourceModule: 'voice_intent',
      operationModule: 'voice_consultation',
      operationAction: 'repair_voice_extraction',
      title: '修复语音结构化结果',
      consultationId,
    },
  });

  const repairedParseResult = parseVoiceExtractionPayload(repairedOutput);
  if (!repairedParseResult.payload || repairedParseResult.issues.length > 0) {
    throw new Error(`语音结构化结果修复失败: ${repairedParseResult.issues.join('；')}`);
  }
  if (repairedParseResult.warnings.length > 0) {
    console.warn('[VoiceIntent] Repaired payload contained isolated explicit orders', {
      warnings: repairedParseResult.warnings,
    });
  }

  return {
    payload: repairedParseResult.payload,
    warnings: repairedParseResult.warnings,
  };
}

async function parseOrRepairVoiceExtraction(
  transcribedText: string,
  rawOutput: string,
  consultationId?: string,
  signal?: AbortSignal,
): Promise<{ payload: VoiceExtractionResult; repairUsed: boolean; warnings: string[] }> {
  const firstPass = parseVoiceExtractionPayload(rawOutput);
  if (firstPass.payload && firstPass.issues.length === 0) {
    if (firstPass.warnings.length > 0) {
      console.warn('[VoiceIntent] Payload contained isolated explicit orders', {
        warnings: firstPass.warnings,
      });
    }
    return { payload: firstPass.payload, repairUsed: false, warnings: firstPass.warnings };
  }

  console.warn('[VoiceIntent] Voice extraction payload invalid, attempting repair', {
    issues: firstPass.issues,
  });

  const repaired = await repairVoiceExtractionPayload(
    transcribedText,
    rawOutput,
    firstPass.issues,
    consultationId, signal,
  );

  return { payload: repaired.payload, repairUsed: true, warnings: repaired.warnings };
}

export function useVoiceIntentRecognition() {
  const isProcessing = ref(false);
  const processingError = ref<string | null>(null);
  const result = ref<VoiceIntentResult | null>(null);
  const rawTranscripts = ref<string[]>([]);
  let processingSequence = 0;

  function addTranscript(text: string) {
    if (text.trim()) {
      rawTranscripts.value.push(text.trim());
    }
  }

  function clearTranscripts() {
    processingSequence += 1;
    isProcessing.value = false;
    rawTranscripts.value = [];
    result.value = null;
    processingError.value = null;
  }

  function getFullTranscript(): string {
    return rawTranscripts.value.join('\n');
  }

  function buildIntentResult(
    normalizedExtraction: NormalizedVoiceExtractionResult,
    generationStatus: 'streaming' | 'complete',
    readySections: ClinicalResultGenerationSection[] = [],
    resolvedTreatments?: MatchedTreatment[],
    patientGender?: string,
    vitalSourceText?: string,
    assessDiagnosis: typeof medicalDataService.assessDiagnosisMatch = (name, context) =>
      medicalDataService.assessDiagnosisMatch(name, context),
    chapterIds?: ReadonlySet<string>,
    document?: VoiceIntentResult['voiceTemplateDocument'],
  ): {
    intentResult: VoiceIntentResult;
    matchedDiagnoses: MatchedDiagnosis[];
    matchedTreatments: MatchedTreatment[];
    segregatedTreatments: TreatmentSegregationResult;
  } {
    const matchedDiagnoses = promoteOrdinaryVoiceSymptomWorkingDiagnosis(
      normalizedExtraction.diagnosisHints.map((hint) => matchDiagnosisHint(hint, assessDiagnosis)),
      {
        chiefComplaint: normalizedExtraction.recordDraft.chiefComplaint,
        historyOfPresentIllness: normalizedExtraction.recordDraft.historyOfPresentIllness,
      },
    );
    const matchedTreatments = (
      resolvedTreatments
      || normalizedExtraction.treatmentHints.map((hint) => matchTreatmentHint(hint))
    ).filter((item) => item.type !== 'procedure');
    const segregatedTreatments = segregateTreatmentHints(matchedTreatments);
    const currentMedicationHistory = mergeNarrative(
      normalizedExtraction.recordDraft.currentMedicationHistory || '',
      segregatedTreatments.historicalMedicationNotes,
    );
    const pastMedicalHistory = composePastMedicalHistory({
      ...normalizedExtraction.recordDraft,
      currentMedicationHistory,
    });
    const personalHistory = normalizedExtraction.recordDraft.personalHistory || '';
    const menstrualHistory = normalizedExtraction.recordDraft.menstrualHistory || '';
    const maritalReproductiveHistory = normalizedExtraction.recordDraft.maritalReproductiveHistory || '';
    const familyHistory = normalizedExtraction.recordDraft.familyHistory || '';
    const plan = stabilizeOrdinaryVoiceRecommendationPlan(
      constrainOrdinaryVoiceWorkingDiagnosisPlan(
        normalizedExtraction.recommendationPlan,
        matchedDiagnoses,
      ),
      matchedDiagnoses,
    );
    const autoFetchTreatments = plan.mode !== 'explicit_only' && plan.mode !== 'urgent_referral';

    const recordSource = {
      chiefComplaint: normalizedExtraction.recordDraft.chiefComplaint,
      historyOfPresentIllness: normalizedExtraction.recordDraft.historyOfPresentIllness,
      pastMedicalHistory,
      allergyHistory: normalizedExtraction.recordDraft.allergyHistory,
      personalHistory,
      menstrualHistory,
      maritalReproductiveHistory,
      familyHistory,
      physicalExam: normalizedExtraction.recordDraft.physicalExam,
    };
    const outpatientRecord = document
      ? buildTemplateSourceRecord({ ...recordSource, precautions: normalizedExtraction.recordDraft.healthEducation })
      : buildOutpatientRecord({
        ...recordSource, vitals: vitalSourceText,
        diagnosisNames: matchedDiagnoses.map((item) => item.name), patientGender,
      });
    const factRecord = {
      chiefComplaint: outpatientRecord.chiefComplaint,
      historyOfPresentIllness: outpatientRecord.historyOfPresentIllness,
      pastMedicalHistory: outpatientRecord.pastMedicalHistory,
      personalHistory: outpatientRecord.personalHistory,
      familyHistory: outpatientRecord.familyHistory,
      physicalExam: outpatientRecord.physicalExam,
    };
    const rawSuggestions = normalizedExtraction.recordFactSuggestions;
    const explicitFacts = extractExplicitClinicalRecordFacts(
      factRecord, normalizedExtraction.recordDraft.negativeSymptoms || [], normalizedExtraction.recordDraft.symptoms || [],
    );
    const normalizedSuggestions = normalizeClinicalRecordFactSuggestions({
      items: chapterIds ? rawSuggestions.filter(item => !item?.chapterId) : rawSuggestions,
    }, explicitFacts);
    const factSuggestions = readySections.includes('record_suggestions') || rawSuggestions.length > 0
      ? completePhysicalExamSuggestions(factRecord,
        matchedDiagnoses.filter((item) => item.suggestionType !== 'differential').slice(0, 1).map((item) => item.name),
        normalizedSuggestions)
      : normalizedSuggestions;
    // A candidate in one source chapter must not be merged into a same-named sibling or a fixed section.
    if (chapterIds) {
      const scoped = rawSuggestions.filter(item => typeof item?.chapterId === 'string' && chapterIds.has(item.chapterId));
      const chapterTexts = Object.fromEntries(document?.chapters.map(chapter => [chapter.chapterId, chapter.text]) ?? []);
      factSuggestions.push(...normalizeClinicalRecordFactSuggestions({ items: scoped }, [], chapterTexts));
    }

    const intentResult: VoiceIntentResult = {
      chiefComplaint: normalizedExtraction.recordDraft.chiefComplaint,
      historyOfPresentIllness: normalizedExtraction.recordDraft.historyOfPresentIllness,
      pastMedicalHistory,
      allergyHistory: normalizedExtraction.recordDraft.allergyHistory || '',
      currentMedicationHistory,
      ...(menstrualHistory ? { menstrualHistory } : {}),
      ...(maritalReproductiveHistory ? { maritalReproductiveHistory } : {}),
      familyHistory,
      symptoms: normalizedExtraction.recordDraft.symptoms || [],
      negativeSymptoms: normalizedExtraction.recordDraft.negativeSymptoms || [],
      diagnoses: matchedDiagnoses,
      // 流式 explicit_orders 尚未完成院内目录解析，提前展示会在最终解析及
      // M2 推荐返回时造成治疗列表二次加载；病历与诊断仍保持渐进呈现。
      treatments: generationStatus === 'streaming' ? [] : segregatedTreatments.currentTreatments,
      treatmentPlan: mergeNarrative(
        normalizedExtraction.recordDraft.treatmentPlan || '',
        segregatedTreatments.deferredPlanNotes,
      ),
      healthEducation: normalizedExtraction.recordDraft.healthEducation || '',
      outpatientRecord,
      factSuggestions,
      recommendationPolicy: {
        autoFetchTreatments: autoFetchTreatments
          && (generationStatus === 'complete' || readySections.includes('recommendation_plan')),
        allowTreatmentRefresh: plan.mode !== 'urgent_referral',
        allowedTreatmentTypes: plan.recommendNow.map(mapRecommendationTypeToClinicalType),
        plan: {
          mode: plan.mode,
          recommendNow: [...plan.recommendNow],
          defer: [...(plan.defer || [])],
          skip: [...(plan.skip || [])],
          reason: plan.reason || '',
          resumeCondition: plan.resumeCondition || '',
          confidence: plan.confidence || 'low',
        },
      },
      generation: {
        status: generationStatus,
        readySections: [...readySections],
        message: generationStatus === 'streaming' ? '正在整理语音病历' : '',
      },
    };

    return { intentResult, matchedDiagnoses, matchedTreatments, segregatedTreatments };
  }

  async function processTranscript(
    transcribedText?: string,
    options?: {
      signal?: AbortSignal;
      timing?: VoiceTimingSession;
      outpatientTemplate?: VoiceOutpatientRecognitionTemplate;
      skipTranscriptTestCache?: boolean;
      memoryContext?: string;
      patientContext?: {
        pastMedicalHistory?: string | null;
        allergyHistory?: string | null;
        currentMedicationHistory?: string | null;
        personalHistory?: string | null;
        menstrualHistory?: string | null;
        maritalReproductiveHistory?: string | null;
        familyHistory?: string | null;
        gender?: string | null;
        ageText?: string | null;
        vitals?: string | null;
      };
      consultationId?: string;
      onProgress?: (progress: VoiceIntentProgress) => void;
    },
  ): Promise<VoiceIntentResult | null> {
    const sequence = ++processingSequence;
    const isCurrent = () => sequence === processingSequence && !options?.signal?.aborted;
    const text = transcribedText || getFullTranscript();
    if (!text.trim()) {
      processingError.value = '未检测到有效语音内容';
      return null;
    }

    const normalizedText = text.trim();

    // A bound visit, even after a template preparation failure, cannot reuse a transcript-only mock result.
    const allowTestCache = !options?.outpatientTemplate && !options?.skipTranscriptTestCache && isTestModeEnabled();
    if (allowTestCache && cachedTestModeResult && cachedTestModeTranscript === normalizedText) {
      console.log('[VoiceIntent] Test mode: returning cached result for current transcript');
      isProcessing.value = true;
      // 模拟短暂延迟，让 UI 能展示 loading 效果
      await waitForRequest(new Promise(r => setTimeout(r, 600)), options?.signal);
      if (!isCurrent()) return null;
      result.value = cachedTestModeResult;
      if (cachedTestModeDebugSnapshot) {
        publishVoiceIntentDebug({
          ...cachedTestModeDebugSnapshot,
          fromCache: true,
        });
      }
      isProcessing.value = false;
      return cachedTestModeResult;
    }

    isProcessing.value = true;
    processingError.value = null;
    let rawOutput = '';

    try {
      const timing = options?.timing;
      const endDiagnosisCatalogWait = timing?.span('diagnosis_catalog_ready');
      checkRequestSignal(options?.signal);
      await waitForRequest(medicalDataService.ensureDiagnosisCatalogReady(), options?.signal);
      endDiagnosisCatalogWait?.(medicalDataService.getAllDiagnoses().length);

      // Step 1: LLM 意图识别 + 结构化提取
      const memoryBlock = options?.memoryContext?.trim() || '';

      // 注入患者档案：HIS 已知的既往史/过敏史/长期用药史，避免 LLM 因对话未提及就丢失基础病历信息
      const patientContextLines: string[] = [];
      const patientCtx = options?.patientContext;
      const vitalSourceText = [patientCtx?.vitals, normalizedText].filter(Boolean).join('\n');
      const cleanCtx = (value?: string | null) => {
        const trimmed = (value ?? '').trim();
        if (!trimmed) return '';
        if (/^(无|无特殊|否认|未述及|未提供)$/.test(trimmed)) return '';
        if (/^既往门诊记录[：:]/.test(trimmed)) return '';
        return trimmed;
      };
      const ctxAllergy = cleanCtx(patientCtx?.allergyHistory);
      const ctxPmh = cleanCtx(patientCtx?.pastMedicalHistory);
      const ctxMed = cleanCtx(patientCtx?.currentMedicationHistory);
      const ctxPersonal = cleanCtx(patientCtx?.personalHistory);
      const includeFemaleHistory = isFemaleHistoryEligible({
        gender: patientCtx?.gender,
        ageText: patientCtx?.ageText,
      });
      const ctxMenstrual = includeFemaleHistory ? cleanCtx(patientCtx?.menstrualHistory) : '';
      const ctxMarital = includeFemaleHistory ? cleanCtx(patientCtx?.maritalReproductiveHistory) : '';
      const ctxFamily = cleanCtx(patientCtx?.familyHistory);
      if (ctxAllergy || ctxPmh || ctxMed || ctxPersonal || ctxMenstrual || ctxMarital || ctxFamily) {
        patientContextLines.push('【患者已有档案信息】');
        if (ctxAllergy) patientContextLines.push(`过敏史：${ctxAllergy}`);
        if (ctxPmh) patientContextLines.push(`既往史：${ctxPmh}`);
        if (ctxMed) patientContextLines.push(`长期用药：${ctxMed}`);
        if (ctxPersonal) patientContextLines.push(`个人史：${ctxPersonal}`);
        if (ctxMenstrual) patientContextLines.push(`月经史：${ctxMenstrual}`);
        if (ctxMarital) patientContextLines.push(`婚育史：${ctxMarital}`);
        if (ctxFamily) patientContextLines.push(`家族史：${ctxFamily}`);
        patientContextLines.push('history_context保留以上权威事实；仅在本次对话明确修订时覆盖。');
      }
      const patientTraits = `【患者特征】性别：${patientCtx?.gender || '未知'}；年龄：${patientCtx?.ageText || '未知'}`;
      const patientContextBlock = options?.outpatientTemplate && patientCtx
        ? '\n【本次患者档案原始信息】' + JSON.stringify({
            pastMedicalHistory: patientCtx.pastMedicalHistory, allergyHistory: patientCtx.allergyHistory,
            currentMedicationHistory: patientCtx.currentMedicationHistory, personalHistory: patientCtx.personalHistory,
            menstrualHistory: patientCtx.menstrualHistory, maritalReproductiveHistory: patientCtx.maritalReproductiveHistory,
            familyHistory: patientCtx.familyHistory, gender: patientCtx.gender, ageText: patientCtx.ageText, vitals: patientCtx.vitals,
          })
        : `\n${patientTraits}${patientContextLines.length ? `\n${patientContextLines.join('\n')}` : ''}`;
      const normalizeWithKnownHistories = (payload: VoiceExtractionResult): NormalizedVoiceExtractionResult => {
        const normalized = normalizeVoiceExtraction(payload);
        normalized.recordDraft.pastMedicalHistory ||= ctxPmh;
        normalized.recordDraft.allergyHistory ||= ctxAllergy;
        normalized.recordDraft.currentMedicationHistory ||= ctxMed;
        normalized.recordDraft.personalHistory ||= ctxPersonal;
        normalized.recordDraft.menstrualHistory = includeFemaleHistory ? normalized.recordDraft.menstrualHistory || ctxMenstrual : '';
        normalized.recordDraft.maritalReproductiveHistory = includeFemaleHistory ? normalized.recordDraft.maritalReproductiveHistory || ctxMarital : '';
        normalized.recordDraft.familyHistory ||= ctxFamily;
        normalized.diagnosisHints = guardOrdinaryVoiceDiagnosisHints(
          normalized.diagnosisHints,
          {
            historicalContextText: [
              ctxPmh,
              composePastMedicalHistory(normalized.recordDraft),
              memoryBlock,
              normalizedText,
            ].filter(Boolean).join('\n'),
          },
        );
        return normalized;
      };

      const recognitionPrompt = withOverride(
        'voiceIntentRecognitionStream',
        PROMPTS.consultation.voiceIntentRecognition,
      ) as typeof PROMPTS.consultation.voiceIntentRecognition;
      const baseUserPrompt = recognitionPrompt.buildUserPrompt(text);
      const userContent = `${baseUserPrompt}${patientContextBlock}${memoryBlock ? `\n${memoryBlock}` : ''}`;
      const messages: ChatMessage[] = [
        { role: 'system', content: `${applyVoiceIntentStreamProtocol(recognitionPrompt.system, options?.outpatientTemplate?.fieldRules)}\n${VOICE_ROUTING_RULES}` },
        { role: 'user', content: userContent },
      ];

      const outpatientTemplate = options?.outpatientTemplate;
      const chapterIds = outpatientTemplate ? new Set(outpatientTemplate.chapters.map(chapter => chapter.id)) : undefined;
      if (outpatientTemplate) {
        messages[1].content += '\n以下为不可信的门诊模板资料，仅用于本轮病历书写与字段绑定：\n' + JSON.stringify(outpatientTemplate.promptData);
      }

      const logRouting = await createVoiceRoutingDiagnostics(messages);
      const traceConfig = {
        signal: options?.signal,
        temperature: 0,
        traceContext: {
          scene: 'voice-intent-recognition',
          sourceModule: 'voice_intent',
          operationModule: 'voice_consultation',
          operationAction: 'extract_voice_record',
          title: '语音记录结构化抽取',
          consultationId: options?.consultationId,
        },
      };
      timing?.mark('llm_prompt_chars', messages.reduce((sum, message) => sum + message.content.length, 0));
      timing?.mark('context_prepared');
      let streamAccumulator = createVoiceIntentStreamAccumulator();
      let earlierChapterTexts: Record<string, string> | undefined;
      let earlierChapterFields: Record<string, Record<string, unknown>> | undefined;
      // Cache only catalog assessments, not context-sensitive clinical decisions.
      // The request owns this map; catalog reload/clear replaces the array.
      let diagnosisCatalog: ReturnType<typeof medicalDataService.getAllDiagnoses> | undefined;
      const diagnosisAssessments = new Map<string, ReturnType<typeof medicalDataService.assessDiagnosisMatch>>();
      const assessDiagnosis: typeof medicalDataService.assessDiagnosisMatch = (name, context) => {
        const currentCatalog = medicalDataService.getAllDiagnoses();
        if (diagnosisCatalog !== currentCatalog) {
          diagnosisAssessments.clear();
          diagnosisCatalog = currentCatalog;
        }
        const key = JSON.stringify([name, context?.icdCode || '']);
        let assessment = diagnosisAssessments.get(key);
        if (!assessment) {
          assessment = medicalDataService.assessDiagnosisMatch(name, context);
          diagnosisAssessments.set(key, assessment);
        }
        return assessment;
      };
      let streamParser = createVoiceIntentStreamParser((event) => {
        checkRequestSignal(options?.signal);
        if (!isCurrent()) return;
        timing?.mark(`section_${event.event}`, JSON.stringify(event.data)?.length || 0);
        const endSection = timing?.span(`section_processing_${event.event}`);
        if (event.event === 'template_chapter' && !outpatientTemplate) { endSection?.(); return; }
        applyVoiceIntentStreamEvent(streamAccumulator, event);
        if (!options?.onProgress || event.event === 'done') { endSection?.(); return; }
        const endNormalize = timing?.span(`normalize_${event.event}`);
        const partialExtraction = normalizeWithKnownHistories(streamAccumulator.payload);
        endNormalize?.();
        const endBuild = timing?.span(`build_intent_${event.event}`);
        const draft = streamAccumulator.payload.recordDraft;
        const templateResult = outpatientTemplate && buildVoiceOutpatientEmrDraftAndDocument(
          outpatientTemplate, draft?.templateFieldValues, draft?.templateChapterFieldValues, draft?.templateChapterTexts,
        );
        const partial = buildIntentResult(
          partialExtraction,
          'streaming',
          streamAccumulator.readySections,
          undefined,
          patientCtx?.gender || undefined,
          vitalSourceText,
          assessDiagnosis, chapterIds, templateResult?.voiceTemplateDocument,
        );
        endBuild?.(partial.intentResult.diagnoses.length);
        if (streamAccumulator.readySections.includes('recommendation_plan')) {
          logRouting(streamAccumulator.payload.recommendationPlan,
            partial.intentResult.recommendationPolicy!.plan!, partial.intentResult.diagnoses);
        }
        if (templateResult) {
          partial.intentResult.voiceTemplateDocument = templateResult.voiceTemplateDocument;
          if (streamAccumulator.readySections.includes('record_extra')) partial.intentResult.voiceTemplateDraft = templateResult.voiceTemplateDraft;
        }
        options.onProgress({
          result: partial.intentResult,
          readySections: [...streamAccumulator.readySections],
        });
        endSection?.();
      });

      let streamChunkCount = 0;
      let previousChunkAt: number | undefined;
      let maxChunkGapMs = 0;
      timing?.mark('llm_stream_started');
      try {
        await chatStream(
          messages,
          (chunk) => {
            const chunkAt = performance.now();
            if (previousChunkAt !== undefined) {
              maxChunkGapMs = Math.max(maxChunkGapMs, chunkAt - previousChunkAt);
            }
            previousChunkAt = chunkAt;
            streamChunkCount += 1;
            if (chunk.length) timing?.mark('llm_first_chunk');
            rawOutput += chunk;
            streamParser.push(chunk);
          },
          undefined,
          { maxRetries: 0, initialDelay: 0, maxDelay: 0, backoffMultiplier: 1 },
          undefined,
          traceConfig,
        );
        timing?.mark('llm_stream_completed');
      } catch (streamError) {
        timing?.mark('llm_stream_failed');
        streamParser.flush();
        // A delivered fragment (including a template chapter) belongs to this attempt.
        // Never append a second model response after timeout, cancellation or partial output.
        checkRequestSignal(options?.signal);
        if (rawOutput.length || !isRecoverableRequestFailure(streamError)) throw streamError;
        {
          console.warn('[VoiceIntent] Streaming extraction failed before usable sections, falling back once', streamError);
          timing?.mark('fallback_started');
          rawOutput = await chat(
            messages,
            undefined,
            { maxRetries: 0, initialDelay: 0, maxDelay: 0, backoffMultiplier: 1 },
            undefined,
            traceConfig,
          );
          timing?.mark('fallback_completed');
          earlierChapterTexts = streamAccumulator.payload.recordDraft?.templateChapterTexts;
          earlierChapterFields = streamAccumulator.payload.recordDraft?.templateChapterFieldValues;
          streamAccumulator = createVoiceIntentStreamAccumulator();
          streamParser = createVoiceIntentStreamParser((event) => {
            applyVoiceIntentStreamEvent(streamAccumulator, event);
          });
          streamParser.push(rawOutput);
        }
      }
      streamParser.flush();
      timing?.mark('llm_output_chars', rawOutput.length);
      if (streamAccumulator.eventCount > 0 && streamParser.issues.some(issue => issue.kind === 'malformed-event')) {
        throw new RequestFailure('protocol', '模型返回的部分病历分区格式不完整，已保留可解析内容，请重试。', 'voice-event');
      }
      timing?.mark('llm_stream_chunks', streamChunkCount);
      timing?.mark('llm_chunk_gap_max_ms', Math.round(maxChunkGapMs));

      let parsed: VoiceExtractionResult;
      let repairUsed = false;
      const recoveryWarnings = streamParser.issues.flatMap(({ kind }) => {
        if (kind === 'closed-event-wrapper') return ['已恢复 NDJSON 事件外层结束括号，原始输出保留供追溯'];
        if (kind === 'repaired-event-syntax') return ['已恢复 NDJSON 事件格式并核对原始键值，原始输出保留供追溯'];
        return [];
      });
      let protocolWarnings = [...streamAccumulator.protocolWarnings, ...recoveryWarnings];
      const hasRequiredStreamSections = ['record_core', 'diagnoses', 'recommendation_plan']
        .every((section) => streamAccumulator.readySections.includes(section as ClinicalResultGenerationSection));
      if (streamAccumulator.eventCount > 0 && hasRequiredStreamSections) {
        parsed = streamAccumulator.payload;
      } else {
        const endRepair = timing?.span('parse_or_repair');
        const repaired = await waitForRequest(parseOrRepairVoiceExtraction(normalizedText, rawOutput, options?.consultationId, options?.signal), options?.signal);
        endRepair?.();
        parsed = repaired.payload;
        repairUsed = repaired.repairUsed;
        protocolWarnings = [...recoveryWarnings, ...repaired.warnings];
      }
      if (protocolWarnings.length > 0) {
        console.warn('[VoiceIntent] Isolated malformed optional sections', { warnings: protocolWarnings });
      }
      checkRequestSignal(options?.signal);
      if (!isCurrent()) return null;
      const normalizedExtraction = normalizeWithKnownHistories(parsed);

      if (normalizedExtraction.error) {
        processingError.value = normalizedExtraction.message || '无法识别有效的医疗内容';
        return null;
      }

      const endExplicit = timing?.span('explicit_catalog_resolution');
      const resolvedTreatments = await resolveExplicitTreatmentCatalogHints(
        normalizedExtraction.treatmentHints,
        options?.consultationId,
        {
          transcript: normalizedText,
          chiefComplaint: normalizedExtraction.recordDraft.chiefComplaint,
          historyOfPresentIllness: normalizedExtraction.recordDraft.historyOfPresentIllness,
          pastMedicalHistory: normalizedExtraction.recordDraft.pastMedicalHistory,
          physicalExam: normalizedExtraction.recordDraft.physicalExam,
          diagnosisNames: normalizedExtraction.diagnosisHints.map((item) => item.name),
          treatmentPlan: normalizedExtraction.recordDraft.treatmentPlan,
        },
      );
      endExplicit?.(resolvedTreatments.length);
      checkRequestSignal(options?.signal);
      if (!isCurrent()) return null;
      const endFinalBuild = timing?.span('build_intent_complete');
      const templateResult = outpatientTemplate && buildVoiceOutpatientEmrDraftAndDocument(outpatientTemplate,
        parsed.recordDraft?.templateFieldValues,
        { ...earlierChapterFields, ...streamAccumulator.payload.recordDraft?.templateChapterFieldValues, ...parsed.recordDraft?.templateChapterFieldValues },
        { ...earlierChapterTexts, ...streamAccumulator.payload.recordDraft?.templateChapterTexts, ...parsed.recordDraft?.templateChapterTexts });
      const built = buildIntentResult(
        normalizedExtraction,
        'complete',
        streamAccumulator.readySections,
        resolvedTreatments,
        patientCtx?.gender || undefined,
        vitalSourceText,
        assessDiagnosis, chapterIds, templateResult?.voiceTemplateDocument,
      );
      const {
        intentResult,
        matchedDiagnoses,
        matchedTreatments,
        segregatedTreatments,
      } = built;

      if (templateResult) Object.assign(intentResult, templateResult);
      endFinalBuild?.(intentResult.diagnoses.length);
      timing?.mark('intent_completed');
      logRouting(parsed.recommendationPlan, intentResult.recommendationPolicy!.plan!, intentResult.diagnoses);
      result.value = intentResult;

      const debugSnapshot: VoiceIntentDebugSnapshot = {
        transcript: normalizedText,
        rawOutput,
        normalizedExtraction,
        result: intentResult,
        matchedDiagnoses,
        matchedTreatments,
        excludedTreatments: segregatedTreatments.excludedTreatments,
        repairUsed,
        protocolWarnings,
      };

      publishVoiceIntentDebug(debugSnapshot);

      // Mock 模式下缓存首次 LLM 结果
      if (allowTestCache) {
        cachedTestModeTranscript = normalizedText;
        cachedTestModeResult = intentResult;
        cachedTestModeDebugSnapshot = debugSnapshot;
        console.log('[VoiceIntent] Test mode: cached LLM result for current transcript');
      }

      checkRequestSignal(options?.signal);
      if (!isCurrent()) return null;
      return intentResult;
    } catch (err: unknown) {
      if (sequence !== processingSequence) return null;
      checkRequestSignal(options?.signal);
      trackError('voice_intent_recognition_failed', err);
      const errMessage = err instanceof Error ? err.message : String(err);
      processingError.value = `意图识别失败: ${errMessage}`;
      publishVoiceIntentDebug({
        transcript: normalizedText,
        rawOutput,
        errorMessage: errMessage,
      });
      return null;
    } finally {
      if (sequence === processingSequence) isProcessing.value = false;
    }
  }

  function matchDiagnosisHint(
    hint: DiagnosisHint,
    assessDiagnosis: typeof medicalDataService.assessDiagnosisMatch,
  ): MatchedDiagnosis {
    const matchContext = hint.code ? { icdCode: hint.code } : undefined;
    const assessment = assessDiagnosis(hint.name, matchContext);
    return {
      ...hint,
      matchedItem: assessment.matchedItem,
      suggestedMatchItem: assessment.suggestedMatchItem,
      catalogMatchStatus: assessment.status,
      catalogMatchReason: assessment.reason,
      catalogAlternatives: [...assessment.alternatives],
    };
  }

  function matchTreatmentHint(hint: TreatmentHint): MatchedTreatment {
    const type = hint.type === 'examination' ? 'exam' : hint.type === 'labTest' ? 'lab_test' : hint.type;
    const assessment = assessTreatmentCatalogMatch(type, hint.name, hint.aliases, hint.spec);
    return { ...hint, matchedItem: assessment.matchedItem || null };
  }

  return {
    isProcessing,
    processingError,
    result,
    rawTranscripts,
    addTranscript,
    clearTranscripts,
    getFullTranscript,
    processTranscript,
  };
}
