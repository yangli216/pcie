import { describe, expect, it, vi } from 'vitest';
import type { MedicalItem } from '@/services/medicalData';
import type { TreatmentRecommendation } from '@/types/consultation';

vi.mock('@/services/medicalData', () => ({
  medicalDataService: { getAllItems: vi.fn(() => []) },
}));

import {
  buildInstitutionAuxiliaryCatalogContext,
  findAvailableAuxiliaryCatalogItem,
  mapAuxiliaryCatalogRecommendations,
  reconcileAuxiliaryCatalogTreatments,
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
});

describe('reconciling voice results with the current PHIS catalog', () => {
  const current: MedicalItem = {
    id: 'LAB-A', code: 'CLI-NEW', idSrv: 'SRV-A', name: '合成检验（新名称）', category: '检验',
    idDeptExec: 'DEPT-NEW', jsonField: '{"idLisCategory":"LIS-NEW"}', raw: { vendorField: 'current' },
  };
  const cached: TreatmentRecommendation = {
    type: 'lab_test', name: '合成检验', reason: '合成依据', sourceType: 'inferred', selected: true,
    matchStatus: 'exact', execDept: 'DEPT-OLD', remark: '医生备注',
    matchedItem: { id: current.id, code: 'CLI-OLD', idSrv: 'SRV-A', idDeptExec: 'DEPT-OLD',
      jsonField: '{"idLisCategory":"LIS-OLD"}', raw: { __detailLoaded: true, obsolete: true } },
  };

  it('refreshes the catalog binding and defaults by stable ID and preserves the reviewed choices', () => {
    const medicine: TreatmentRecommendation = { type: 'medicine', name: '合成药物', reason: '', selected: true };
    const result = reconcileAuxiliaryCatalogTreatments([medicine, cached], [current]);
    expect(result[0]).toBe(medicine);
    expect(result[1]).toMatchObject({
      selected: true, name: current.name, originalName: cached.name, execDept: current.idDeptExec, remark: '医生备注',
      matchedItem: { id: 'LAB-A', code: current.code, jsonField: current.jsonField, raw: current.raw },
    });
    expect(result[1].matchedItem.raw).toEqual({ vendorField: 'current' });
    expect(cached.matchedItem.code).toBe('CLI-OLD');
    const [chosenDept, clearedDept] = reconcileAuxiliaryCatalogTreatments([
      { ...cached, execDept: 'DOCTOR-CHOICE' }, { ...cached, execDept: '', execDeptCleared: true },
    ], [current]);
    expect(chosenDept.execDept).toBe('DOCTOR-CHOICE');
    expect(clearedDept.execDept).toBe('');
  });

  it('never substitutes a same-name row, a billing or service code, or another category', () => {
    const candidates = [
      { ...current, id: 'OTHER-ID', name: cached.name, code: 'CLI-OLD', idSrv: 'SRV-A' },
      { ...current, category: '检查' },
    ];
    expect(findAvailableAuxiliaryCatalogItem(cached, candidates)).toBeUndefined();
    expect(reconcileAuxiliaryCatalogTreatments([cached], candidates)).toEqual([]);
    expect(findAvailableAuxiliaryCatalogItem({ ...cached, matchedItem: { code: current.id, idSrv: current.id } },
      [current])).toBeUndefined();
  });

  it('updates an exam default part and keeps a separately selected part', () => {
    const exam: MedicalItem = { ...current, category: '检查', idPart: 'PART-NEW' };
    const saved: TreatmentRecommendation = { ...cached, type: 'exam', bodySiteId: 'PART-OLD',
      matchedItem: { ...cached.matchedItem, idPart: 'PART-OLD' } };
    const [updated, chosen] = reconcileAuxiliaryCatalogTreatments([
      saved, { ...saved, bodySiteId: 'PART-CHOICE', bodySite: '医生选定部位' },
    ], [exam]);
    expect(updated.bodySiteId).toBe('PART-NEW');
    expect(chosen).toMatchObject({ bodySiteId: 'PART-CHOICE', bodySite: '医生选定部位',
      matchedItem: { idPart: 'PART-NEW' } });
  });

  it('retains the original spoken order as unmatched when its catalog row has been withdrawn', () => {
    const explicit: TreatmentRecommendation = { ...cached, sourceType: 'explicit', originalName: '验个血',
      evidenceText: '医生提出今天验个血', manualMatched: true, suggestedMatchItem: { id: 'OLDER-LAB' } };
    const [restored] = reconcileAuxiliaryCatalogTreatments([cached, explicit], []);
    expect(restored).toMatchObject({ sourceType: 'explicit', name: '验个血', evidenceText: explicit.evidenceText,
      remark: '医生备注', matchStatus: 'unmatched', manualMatched: false, selected: false, execDept: '',
      matchedItem: undefined, suggestedMatchItem: undefined });
    expect(explicit.selected).toBe(true);
  });

  it('keeps a probable spoken match available for confirmation only while its candidate is current', () => {
    const explicit: TreatmentRecommendation = { ...cached, sourceType: 'explicit', matchedItem: undefined,
      matchStatus: 'probable', suggestedMatchItem: cached.matchedItem, selected: false };
    const [restored] = reconcileAuxiliaryCatalogTreatments([explicit], [current]);
    expect(restored).toMatchObject({ selected: false, matchStatus: 'probable', matchedItem: undefined,
      suggestedMatchItem: { id: current.id, code: current.code } });
    expect(reconcileAuxiliaryCatalogTreatments([explicit], [])[0]).toMatchObject({ matchStatus: 'unmatched',
      matchedItem: undefined, suggestedMatchItem: undefined });
  });

  it('honors restricted-program eligibility and explicit doctor decisions when restoring a current item', () => {
    const restricted = { ...current, name: '合成检验（免费）', restricted: true };
    const inferred = { ...cached, name: restricted.name };
    expect(findAvailableAuxiliaryCatalogItem(inferred, [restricted])).toBeUndefined();
    expect(findAvailableAuxiliaryCatalogItem(inferred, [restricted], { includeRestricted: true })).toBe(restricted);
    expect(findAvailableAuxiliaryCatalogItem({ ...inferred, sourceType: 'explicit', originalName: '验血',
      evidenceText: '医生提出免费专项检验' }, [restricted])).toBe(restricted);
    expect(findAvailableAuxiliaryCatalogItem({ ...inferred, manualMatched: true }, [restricted])).toBe(restricted);
    expect(findAvailableAuxiliaryCatalogItem({ ...inferred, sourceType: 'explicit', originalName: '验血',
      evidenceText: '医生提出验血' }, [restricted])).toBeUndefined();
  });
});
