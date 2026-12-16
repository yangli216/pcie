import { describe, expect, it } from 'vitest';
import { resolveVoiceChronicRefillRoute, screenVoiceChronicRefill } from './voiceChronicRefillRouting';

const conditions = [
  { id: 'copd', diagnosis: '慢性阻塞性肺疾病II级', diagnosisGroup: '慢性阻塞性肺疾病' },
  { id: 'bp', diagnosis: '原发性高血压', diagnosisGroup: '高血压' },
];

describe('screenVoiceChronicRefill', () => {
  it.each([
    ['高血压复诊，今天带检查结果来配药', 'report-follow-up'],
    ['高血压复诊配药，最近胸痛加重', 'clinical-change'],
    ['高血压复诊配药，血压明显升高', 'clinical-change'],
    ['今天就是常规体检', 'no-medication-cue'],
  ])('keeps %s in the ordinary or report path', (transcript, reason) => {
    expect(screenVoiceChronicRefill(transcript, conditions)).toEqual({
      type: 'continue-ordinary-voice', reason,
    });
  });

  it('does not classify without a candidate', () => {
    expect(screenVoiceChronicRefill('慢阻肺的药续一下', [])).toMatchObject({ reason: 'no-candidate' });
  });

  it.each([
    '慢阻肺的药续一下',
    '慢性阻塞性肺疾病复诊配药，无胸痛、呼吸困难',
    '医生：要开什么？患者：血压药，再开点。',
    '以前那个每天用的，吃完了，还照旧。',
    '鼻腔内侧肿痛一个月，来院配药，既往有其他病。',
    '今天来复诊配药',
    '别续方，我本次只是鼻子疼想配点药。',
  ])('leaves %s to semantic classification without assuming refill', (transcript) => {
    expect(screenVoiceChronicRefill(transcript, conditions)).toBeNull();
  });
});

describe('resolveVoiceChronicRefillRoute', () => {
  it('uses only the matched conditions and deduplicates the returned IDs', () => {
    expect(resolveVoiceChronicRefillRoute('{"intent":"chronic","conditionIds":["bp","bp"]}', conditions)).toEqual({
      type: 'confirm-chronic-refill', reason: 'explicit-scope', conditionIds: ['bp'],
    });
  });

  it('uses the existing scope picker for explicit generic refills with multiple candidates', () => {
    const response = '{"intent":"chronic","conditionIds":[]}';
    expect(resolveVoiceChronicRefillRoute(response, conditions)).toMatchObject({
      type: 'select-chronic-refill-scope',
    });
    expect(resolveVoiceChronicRefillRoute(response, conditions.slice(0, 1))).toEqual({
      type: 'confirm-chronic-refill', reason: 'single-candidate', conditionIds: ['copd'],
    });
    expect(resolveVoiceChronicRefillRoute(response, [])).toMatchObject({ type: 'continue-ordinary-voice' });
  });

  it.each([
    ['{"intent":"ordinary","conditionIds":[]}', 'not-refill-purpose'],
    ['{"intent":"uncertain","conditionIds":[]}', 'uncertain'],
    ['{"intent":"chronic","conditionIds":["bp","foreign"]}', 'invalid-classification'],
    ['{"intent":"chronic"}', 'invalid-classification'],
    ['{"intent":"chronic","conditionIds":[1]}', 'invalid-classification'],
    ['{"intent":"ordinary","conditionIds":["bp"]}', 'invalid-classification'],
    ['unexpected text', 'invalid-classification'],
    [null, 'classification-unavailable'],
  ])('falls through to ordinary voice when classifier returns %s', (response, reason) => {
    expect(resolveVoiceChronicRefillRoute(response, conditions)).toEqual({
      type: 'continue-ordinary-voice', reason,
    });
  });
});
