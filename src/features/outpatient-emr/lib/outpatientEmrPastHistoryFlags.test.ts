// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { OutpatientEmrTemplateField } from '../types';
import { parseOutpatientEmrNarrative } from './outpatientEmrNarrative';
import { readOutpatientEmrPastHistoryFacts, resolveOutpatientEmrPastHistoryPresenceFlags } from './outpatientEmrPastHistoryFlags';

const subjects = ['类似发病史', '乙肝', '结核', '肺炎史', '哮喘史', '过敏性鼻炎史', '手术史、创伤史', '输血史', '药物过敏史'];

function flag(id: string): OutpatientEmrTemplateField {
  return {
    id, name: id, type: 'text', articleId: '既往史', articleTemplateId: 'past', articleName: '既往史',
    articleDefinitionName: '既往史', readonly: false, aiSuitable: true, baselineValue: '', baselineDictionaryValue: '',
    dictionaryItems: [{ value: '1', text: '有' }, { value: '2', text: '无' }],
    recordField: 'pastMedicalHistory', mappingSource: 'manual-override', projectionMode: null,
  };
}

const fields = subjects.map((_, index) => flag(`有无${index + 1}`));
const html = '<section data-id="past" data-article="既往史">患者以往'
  + subjects.map((subject, index) => `<span data-id="有无${index + 1}" data-type="text"></span>${subject}${index < subjects.length - 1 ? '，' : ''}`).join('')
  + '等。</section>';
const [section] = parseOutpatientEmrNarrative(html, fields);

function resolve(facts: string) {
  return resolveOutpatientEmrPastHistoryPresenceFlags({ sections: [section], fields, facts });
}

describe('past-history presence flags', () => {
  it('uses only stated facts, leaving unmentioned flags to the model and the template defaults', () => {
    expect(resolve('既往史：有药物过敏史')).toEqual({ 有无9: '有' });
    expect(resolve('既往史：有食物过敏史')).toEqual({});
    expect(resolve('')).toEqual({});
  });

  it('matches shared negation and separates neighboring positive clauses', () => {
    expect(resolve('既往史：否认乙肝、结核病史，曾行右膝置换术。有青霉素过敏史')).toEqual({
      有无2: '无', 有无3: '无', 有无7: '有', 有无9: '有',
    });
    expect(resolve('既往史：以往有类似发作史')).toEqual({ 有无1: '有' });
  });

  it('does not turn conflicts, uncertainty, partial denials or relatives’ history into a patient fact', () => {
    expect(resolve('无乙肝史。既往确诊乙肝。结核病史不详。否认外伤。母亲有哮喘史。')).toEqual({
      有无2: '', 有无3: '', 有无5: '', 有无7: '',
    });
    expect(resolve('过敏史：磺胺过敏')).toEqual({ 有无9: '有' });
  });

  it('reads history evidence from sections, the compatibility record and labelled allergy lines only', () => {
    expect(readOutpatientEmrPastHistoryFacts({
      recordText: '现病史：患者发热2天。\n过敏史：磺胺过敏',
      sections: { pastMedicalHistory: '既往史：无结核史', historyOfPresentIllness: '咳嗽' },
    })).toBe('既往史：无结核史\n过敏史：磺胺过敏');
    expect(readOutpatientEmrPastHistoryFacts({ compatibilityRecord: { pastMedicalHistory: '有高血压病史' }, chiefComplaint: '肺炎' }))
      .toBe('有高血压病史');
  });
});
