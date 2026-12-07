import type { InpatientEmrTemplateField } from '../types';

// Specialist notes (e.g. 首次病程记录、术后病程记录) have their own structure.
const dailyProgressName = /^(?:住院)?(?:中医|西医|中西医结合)?(?:(?:每日|日常)病程(?:记?录)?|病程记录)$/u;

export function isDailyProgressRecord(name: string): boolean {
  return dailyProgressName.test(name.replace(/\s+/gu, ''));
}

export function isProgressNarrativeField(field: InpatientEmrTemplateField): boolean {
  const bodyName = /^(?:日常|每日)?病程(?:记?录)?(?:正文|内容)?(?:文本)?$/u;
  return [field.id, field.name].some(label => bodyName.test(label.trim()));
}

const leadingDate = /^\s*(?:(书写时间|记录时间|书写日期|记录日期)[：:]\s*)?(\d{4})[年./-](\d{1,2})[月./-](\d{1,2})日?(?:[ T\t]*(\d{1,2})[时:：](\d{1,2})分?(?:(?:[:：](\d{2})|(\d{1,2})秒))?)?(?=$|[\s，,：:]|患者|今日|本次查房)/u;
const clinicalEvent = /突发|突变|突然|发作|新发|起病|开始|出现|发现|转为|测得|复查|给予|抢救/u;
const patientFinding = /^(?:今[日晨]|目前|自述|自诉|主诉|诉|精神|神志|意识|一般情况|饮食|睡眠|二便|生命体征|查体)/u;

function startsWithNarrative(text: string): boolean {
  return /^(?:(?:患者|病人)\s*(?:自述|自诉|主诉|诉|精神|一般情况|目前|今日)|今日(?:患者|查房)|本次查房)/u.test(text);
}

/** Resolve the subject from the current encounter. Never guess the length of a Chinese name. */
function omitOpeningPatientName(text: string, name?: string): string {
  if (!name) return text;
  const [, indent, subject] = /^(\s*)(患者|病人)?/u.exec(text)!;
  const afterSubject = text.slice(indent.length + (subject?.length ?? 0)).trimStart();
  if (!afterSubject.startsWith(name)) return text;
  const finding = afterSubject.slice(name.length).replace(/^[ \t]*[，,]?[ \t]*/u, '');
  // Require a clinical predicate after the name. This protects relatives and longer names sharing a prefix.
  return patientFinding.test(finding) ? `${indent}${subject ?? '患者'}${finding}` : text;
}

function matchingDocumentStamp(text: string, recordTime: string): RegExpExecArray | null {
  const prefix = leadingDate.exec(text);
  if (!prefix) return null;
  const [, , year, month, day, hour, minute, colonSecond, chineseSecond] = prefix;
  const date = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  if (date !== recordTime.slice(0, 10)) return null;
  if (hour && `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}` !== recordTime.slice(11, 16)) return null;
  const second = colonSecond ?? chineseSecond;
  if (second && second.padStart(2, '0') !== (recordTime.slice(17, 19) || '00')) return null;
  return prefix;
}

interface DailyProgressOpening {
  recordTime?: string;
  patientName?: string;
  doctorEdit?: string;
}

/** Project header metadata out of a generated opening while preserving the doctor's edits and timed events. */
export function formatDailyProgressOpening(text: string, { recordTime, patientName, doctorEdit }: DailyProgressOpening): string {
  if (text === doctorEdit) return text;
  const prefix = recordTime ? matchingDocumentStamp(text, recordTime) : null;
  const originalBody = prefix ? text.slice(prefix[0].length).replace(/^\s*[,，:：]?\s*/u, '') : text;
  const editPrefix = recordTime && doctorEdit ? matchingDocumentStamp(doctorEdit, recordTime) : null;
  const editBody = editPrefix ? doctorEdit!.slice(editPrefix[0].length).replace(/^\s*[,，:：]?\s*/u, '') : doctorEdit;
  const withoutName = omitOpeningPatientName(originalBody, patientName);
  const body = editBody && omitOpeningPatientName(editBody, patientName) !== editBody ? originalBody : withoutName;
  if (!prefix) return body;

  const [openingSentence] = withoutName.split(/[。；;！？!?\n]/u, 1);
  const isDateline = prefix[1] || !withoutName || (startsWithNarrative(withoutName) && !clinicalEvent.test(openingSentence));
  if (isDateline && !editPrefix) return body;
  return text.slice(0, text.length - originalBody.length) + body;
}
