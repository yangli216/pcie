import { describe, expect, it } from 'vitest';
import { prepareInpatientPrescriptionLayout } from './inpatientEmrPrescriptionLayout';
import type { HisInpatientOrder } from '@/services/his';

const herbs: HisInpatientOrder[] = Array.from({ length: 15 }, (_, i) => ({
  orderId: 'SYN-ORDER', groupId: 'SYN-RX', orderType: '草药', status: '新开',
  name: `(Z)合成药${i + 1}号`, dose: String(i + 1), unit: 'g',
  fullText: `(Z)合成药${i + 1}号`, displayText: `(Z)合成药${i + 1}号 ${i + 1} g`,
}));
const preparation = { orderId: 'SYN-PREP', groupId: 'SYN-RX', orderType: '处置', status: '新开', name: '煎药机' };
const layout = prepareInpatientPrescriptionLayout({ active: [preparation, ...herbs] });
const labels = herbs.map((order, i) => `（Z）合成药${i + 1}号${order.dose}g`);
const rows = [labels.slice(0, 4), labels.slice(4, 8), labels.slice(8, 12), labels.slice(12)]
  .map(row => row.join('；'));
const intro = '本次处方如下：';
const directions = '煎药机代煎，按医嘱分服。';
const narrative = [intro, ...rows, directions].join('\n');
const punctuated = [intro, rows[0] + '；', rows[1] + '；', rows[2] + '；', rows[3] + '。', directions].join('\n');

describe('HIS-verified line endings in an existing prescription', () => {
  it('adds four missing marks while preserving all five LF, the 4/4/4/3 rows and every original character', () => {
    expect(layout(narrative)).toBe(punctuated);
    expect(layout(punctuated)).toBe(punctuated);
  });

  it('keeps existing punctuation, CRLF, trailing spaces and original ingredient separators', () => {
    const separated = rows[1].replace(/；/gu, '、');
    const lines = [rows[0] + ';  ', separated + '\t', rows[2] + '，', rows[3] + '。', '共3剂。'];
    const expected = [...lines];
    expected[1] = separated + '；\t';
    expect(layout(lines.join('\r\n'))).toBe(expected.join('\r\n'));
  });

  it('waits for a complete medicine list and a recognizable directions line in a streamed draft', () => {
    const incomplete = [intro, ...rows.slice(0, -1), labels[12], labels[13]].join('\n');
    expect(layout(incomplete)).toBe(incomplete);
    const firstLetter = [intro, ...rows, '煎'].join('\n');
    expect(layout(firstLetter)).toBe(punctuated.replace(rows[3] + '。\n' + directions, rows[3] + '\n煎'));
    expect(layout(narrative)).toBe(punctuated);
  });

  it('leaves wrong doses, partial orders, prose and unbroken lists untouched', () => {
    for (const text of [
      narrative.replace(labels[14], labels[14].replace('15g', '15mg')),
      narrative.replace(labels[7], '另一味5g'),
      narrative.replace(labels[10], labels[11]).replace(labels[9], ''),
      [intro, labels.join('；'), '另项护理医嘱。'].join('\n'),
      [intro, ...rows].join(' '),
      `先前曾用${rows[0]}\n${rows[1]}`,
    ]) expect(layout(text)).toBe(text);
  });

  it('keeps ownership, source and status boundaries even when IDs repeat', () => {
    const firstHalf = herbs.slice(0, 8);
    const secondHalf = herbs.slice(8).map(order => ({ ...order, groupId: 'SYN-OTHER' }));
    const two = prepareInpatientPrescriptionLayout({ active: [...firstHalf, ...secondHalf, preparation] });
    const text = [rows[0], rows[1], '另方如下：', rows[2], rows[3], '用法：按原方。'].join('\n');
    expect(two(text)).toBe([rows[0] + '；', rows[1], '另方如下：', rows[2] + '；', rows[3] + '。', '用法：按原方。'].join('\n'));

    const duplicate = herbs.map(order => ({ ...order, status: '停用' }));
    expect(prepareInpatientPrescriptionLayout({ active: herbs, changedNearRecordDate: duplicate })(narrative)).toBe(narrative);
    const sameDoseTwice = [...herbs, herbs[0]];
    expect(prepareInpatientPrescriptionLayout({ active: sameDoseTwice })(narrative)).toBe(narrative);
  });

  it('does not punctuate a mixture of partial prescriptions or nonherbal orders', () => {
    const mixed = herbs.map((order, index) => ({ ...order, groupId: index % 2 ? 'SYN-A' : 'SYN-B' }));
    expect(prepareInpatientPrescriptionLayout({ active: mixed })(narrative)).toBe(narrative);
    const otherOrders = herbs.map(order => ({ ...order, orderType: '处置' }));
    expect(prepareInpatientPrescriptionLayout({ active: otherOrders })(narrative)).toBe(narrative);
  });
});
