import {
  getChronicRefillConditionOptions,
  isReportFollowUpIntent,
  scopeChronicRefillCandidate,
  type ChronicRefillCandidate,
} from '@features/reception-risk/lib/chronicRefillAssessment';

export type VoiceChronicRefillRouteDecision =
  | {
      type: 'continue-ordinary-voice';
      reason: 'no-candidate' | 'no-medication-cue' | 'report-follow-up' | 'clinical-change'
        | 'not-refill-purpose' | 'uncertain' | 'unmatched-candidate'
        | 'invalid-classification' | 'classification-unavailable';
    }
  | {
      type: 'confirm-chronic-refill';
      reason: 'explicit-scope';
      conditionIds: string[];
    };

// 只用于跳过与用药无关的文本，不能判定续方。
const MEDICATION_CUE_PATTERN = /(?:药|处方|续|再(?:开|拿|配)|(?:开|拿|配)(?:点|些)|照旧|同前|按(?:上次|原来|之前))/u;
const REPORT_RESULT_PATTERN = /(?:报告|检查结果|检验结果|化验结果|影像结果|看结果|查看结果|解读结果)/u;
const CLINICAL_CHANGE_PATTERNS = [
  /(?:新发|突发|突然出现|近期出现|症状加重|病情加重|明显加重|恶化)/u,
  /(?:控制不佳|控制不好|控制不理想|控制不稳定|病情不稳定)/u,
  /(?:血压|血糖).{0,6}(?:明显升高|异常升高|很高|降不下来)/u,
];
const URGENT_TERMS = [
  '胸痛',
  '呼吸困难',
  '晕厥',
  '意识障碍',
  '偏瘫',
  '言语不清',
  '尿潴留',
  '排不出尿',
  '肉眼血尿',
  '高热',
];
const CLAUSE_BOUNDARY_PATTERN = /[，,；;。.!！？?]/u;
const NEGATION_PATTERN = /(?:无|未见|否认|没有|不伴|未出现)/u;

function normalizeText(value: string): string {
  return value.replace(/\s+/gu, '').toLowerCase();
}

function hasAffirmedTerm(text: string, term: string): boolean {
  let fromIndex = 0;
  while (fromIndex < text.length) {
    const index = text.indexOf(term, fromIndex);
    if (index < 0) return false;
    const before = text.slice(0, index);
    let clauseStart = 0;
    for (let cursor = before.length - 1; cursor >= 0; cursor -= 1) {
      if (CLAUSE_BOUNDARY_PATTERN.test(before[cursor])) {
        clauseStart = cursor + 1;
        break;
      }
    }
    if (!NEGATION_PATTERN.test(before.slice(clauseStart))) return true;
    fromIndex = index + term.length;
  }
  return false;
}

function hasClinicalChange(text: string): boolean {
  return CLINICAL_CHANGE_PATTERNS.some((pattern) => pattern.test(text))
    || URGENT_TERMS.some((term) => hasAffirmedTerm(text, term));
}

export function screenVoiceChronicRefill(
  transcript: string,
  conditions: readonly VoiceRefillCondition[],
): OrdinaryVoiceDecision | null {
  if (conditions.length === 0) {
    return { type: 'continue-ordinary-voice', reason: 'no-candidate' };
  }

  const normalizedText = normalizeText(transcript);
  if (
    REPORT_RESULT_PATTERN.test(normalizedText)
    && isReportFollowUpIntent({ chiefComplaint: transcript })
  ) {
    return { type: 'continue-ordinary-voice', reason: 'report-follow-up' };
  }
  if (hasClinicalChange(normalizedText)) {
    return { type: 'continue-ordinary-voice', reason: 'clinical-change' };
  }
  if (!MEDICATION_CUE_PATTERN.test(normalizedText)) {
    return { type: 'continue-ordinary-voice', reason: 'no-medication-cue' };
  }
  return null;
}

type OrdinaryVoiceDecision = Extract<VoiceChronicRefillRouteDecision, { type: 'continue-ordinary-voice' }>;
export interface VoiceRefillCondition {
  id: string;
  diagnosis: string;
  diagnosisGroup: string;
  /** 仅包含来自单慢病就诊且跨候选唯一归属的历史处方药名线索。 */
  medications?: string[];
}

function normalizeMedicationClueKey(value: string): string {
  return value
    .replace(/^[\s☆★*·•]+/u, '')
    .replace(/[（(][^）)]*[）)]/gu, '')
    .replace(/\d+(?:\.\d+)?\s*(?:μg|ug|mg|g|ml|片|粒|支|盒|瓶|袋)/giu, '')
    .replace(/[\s,，、;；:：\-_/]/gu, '')
    .toLowerCase();
}

/**
 * 为语音续方意图判定构建候选列表：
 * - 历史检索失败时不提供候选；
 * - 具体药名线索仅取单慢病就诊直接归属的历史处方，同诊多病就诊药品不自动归属；
 * - 同一药名若出现在多个不同慢病候选中，视为歧义药名并剔除，只保留唯一归属线索。
 */
export function buildVoiceRefillConditions(
  candidate: ChronicRefillCandidate | null | undefined,
): VoiceRefillCondition[] {
  if (!candidate || candidate.historyRetrievalStatus === 'failed') return [];
  const options = getChronicRefillConditionOptions(candidate);
  if (options.length === 0) return [];

  const rawMedicationsByCondition = options.map((option) => {
    let rawMedications: string[] = [];
    if (candidate.chronicVisits.length > 0) {
      rawMedications = scopeChronicRefillCandidate(candidate, [option.id])?.medications ?? [];
    } else if (
      options.length === 1
      && option.medicationEvidenceScope !== 'shared'
      && option.medicationEvidenceScope !== 'none'
    ) {
      rawMedications = candidate.medications ?? [];
    }
    const deduped = new Map<string, string>();
    rawMedications.forEach((name) => {
      const trimmed = name?.trim();
      const key = trimmed ? normalizeMedicationClueKey(trimmed) : '';
      if (key && !deduped.has(key)) deduped.set(key, trimmed);
    });
    return { option, deduped };
  });

  const ownerCountByMedicationKey = new Map<string, number>();
  rawMedicationsByCondition.forEach(({ deduped }) => {
    deduped.forEach((_name, key) => {
      ownerCountByMedicationKey.set(key, (ownerCountByMedicationKey.get(key) ?? 0) + 1);
    });
  });

  return rawMedicationsByCondition.map(({ option, deduped }) => {
    const uniqueMedications = Array.from(deduped.entries())
      .filter(([key]) => ownerCountByMedicationKey.get(key) === 1)
      .map(([, name]) => name);
    return {
      id: option.id,
      diagnosis: option.diagnosis,
      diagnosisGroup: option.diagnosisGroup,
      ...(uniqueMedications.length > 0 ? { medications: uniqueMedications } : {}),
    };
  });
}

export function resolveVoiceChronicRefillRoute(
  response: string | null,
  conditions: readonly VoiceRefillCondition[],
): VoiceChronicRefillRouteDecision {
  if (response === null) {
    return { type: 'continue-ordinary-voice', reason: 'classification-unavailable' };
  }
  const invalid: OrdinaryVoiceDecision = { type: 'continue-ordinary-voice', reason: 'invalid-classification' };
  let parsed: { intent?: unknown; conditionIds?: unknown } | null;
  try {
    parsed = JSON.parse(response);
  } catch {
    return invalid;
  }
  if (
    !Array.isArray(parsed?.conditionIds)
    || Object.keys(parsed).length !== 2
    || conditions.length === 0
  ) return invalid;
  const { intent, conditionIds } = parsed;
  if (intent === 'ordinary' || intent === 'uncertain') {
    if (conditionIds.length > 0) return invalid;
    return {
      type: 'continue-ordinary-voice',
      reason: intent === 'ordinary' ? 'not-refill-purpose' : 'uncertain',
    };
  }

  const allowedIds = new Set(conditions.map(({ id }) => id));
  if (intent !== 'chronic' || conditionIds.some((id) => typeof id !== 'string' || !allowedIds.has(id))) {
    return invalid;
  }
  if (conditionIds.length > 0) {
    return { type: 'confirm-chronic-refill', reason: 'explicit-scope', conditionIds: [...new Set<string>(conditionIds)] };
  }
  return { type: 'continue-ordinary-voice', reason: 'unmatched-candidate' };
}
