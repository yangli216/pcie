import type {
  DiagnosisHint,
  TreatmentHint,
  VoiceExtractionResult,
  VoiceRecommendationPlan,
} from '@/prompts';
import type { ClinicalResultGenerationSection } from '@features/clinical-result';
import { repairJsonValue } from './jsonRepair';
import { verifyEventRepair } from './verifyEventRepair';

export type VoiceIntentStreamEventName = ClinicalResultGenerationSection | 'template_chapter' | 'done';

export interface VoiceIntentStreamEvent {
  event: VoiceIntentStreamEventName;
  data: unknown;
}

const EVENT_NAMES = new Set<VoiceIntentStreamEventName>([
  'record_core',
  'template_chapter',
  'history_context',
  'record_suggestions',
  'explicit_orders',
  'diagnoses',
  'recommendation_plan',
  'record_extra',
  'done',
]);

const EXPLICIT_TREATMENT_TYPE_ALIASES = new Map<string, TreatmentHint['type']>([
  ['medicine', 'medicine'],
  ['examination', 'examination'],
  ['exam', 'examination'],
  ['labTest', 'labTest'],
  ['lab_test', 'labTest'],
  ['procedure', 'procedure'],
]);

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export interface ExplicitTreatmentHintSanitization {
  hints: TreatmentHint[];
  warnings: string[];
}

/**
 * 明确医嘱属于可选高风险分区。无法确认类型或名称时宁可隔离该条，
 * 不猜测为药品/检查，也不让它取消已经可用的病例核心分区。
 */
export function sanitizeExplicitTreatmentHints(
  value: unknown,
  fieldName = 'explicitTreatmentHints',
): ExplicitTreatmentHintSanitization {
  if (typeof value === 'undefined' || value === null) {
    return { hints: [], warnings: [] };
  }
  if (!Array.isArray(value)) {
    return { hints: [], warnings: [`${fieldName} 必须是数组，已隔离该分区`] };
  }

  const hints: TreatmentHint[] = [];
  const warnings: string[] = [];
  value.forEach((item, index) => {
    if (!isObject(item)) {
      warnings.push(`${fieldName}[${index}] 必须是对象，已隔离该条医嘱`);
      return;
    }
    const rawType = typeof item.type === 'string' ? item.type.trim() : '';
    const type = EXPLICIT_TREATMENT_TYPE_ALIASES.get(rawType);
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!type) {
      warnings.push(`${fieldName}[${index}].type 不是可识别的字符串枚举，已隔离该条医嘱`);
      return;
    }
    if (!name) {
      warnings.push(`${fieldName}[${index}].name 不是非空字符串，已隔离该条医嘱`);
      return;
    }
    hints.push({
      ...item,
      type,
      name,
    } as TreatmentHint);
  });

  return { hints, warnings };
}

export function sanitizeVoiceExtractionTreatmentSections(payload: unknown): {
  payload: unknown;
  warnings: string[];
} {
  if (!isObject(payload)) {
    return { payload, warnings: [] };
  }

  if (Object.prototype.hasOwnProperty.call(payload, 'explicitTreatmentHints')) {
    const sanitized = sanitizeExplicitTreatmentHints(payload.explicitTreatmentHints);
    return {
      payload: { ...payload, explicitTreatmentHints: sanitized.hints },
      warnings: sanitized.warnings,
    };
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'treatmentHints')) {
    const sanitized = sanitizeExplicitTreatmentHints(payload.treatmentHints, 'treatmentHints');
    return {
      payload: { ...payload, treatmentHints: sanitized.hints },
      warnings: sanitized.warnings,
    };
  }

  return { payload, warnings: [] };
}

function parseEventValue(value: unknown): VoiceIntentStreamEvent[] {
  if (Array.isArray(value)) {
    return value.flatMap(parseEventValue);
  }
  if (!isObject(value)) {
    return [];
  }
  if (Array.isArray(value.events)) {
    return value.events.flatMap(parseEventValue);
  }
  if (typeof value.event !== 'string' || !EVENT_NAMES.has(value.event as VoiceIntentStreamEventName)) {
    return [];
  }
  return [{
    event: value.event as VoiceIntentStreamEventName,
    data: value.data,
  }];
}

interface CompleteJsonValue {
  candidate: string;
  endIndex: number;
}

function findCompleteJsonValue(source: string): CompleteJsonValue | null {
  const startIndex = source.search(/[\[{]/u);
  if (startIndex < 0) return null;

  const stack: string[] = [];
  let quote = '';
  let escaped = false;
  for (let index = startIndex; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        quote = '';
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '{' || char === '[') {
      stack.push(char);
      continue;
    }
    if (char !== '}' && char !== ']') continue;
    const opening = stack.pop();
    if ((opening === '{' && char !== '}') || (opening === '[' && char !== ']')) {
      return {
        candidate: source.slice(startIndex, index + 1),
        endIndex: index + 1,
      };
    }
    if (stack.length === 0) {
      return {
        candidate: source.slice(startIndex, index + 1),
        endIndex: index + 1,
      };
    }
  }
  return null;
}

export function createVoiceIntentStreamParser(onEvent: (event: VoiceIntentStreamEvent) => void) {
  let buffer = '';
  const issues: { kind: 'closed-event-wrapper' | 'repaired-event-syntax' | 'malformed-event'; raw: string }[] = [];

  function recoverEvent(raw: string): void {
    let value: unknown;
    try {
      value = repairJsonValue(raw);
    } catch {
      issues.push({ kind: 'malformed-event', raw });
      return;
    }
    if (isObject(value) && Object.keys(value).length === 2
      && Object.prototype.hasOwnProperty.call(value, 'data')
      && Object.prototype.hasOwnProperty.call(value, 'event')
      && EVENT_NAMES.has(value.event as VoiceIntentStreamEventName)) {
      const kind = verifyEventRepair(raw, value);
      if (kind) {
        issues.push({ kind, raw });
        parseEventValue(value).forEach(onEvent);
        return;
      }
    }
    issues.push({ kind: 'malformed-event', raw });
  }

  function drain(final = false): void {
    while (buffer) {
      buffer = buffer.trimStart();
      const complete = findCompleteJsonValue(buffer);
      const nextEvent = /\r?\n[ \t]*\{[ \t]*(?:"event"|'event'|event)[ \t]*:/u.exec(buffer);
      const start = buffer.search(/[\[{]/u);
      const eventEnvelope = start >= 0 && /^\{\s*(?:"event"|'event'|event)\s*:/u.test(buffer.slice(start));
      if (eventEnvelope && nextEvent && nextEvent.index > start && (!complete || nextEvent.index < complete.endIndex)) {
        const raw = buffer.slice(0, nextEvent.index);
        // A nested value can itself begin with {"event": on a new line.
        // Keep waiting while that is a possible continuation of the first frame.
        const mayBeNested = /[:,\[]\s*$/u.test(raw);
        if (!complete && mayBeNested && !final) return;
        if (!mayBeNested || !complete) {
          buffer = buffer.slice(nextEvent.index).trimStart();
          recoverEvent(raw);
          continue;
        }
      }
      if (!complete) {
        const openerIndex = buffer.search(/[\[{]/u);
        if (openerIndex > 0) buffer = buffer.slice(openerIndex);
        return;
      }
      buffer = buffer.slice(complete.endIndex);
      let value: unknown;
      try { value = JSON.parse(complete.candidate); }
      catch { recoverEvent(complete.candidate); continue; }
      // Processing/rendering failures are not JSON failures and must reach the caller.
      parseEventValue(value).forEach(onEvent);
    }
  }

  return {
    get issues() { return issues; },
    push(chunk: string): void {
      buffer += chunk;
      drain();
    },
    flush(): void {
      drain(true);
      if (buffer.search(/[\[{]/u) >= 0) recoverEvent(buffer);
      buffer = '';
    },
  };
}

export interface VoiceIntentStreamAccumulator {
  payload: VoiceExtractionResult;
  readySections: ClinicalResultGenerationSection[];
  eventCount: number;
  protocolWarnings: string[];
}

export function createVoiceIntentStreamAccumulator(): VoiceIntentStreamAccumulator {
  return {
    payload: {
      recordDraft: {
        chiefComplaint: '',
        historyOfPresentIllness: '',
        pastMedicalHistory: '',
        allergyHistory: '',
        currentMedicationHistory: '',
        personalHistory: '',
        menstrualHistory: '',
        maritalReproductiveHistory: '',
        familyHistory: '',
        physicalExam: '',
        symptoms: [],
        negativeSymptoms: [],
        treatmentPlan: '',
        healthEducation: '',
      },
      diagnosisHints: [],
      explicitTreatmentHints: [],
      error: false,
      message: '',
    },
    readySections: [],
    eventCount: 0,
    protocolWarnings: [],
  };
}

function markReady(accumulator: VoiceIntentStreamAccumulator, section: ClinicalResultGenerationSection): void {
  if (!accumulator.readySections.includes(section)) {
    accumulator.readySections.push(section);
  }
}

export function applyVoiceIntentStreamEvent(
  accumulator: VoiceIntentStreamAccumulator,
  event: VoiceIntentStreamEvent,
): void {
  accumulator.eventCount += 1;
  const recordDraft = accumulator.payload.recordDraft!;

  switch (event.event) {
    case 'template_chapter':
      if (isObject(event.data) && typeof event.data.chapterId === 'string') {
        const { chapterId, text, fieldValues } = event.data;
        if (typeof text !== 'string' && !isObject(fieldValues)) break;
        if (typeof text === 'string') {
          recordDraft.templateChapterTexts = { ...recordDraft.templateChapterTexts, [chapterId]: text };
        } else if (recordDraft.templateChapterTexts) {
          delete recordDraft.templateChapterTexts[chapterId];
        }
        recordDraft.templateChapterFieldValues = { ...recordDraft.templateChapterFieldValues,
          [chapterId]: isObject(fieldValues) ? fieldValues : {} };
      }
      break;
    case 'record_core':
    case 'history_context':
    case 'record_extra':
      if (isObject(event.data)) {
        const { templateChapterTexts, templateChapterFieldValues: _reserved, ...values } = event.data;
        Object.assign(recordDraft, values);
        if (isObject(templateChapterTexts)) {
          const texts = Object.entries(templateChapterTexts).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
          recordDraft.templateChapterTexts = { ...recordDraft.templateChapterTexts, ...Object.fromEntries(texts) };
        }
      }
      markReady(accumulator, event.event);
      break;
    case 'record_suggestions':
      accumulator.payload.recordFactSuggestions = Array.isArray(event.data)
        ? event.data as NonNullable<VoiceExtractionResult['recordFactSuggestions']>
        : [];
      markReady(accumulator, 'record_suggestions');
      break;
    case 'explicit_orders':
      {
        const sanitized = sanitizeExplicitTreatmentHints(event.data, 'explicit_orders.data');
        accumulator.payload.explicitTreatmentHints = sanitized.hints;
        accumulator.protocolWarnings.push(...sanitized.warnings);
      }
      markReady(accumulator, 'explicit_orders');
      break;
    case 'diagnoses':
      accumulator.payload.diagnosisHints = Array.isArray(event.data)
        ? event.data as DiagnosisHint[]
        : [];
      markReady(accumulator, 'diagnoses');
      break;
    case 'recommendation_plan':
      if (isObject(event.data)) {
        accumulator.payload.recommendationPlan = event.data as unknown as VoiceRecommendationPlan;
      }
      markReady(accumulator, 'recommendation_plan');
      break;
    case 'done':
      if (isObject(event.data)) {
        accumulator.payload.error = event.data.error === true;
        accumulator.payload.message = typeof event.data.message === 'string' ? event.data.message : '';
      }
      break;
  }
}
