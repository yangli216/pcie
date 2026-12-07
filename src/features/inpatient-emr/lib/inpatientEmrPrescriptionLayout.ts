import type { HisInpatientEmrContextPackage, HisInpatientOrder } from '@/services/his';
import { groupInpatientHerbalOrders } from './inpatientEmrHerbalOrders';

// Used only for matching. The returned narrative keeps the original text.
function medicineKey(value: string): string {
  return value.replace(/\s+/gu, '').replace(/（/gu, '(').replace(/）/gu, ')');
}

function orderKey(order: HisInpatientOrder): string {
  const name = String(order.name ?? '').trim();
  const dose = String(order.dose ?? '').trim();
  const unit = String(order.unit ?? '').trim();
  if (!name || !dose || !unit) return '';
  const key = medicineKey(name + dose + unit);
  const nameKey = medicineKey(name);
  // Unresolved differences between the structured order and its labels are not
  // a safe basis for changing presentation. fullText sometimes contains only the name.
  const consistent = [order.displayText, order.fullText].every(text => {
    if (!text) return true;
    if (typeof text !== 'string') return false;
    const label = medicineKey(text);
    return label === nameKey || label === key;
  });
  return consistent ? key : '';
}

const lineEndPunctuation = /[；;。，、,.：:！？!?]$/u;
const preparationOrDirections = /^(?:煎药机|机器煎药|代煎|水煎|煎服法|服法[：:]|用法[：:]|(?:共计|共|每日)?(?:\d+|[一二两三四五六七八九十百]+)剂)/u;

function addPunctuation(line: string, mark: string): string {
  const body = line.trimEnd();
  return lineEndPunctuation.test(body) ? line : body + mark + line.slice(body.length);
}

/** Match a complete prescription, consuming whole lines from its first through its last medicine. */
function lastPrescriptionLine(rows: string[][], start: number, prescription: string[]): number {
  let item = 0;
  for (let line = start; line < rows.length; line++) {
    for (const key of rows[line]) {
      if (key !== prescription[item++]) return -1;
    }
    if (item === prescription.length) return line;
  }
  return -1;
}

export function prepareInpatientPrescriptionLayout(orders: HisInpatientEmrContextPackage['orders']): (text: string) => string {
  const starts = new Map<string, string[][]>();
  for (const group of groupInpatientHerbalOrders(orders)) {
    const items = group.orders.map(orderKey);
    if (items.includes('') || new Set(items).size !== items.length) continue;
    const candidates = starts.get(items[0]) ?? [];
    candidates.push(items);
    starts.set(items[0], candidates);
  }
  return (text: string) => {
    if (!starts.size || !text.includes('\n')) return text;
    const lines = text.split('\n');
    const rows = lines.map(line => line.trim().replace(lineEndPunctuation, '').split(/[；;、，,]/u).map(medicineKey));
    const matches: Array<{ start: number; end: number }> = [];
    rows.forEach((row, start) => {
      for (const prescription of starts.get(row[0]) ?? []) {
        const end = lastPrescriptionLine(rows, start, prescription);
        if (end >= start) matches.push({ start, end });
      }
    });
    let previousEnd = -1;
    matches.forEach(({ start, end }, index) => {
      const overlaps = start <= previousEnd || (matches[index + 1]?.start ?? lines.length) <= end;
      previousEnd = Math.max(previousEnd, end);
      if (overlaps) return;
      for (let line = start; line < end; line++) lines[line] = addPunctuation(lines[line], '；');
      if (preparationOrDirections.test(lines[end + 1]?.trimStart() ?? '')) {
        lines[end] = addPunctuation(lines[end], '。');
      }
    });
    return lines.join('\n');
  };
}
