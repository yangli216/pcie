import { describe, expect, it, vi } from 'vitest';
import type { TreatmentRecommendation } from '@/types/consultation';

vi.mock('@/services/medicalData', () => ({
  medicalDataService: { getAllItems: vi.fn(() => []) },
}));

import {
  buildInstitutionAuxiliaryCatalogContext,
  mapAuxiliaryCatalogRecommendations,
} from './institutionAuxiliaryCatalog';

const normalize = (item: Partial<TreatmentRecommendation>) => item as TreatmentRecommendation;

describe('institutionAuxiliaryCatalog', () => {
  const context = buildInstitutionAuxiliaryCatalogContext([
    { id: 'exam-1', code: 'EX1', name: '胸部正位片', category: '检查' },
    { id: 'lab-1', code: 'LAB1', name: '血常规', category: '检验', jsonField: '{"fgCombination":true}' },
  ]);

  it('builds compact separated catalog references', () => {
    expect(context.promptContext).toContain('E001|胸部正位片');
    expect(context.promptContext).not.toContain('E001|胸部正位片|单项|通用');
    expect(context.promptContext).toContain('L001|血常规|组合');
  });

  it('reads explicit combination fields without serializing the complete vendor payload', () => {
    const toJSON = vi.fn(() => { throw new Error('raw payload must not be serialized'); });
    const rawContext = buildInstitutionAuxiliaryCatalogContext([{
      id: 'lab-raw',
      code: 'LAB-RAW',
      name: '生化项目',
      category: '检验',
      raw: { fgCombination: '1', nestedPayload: { toJSON } },
    }], ['lab_test']);

    expect(rawContext.promptContext).toContain('L001|生化项目|组合');
    expect(toJSON).not.toHaveBeenCalled();
  });

  it('accepts only valid references in the requested category', () => {
    const result = mapAuxiliaryCatalogRecommendations({
      exams: [{
        catalogRef: 'E001',
        reason: '排查肺部感染',
        goal: '明确肺部感染证据',
        goalGroup: '感染病灶评估',
        goalGroupPurpose: '定位感染病灶并评估范围',
        necessity: 'core',
      }],
      labTests: [{ catalogRef: 'E001' }, {
        catalogRef: 'L001',
        reason: '评估感染证据',
        goal: '评估感染及血细胞变化',
        goalGroup: '感染与炎症评估',
        goalGroupPurpose: '判断感染证据并评估炎症程度',
        necessity: 'supplementary',
      }],
    }, context, ['exam', 'lab_test'], normalize);

    expect(result).toHaveLength(2);
    expect(result.map((item) => item.matchedItem?.id)).toEqual(['exam-1', 'lab-1']);
    expect(result.every((item) => item.selected === false)).toBe(true);
    expect(result[0]).toMatchObject({
      goal: '明确肺部感染证据',
      goalGroup: '感染病灶评估',
      goalGroupPurpose: '定位感染病灶并评估范围',
      necessity: 'core',
    });
    expect(result[1]?.necessity).toBe('supplementary');
  });

  it('drops catalog-backed responses when clinical purpose metadata is incomplete', () => {
    const result = mapAuxiliaryCatalogRecommendations({
      exams: [{
        catalogRef: 'E001',
        reason: '排查肺部感染',
        goal: '明确肺部感染证据',
        goalGroup: '',
        goalGroupPurpose: '定位感染病灶并评估范围',
        necessity: 'core',
      }],
      labTests: [{
        catalogRef: 'L999',
        reason: '评估感染证据',
        goal: '评估感染',
        goalGroup: '感染评估',
        goalGroupPurpose: '辅助判断感染',
        necessity: 'core',
      }],
    }, context, ['exam', 'lab_test'], normalize);

    expect(result).toEqual([]);
  });

  it('places restricted free-program items behind general items and labels their eligibility constraint', () => {
    const restrictedContext = buildInstitutionAuxiliaryCatalogContext([
      { id: 'free', code: 'FREE', name: '血常规（五分类）（免费）', category: '检验', restricted: true, restrictionReason: '仅适用于特定人群' },
      { id: 'general', code: 'GENERAL', name: '血常规（五分类）', category: '检验' },
    ], ['lab_test'], { includeRestricted: true });

    expect(restrictedContext.entries.map((entry) => entry.item.id)).toEqual(['general', 'free']);
    expect(restrictedContext.promptContext).toContain('L002|血常规（五分类）（免费）|受限：仅适用于特定人群');
  });

  it('excludes restricted items from automatic recommendation unless eligibility is explicit', () => {
    const restrictedContext = buildInstitutionAuxiliaryCatalogContext([
      { id: 'free', code: 'FREE', name: '血常规（五分类）（免费）', category: '检验', restricted: true },
      { id: 'general', code: 'GENERAL', name: '血常规（五分类）', category: '检验' },
    ], ['lab_test']);

    expect(restrictedContext.entries.map((entry) => entry.item.id)).toEqual(['general']);
  });

  it('deterministically sorts catalog items and supports optional procedure catalog mapping', () => {
    const procContext = buildInstitutionAuxiliaryCatalogContext([
      { id: 'proc-2', code: 'P2', name: '雾化吸入', category: '治疗' },
      { id: 'proc-1', code: 'P1', name: '普通针刺', category: '治疗' },
      { id: 'lab-1', code: 'L1', name: '血常规', category: '检验' },
    ], ['lab_test', 'procedure']);

    expect(context.counts).toEqual({ exam: 1, labTest: 1 });
    expect(context.promptContext).not.toContain('【处置目录】');
    expect(procContext.counts).toEqual({ exam: 0, labTest: 1, procedure: 2 });
    expect(procContext.promptContext).toContain('【处置目录】');
    expect(procContext.entries.filter((e) => e.type === 'procedure').map((e) => `${e.ref}|${e.item.name}`)).toEqual([
      'P001|普通针刺',
      'P002|雾化吸入',
    ]);

    const mapped = mapAuxiliaryCatalogRecommendations({
      procedures: [{
        catalogRef: 'P001',
        goal: '缓解局部肌肉疼痛',
        goalGroup: '对症处置',
        goalGroupPurpose: '改善局部症状',
        necessity: 'core',
        reason: '结合局部疼痛体征进行对症处置',
      }],
    }, procContext, ['lab_test', 'procedure'], normalize);

    expect(mapped).toHaveLength(1);
    expect(mapped[0]).toMatchObject({ type: 'procedure', name: '普通针刺', matchedItem: { id: 'proc-1' } });
  });
});
