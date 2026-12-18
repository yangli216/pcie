import { describe, expect, it } from 'vitest';
import { assessChronicRefillCandidate } from '@features/reception-risk/lib/chronicRefillAssessment';
import {
  buildVoiceRefillConditions,
  resolveVoiceChronicRefillRoute,
  screenVoiceChronicRefill,
} from './voiceChronicRefillRouting';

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

describe('buildVoiceRefillConditions', () => {
  it('keeps only single-condition direct medications that uniquely belong to one candidate', () => {
    const candidate = assessChronicRefillCandidate({
      patientId: 'patient-1',
      retrievalStatus: 'complete',
      visits: [
        {
          visitId: 'visit-shared',
          visitTime: 300,
          diagnoses: ['原发性高血压', '2型糖尿病'],
          medications: ['厄贝沙坦片', '二甲双胍片'],
        },
        {
          visitId: 'visit-bp-only',
          visitTime: 200,
          diagnoses: ['原发性高血压'],
          medications: ['苯磺酸氨氯地平片 5mg', '阿司匹林肠溶片 100mg'],
        },
        {
          visitId: 'visit-dm-only',
          visitTime: 100,
          diagnoses: ['2型糖尿病'],
          medications: ['格列齐特缓释片', '阿司匹林肠溶片(50mg)'],
        },
      ],
    });

    expect(buildVoiceRefillConditions(candidate)).toEqual([
      {
        id: '高血压',
        diagnosis: '原发性高血压',
        diagnosisGroup: '高血压',
        medications: ['苯磺酸氨氯地平片 5mg'],
      },
      {
        id: '糖尿病',
        diagnosis: '2型糖尿病',
        diagnosisGroup: '糖尿病',
        medications: ['格列齐特缓释片'],
      },
    ]);
  });

  it('omits medications for multi-condition same-visit prescriptions without attribution', () => {
    const candidate = assessChronicRefillCandidate({
      patientId: 'patient-1',
      retrievalStatus: 'complete',
      visits: [
        {
          visitId: 'visit-shared',
          visitTime: 300,
          diagnoses: ['慢性阻塞性肺疾病II级', '骨质疏松'],
          medications: ['噻托溴铵粉吸入剂', '碳酸钙D3片'],
        },
      ],
    });

    expect(buildVoiceRefillConditions(candidate)).toEqual([
      { id: '慢性阻塞性肺疾病', diagnosis: '慢性阻塞性肺疾病II级', diagnosisGroup: '慢性阻塞性肺疾病' },
      { id: '骨质疏松', diagnosis: '骨质疏松', diagnosisGroup: '骨质疏松' },
    ]);
  });

  it('returns empty conditions when history retrieval failed', () => {
    expect(buildVoiceRefillConditions({
      diagnosis: '原发性高血压',
      diagnoses: ['原发性高血压'],
      diagnosisGroups: ['高血压'],
      medications: ['苯磺酸氨氯地平片'],
      chronicVisitCount: 1,
      chronicVisits: [],
      historyRetrievalStatus: 'failed',
      diagnosisEvidenceText: '',
      medicationEvidenceText: '',
      evidenceText: '',
    })).toEqual([]);
  });
});

describe('resolveVoiceChronicRefillRoute', () => {
  it('uses only the matched conditions and deduplicates the returned IDs', () => {
    expect(resolveVoiceChronicRefillRoute('{"intent":"chronic","conditionIds":["bp","bp"]}', conditions)).toEqual({
      type: 'confirm-chronic-refill', reason: 'explicit-scope', conditionIds: ['bp'],
    });
  });

  it('continues ordinary voice for generic refills without matched candidates for both single and multiple candidates', () => {
    const response = '{"intent":"chronic","conditionIds":[]}';
    expect(resolveVoiceChronicRefillRoute(response, conditions)).toEqual({
      type: 'continue-ordinary-voice', reason: 'unmatched-candidate',
    });
    expect(resolveVoiceChronicRefillRoute(response, conditions.slice(0, 1))).toEqual({
      type: 'continue-ordinary-voice', reason: 'unmatched-candidate',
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
