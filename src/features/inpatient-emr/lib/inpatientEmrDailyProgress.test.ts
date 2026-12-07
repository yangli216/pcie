import { describe, expect, it } from 'vitest';
import { formatDailyProgressOpening } from './inpatientEmrDailyProgress';

const recordTime = '2026-12-04 16:54';
const body = '患者自述较前好转。\n既往于2026年12月2日就诊。';

describe('daily progress narrative with a separate document clock', () => {
  it.each(['2026年12月4日16时54分，', '2026-12-04 16:54\n', '2026/12/04 16:54:00，', '2026年12月4日', '记录时间：2026-12-04 16:54 '])('omits the matching writing timestamp %s and preserves the narrative', prefix => {
    expect(formatDailyProgressOpening(prefix + body, { recordTime })).toBe(body);
  });

  it.each([
    '2026年12月2日16时54分，' + body,
    '2026年12月4日08时30分，' + body,
    '2026-12-04 16:54:30，' + body,
    '2026年12月4日16时54分，复查体温。',
    '2026年12月4日16时54分，患者突发胸痛。',
    '2026年12月4日16时54分，患者精神状态突变，出现意识丧失。',
    '2026年12月4日16时54分，患者诉胸痛突然发作。',
    '2026年12月4日16时54分，本次查房发现患者突发意识障碍。',
    '2026年12月4日16时54分，患者自述开始出现胸闷。',
    '患者自述于2026年12月4日16时54分出现症状。',
    '  患者自述不适。\n今日查房。 ',
  ])('preserves clinical chronology and original formatting: %s', text => {
    expect(formatDailyProgressOpening(text, { recordTime })).toBe(text);
  });

  it('preserves the document timestamp deliberately placed first by the doctor across regeneration', () => {
    const model = '2026年12月4日16时54分，' + body;
    expect(formatDailyProgressOpening(model, { recordTime, doctorEdit: '2026-12-04 16:54，患者诉不适。' })).toBe(model);
    expect(formatDailyProgressOpening(model, { recordTime, doctorEdit: '患者诉不适。' })).toBe(body);
  });
});

const patientName = '林知夏';
const namedOpening = '患者林知夏今日精神状态平稳，主诉不适较前减轻。';
const visit = { recordTime: '2026-12-04 17:11', patientName };

it.each(['2026-12-04 17:11，', '2026年12月4日17时11分，', ''])('omits the known patient name at the opening with dateline %s', prefix => {
  expect(formatDailyProgressOpening(prefix + namedOpening, visit)).toBe('患者今日精神状态平稳，主诉不适较前减轻。');
});

it('handles a bare name, a comma after the name and a name containing punctuation literally', () => {
  expect(formatDailyProgressOpening('林知夏，今日精神状态平稳。', visit)).toBe('患者今日精神状态平稳。');
  expect(formatDailyProgressOpening('患者林(甲)自述不适。', { patientName: '林(甲)' })).toBe('患者自述不适。');
});

it('preserves nonmatching names, relatives, an explicitly timed event and intentional doctor wording', () => {
  for (const text of ['患者林知夏华今日自述不适。', '患者林知夏的母亲主诉头痛。', '患者林某今日主诉不适。']) {
    expect(formatDailyProgressOpening(text, visit)).toBe(text);
  }
  expect(formatDailyProgressOpening('2026-12-04 17:11，患者林知夏今日突发不适。', visit))
    .toBe('2026-12-04 17:11，患者今日突发不适。');
  expect(formatDailyProgressOpening('2026-12-04 17:11，' + namedOpening, { ...visit, doctorEdit: namedOpening }))
    .toBe(namedOpening);
  expect(formatDailyProgressOpening('昨日查房，' + namedOpening, visit)).toBe('昨日查房，' + namedOpening);
});
