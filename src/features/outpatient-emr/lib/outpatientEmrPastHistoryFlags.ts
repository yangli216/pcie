import type { OutpatientEmrTemplateField } from '../types';
import { outpatientEmrPresenceFlagSubjects, type OutpatientEmrNarrativeSection } from './outpatientEmrNarrative';
import { resolveFlagPolarity } from './outpatientEmrFieldConsistency';
import { isOutpatientEmrPastHistoryPresenceFlag } from './outpatientEmrPromptGenerator';

// [subject stated after the flag in the HIS template, history fact that states it positively]
const SUBJECT_FACT_RULES: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/类似/u, /类似(?:发病|发作|症状)|同样[的]?[^，,]{0,6}(?:发病|发作)/u],
  [/乙肝/u, /乙肝|乙型肝炎/u],
  [/结核/u, /结核/u],
  [/肺炎/u, /肺炎/u],
  [/哮喘/u, /哮喘/u],
  [/鼻炎/u, /过敏性鼻炎|变应性鼻炎/u],
  [/手术/u, /手术|(?:(?:左|右|双侧)?(?:髋|膝)(?:关节)?置换术)|置换术|切除术/u],
  [/创伤|外伤/u, /创伤|外伤|骨折/u],
  [/输血/u, /输血/u],
  [/高血压/u, /高血压/u],
  [/糖尿病/u, /糖尿病/u],
  [/冠心|冠状动脉/u, /冠心病|冠状动脉(?:粥样硬化|硬化)/u],
  [/脑血管|脑卒中|中风/u, /脑梗|脑卒中|中风|脑血管/u],
  [/药物过敏|药敏/u, /(?:药物|药品|抗生素|青霉素|头孢|磺胺|阿司匹林|解热镇痛|退烧|止痛药)[^，,。；;]{0,6}过敏/u],
];
const HISTORY_LABEL = /^(?:既往(?:病)?史|(?:药物)?过敏史)\s*[：:]\s*/u;
const HISTORY_SUBJECT = /^(?:患者(?:本人)?|其|既往|以往|过去)+\s*/u;
const UNCERTAIN = /不详|不清|不明|未知|可疑|待核实|待确认|未(?:询问|提及|记录|明确)|不确定|可能|疑似|考虑|排除|是否|有无|[？?]/u;
const OTHER_SUBJECT = /家族|家属|(?:祖|外祖)?[父母][亲母]?|兄弟|姐妹|子女|配偶/u;
const DENIAL_PREFIX = /^(?:否认有?|无|没有|不存在|未曾|未患)(?:[^有无]+[、及和与])?$/u;
const POSITIVE_PREFIX = /^(?:有|患有|患|存在|确诊|曾(?:经)?(?:有|患|行|做过|接受|确诊)?|做过|接受过)$/u;
const NAMED_DRUG_ALLERGY = /^(?:抗生素|青霉素|头孢|磺胺|阿司匹林|解热镇痛|退烧|止痛药)/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** History evidence only: diagnoses, differentials and the present illness never state a past-history flag. */
export function readOutpatientEmrPastHistoryFacts(recordContext: Record<string, unknown>): string {
  const sections = isRecord(recordContext.sections) ? recordContext.sections : {};
  const compatibility = isRecord(recordContext.compatibilityRecord) ? recordContext.compatibilityRecord : {};
  const labelled = typeof recordContext.recordText === 'string'
    ? recordContext.recordText.split('\n').filter(line => HISTORY_LABEL.test(line.trim()))
    : [];
  return [...new Set([
    sections.pastMedicalHistory, compatibility.pastMedicalHistory,
    sections.allergyHistory, compatibility.allergyHistory, ...labelled,
  ].filter((value): value is string => typeof value === 'string'))].join('\n');
}

type Mention = 'positive' | 'negative' | 'uncertain';

function readMention(clause: string, term: RegExp): Mention | undefined {
  const text = clause.replace(HISTORY_LABEL, '').replace(HISTORY_SUBJECT, '');
  const match = term.exec(text);
  if (!match) return;
  if (OTHER_SUBJECT.test(text) || UNCERTAIN.test(text)) return 'uncertain';
  const prefix = text.slice(0, match.index).trim();
  const suffix = text.slice(match.index + match[0].length).trim();
  if (DENIAL_PREFIX.test(prefix) || /^(?:史)?\s*[：:]?\s*(?:无|否认|阴性)$/u.test(suffix)) return 'negative';
  if (POSITIVE_PREFIX.test(prefix) || (!prefix && NAMED_DRUG_ALLERGY.test(match[0]))) return 'positive';
  return 'uncertain';
}

function resolveSubjectPolarity(subject: string, clauses: readonly string[]): Mention | undefined {
  const terms = SUBJECT_FACT_RULES.filter(([pattern]) => pattern.test(subject));
  const findings = terms.map(([, term]) => {
    const mentions = new Set(clauses.flatMap(clause => readMention(clause, term) ?? []));
    if (mentions.size > 1) return 'uncertain';
    return [...mentions][0];
  });
  if (!findings.some(Boolean)) return;
  if (findings.includes('uncertain')) return 'uncertain';
  if (findings.includes('positive')) return 'positive';
  return findings.every(finding => finding === 'negative') ? 'negative' : 'uncertain';
}

/** An omitted key means no matched evidence. An empty value keeps ambiguous evidence unresolved. */
export function resolveOutpatientEmrPastHistoryPresenceFlags(input: {
  sections: readonly OutpatientEmrNarrativeSection[];
  fields: readonly OutpatientEmrTemplateField[];
  facts: string;
}): Record<string, string> {
  const clauses = input.facts.split(/[，,。；;！!\n]+|但是|然而/u).map(clause => clause.trim()).filter(Boolean);
  if (!clauses.length) return {};
  const flags = input.fields.filter(isOutpatientEmrPastHistoryPresenceFlag);
  const subjects = outpatientEmrPresenceFlagSubjects(input.sections, new Set(flags.map(field => field.id)));
  const values: Record<string, string> = {};
  for (const flag of flags) {
    const subject = subjects.get(flag.id);
    const polarity = subject && resolveSubjectPolarity(subject, clauses);
    if (!polarity) continue;
    const matches = polarity !== 'uncertain'
      ? flag.dictionaryItems.filter(option => resolveFlagPolarity(flag, option.value) === polarity)
      : [];
    values[flag.id] = matches.length === 1 ? matches[0].text : '';
  }
  return values;
}
