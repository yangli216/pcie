export const REDACTED_PATIENT_NAME = '[姓名]';
export const ANONYMOUS_PATIENT_LABEL = '患者';

const SAFE_PATIENT_PLACEHOLDERS = new Set([
  REDACTED_PATIENT_NAME,
  '姓名',
  '[已脱敏]',
  '已脱敏',
  '已提供（已脱敏）',
  '已提供(已脱敏)',
  '患者',
  '未知',
  '未知患者',
  '未提供',
  '无',
  '匿名',
]);

const NON_NAME_CLINICAL_DESCRIPTORS = new Set([
  '男',
  '女',
  '男性',
  '女性',
  '未知',
  '未知患者',
  '患儿',
  '孕妇',
  '产妇',
  '老人',
  '老年',
  '儿童',
  '小儿',
  '成年人',
  '成人',
  '青少年',
  '婴儿',
  '新生儿',
  '已脱敏',
  '未提供',
  '患者',
]);

const STAFF_NAME_PREFIXES = [
  '医生',
  '医师',
  '药师',
  '护士',
  '管理员',
  '操作员',
  '审核员',
  '开单',
  '报告',
];

const EXPLICIT_PATIENT_NAME_LABEL = /((?:患者姓名|病人姓名|姓名)\s*[：:]\s*)([^\n\r，,;；。()（）]{1,24})/gu;
const LINE_PATIENT_PREFIX = /((?:^|[\n\r])患者\s*[：:]\s*)([\u4e00-\u9fff·]{2,8})(?=[\s，,；;（(\n\r]|$)/gu;
const JSON_PATIENT_NAME = /("(?:patientName|naPi|na_pi)"\s*:\s*")([^"\n\r]{1,24})(")/gu;

let activeOutboundPatientName = '';

export function setActiveOutboundPatientName(name: string | null | undefined): void {
  activeOutboundPatientName = typeof name === 'string' ? name.trim() : '';
}

export function clearActiveOutboundPatientName(): void {
  activeOutboundPatientName = '';
}

export function getActiveOutboundPatientName(): string {
  return activeOutboundPatientName;
}

function hasStaffPrefixBefore(text: string, startIndex: number): boolean {
  if (startIndex <= 0) return false;
  const prefix = text.slice(Math.max(0, startIndex - 6), startIndex);
  return STAFF_NAME_PREFIXES.some((staffPrefix) => prefix.endsWith(staffPrefix));
}

function isRedactablePatientName(name: string | null | undefined): name is string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (trimmed.length < 2) return false;
  return !SAFE_PATIENT_PLACEHOLDERS.has(trimmed) && !NON_NAME_CLINICAL_DESCRIPTORS.has(trimmed);
}

export function redactPatientNameInText(
  text: string,
  knownPatientName?: string | null,
): string {
  if (!text) return text;

  let result = text.replace(EXPLICIT_PATIENT_NAME_LABEL, (fullMatch, labelPart: string, rawValue: string, offset: number) => {
    const trimmedValue = rawValue.trim();
    if (labelPart.startsWith('姓名') && hasStaffPrefixBefore(text, offset)) {
      return fullMatch;
    }
    if (!trimmedValue || SAFE_PATIENT_PLACEHOLDERS.has(trimmedValue)) {
      return fullMatch;
    }
    return `${labelPart}${REDACTED_PATIENT_NAME}`;
  });

  result = result.replace(LINE_PATIENT_PREFIX, (fullMatch, labelPart: string, rawValue: string) => {
    const trimmedValue = rawValue.trim();
    if (!trimmedValue || SAFE_PATIENT_PLACEHOLDERS.has(trimmedValue) || NON_NAME_CLINICAL_DESCRIPTORS.has(trimmedValue)) {
      return fullMatch;
    }
    return `${labelPart}${REDACTED_PATIENT_NAME}`;
  });

  result = result.replace(JSON_PATIENT_NAME, (fullMatch, prefix: string, rawValue: string, suffix: string) => {
    const trimmedValue = rawValue.trim();
    if (!trimmedValue || SAFE_PATIENT_PLACEHOLDERS.has(trimmedValue) || NON_NAME_CLINICAL_DESCRIPTORS.has(trimmedValue)) {
      return fullMatch;
    }
    return `${prefix}${REDACTED_PATIENT_NAME}${suffix}`;
  });

  if (isRedactablePatientName(knownPatientName)) {
    const normalizedName = knownPatientName.trim();
    if (result.includes(normalizedName)) {
      result = result.split(normalizedName).join(REDACTED_PATIENT_NAME);
    }
  }

  return result;
}

export function redactPatientNameInMessages<T extends { content: string }>(
  messages: readonly T[],
  knownPatientName?: string | null,
): T[] {
  return messages.map((message) => ({
    ...message,
    content: redactPatientNameInText(message.content, knownPatientName),
  }));
}

export function sanitizePatientObjectForAi<T>(patient: T): T {
  if (!patient || typeof patient !== 'object' || Array.isArray(patient)) {
    return patient;
  }
  const source = patient as Record<string, unknown>;
  const copy: Record<string, unknown> = { ...source };
  for (const key of ['name', 'patientName', 'naPi', 'na_pi'] as const) {
    if (key in copy && typeof copy[key] === 'string' && copy[key].trim()) {
      copy[key] = REDACTED_PATIENT_NAME;
    }
  }
  if (copy.demographics && typeof copy.demographics === 'object' && !Array.isArray(copy.demographics)) {
    copy.demographics = sanitizePatientObjectForAi(copy.demographics);
  }
  return copy as T;
}

export function extractKnownPatientNameFromObject(patient: unknown): string {
  if (!patient || typeof patient !== 'object') return '';
  const record = patient as Record<string, unknown>;
  for (const key of ['patientName', 'naPi', 'na_pi', 'name'] as const) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  if (record.demographics && typeof record.demographics === 'object') {
    return extractKnownPatientNameFromObject(record.demographics);
  }
  return '';
}

export function redactPatientNameInUnknown<T>(
  value: T,
  knownPatientName?: string | null,
  visited = new Set<object>(),
): T {
  if (typeof value === 'string') {
    return redactPatientNameInText(value, knownPatientName) as T;
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  if (visited.has(value)) {
    return value;
  }
  visited.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactPatientNameInUnknown(item, knownPatientName, visited)) as T;
  }
  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(source)) {
    if ((key === 'name' || key === 'patientName' || key === 'naPi' || key === 'na_pi')
      && typeof entry === 'string' && entry.trim()) {
      result[key] = REDACTED_PATIENT_NAME;
      continue;
    }
    result[key] = redactPatientNameInUnknown(entry, knownPatientName, visited);
  }
  return result as T;
}
