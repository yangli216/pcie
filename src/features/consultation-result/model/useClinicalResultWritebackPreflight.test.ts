import { ref } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import type { Diagnosis, TreatmentRecommendation } from '@/types/consultation';
import type { MedicalItem } from '@/services/medicalData';
import { useClinicalResultWritebackPreflight, type ClinicalResultWritebackPreflightOptions } from './useClinicalResultWritebackPreflight';

function createPreflight(overrides: Partial<ClinicalResultWritebackPreflightOptions> = {}) {
  const notify = vi.fn();
  const diagnoses = ref<Diagnosis[]>([{
    name: '未匹配诊断',
    code: '',
    rate: '80%',
    rationale: '测试',
  }]);
  const treatments = ref<TreatmentRecommendation[]>([]);
  const preflight = useClinicalResultWritebackPreflight({
    selectedDiagnoses: diagnoses,
    treatments,
    ensureMedicineSelectable: vi.fn(async () => true),
    checkMedicineInventoryEnough: vi.fn(async () => true),
    hydrateMedicalItemDetail: vi.fn(async () => undefined),
    hasRequiredPharmacy: vi.fn(() => true),
    hasRequiredExecDept: vi.fn(() => true),
    hasRequiredBodySite: vi.fn(() => true),
    openPharmacySelector: vi.fn(),
    openExecDeptSelector: vi.fn(),
    openBodySiteSelector: vi.fn(),
    notify,
    ...overrides,
  });
  return { preflight, notify };
}

describe('useClinicalResultWritebackPreflight partial scope', () => {
  it('does not validate diagnosis when diagnosis is outside the writeback scope', async () => {
    const { preflight, notify } = createPreflight();

    const result = await preflight.run({ includeDiagnosis: false, treatments: [] });

    expect(result).toEqual({ ready: true, selected: [] });
    expect(notify).not.toHaveBeenCalled();
  });

  it('keeps the standard diagnosis gate when diagnosis is selected', async () => {
    const { preflight, notify } = createPreflight();

    const result = await preflight.run({ includeDiagnosis: true, treatments: [] });

    expect(result.ready).toBe(false);
    expect(notify).toHaveBeenCalledWith(
      '未匹配诊断 未匹配标准诊断库，请先切换为标准诊断后再回写',
      'warning',
    );
  });
});

describe('voice writeback with the current exam and lab catalog', () => {
  const lab: MedicalItem = {
    id: 'SYN-LAB', name: '合成检验', category: '检验', code: 'SYN-ORDER', idDeptExec: 'SYN-DEPT',
    jsonField: '{"idLisCategory":"SYN-NEW"}', raw: { idCli: 'SYN-NEW-CLI', vendor: '本次原始值' },
  };
  function order(): TreatmentRecommendation {
    return {
      type: 'lab_test', name: lab.name, reason: '合成验证', selected: true, sourceType: 'inferred', insuranceType: '医保使用',
      matchedItem: { ...lab, jsonField: '{"idLisCategory":"SYN-OLD"}', idDeptExec: 'SYN-OLD-DEPT', raw: { oldOnly: true } },
      execDept: 'SYN-OLD-DEPT',
    };
  }

  it.each([
    ['撤销', []],
    ['同名不同 ID', [{ ...lab, id: 'SYN-OTHER' }]],
    ['同 ID 不同类别', [{ ...lab, category: '检查' }]],
    ['普通就诊的受限项目', [{ ...lab, restricted: true }]],
  ] as const)('blocks the batch before detail hydration when a selected item is unavailable (%s)', async (_, catalog) => {
    const hydrateMedicalItemDetail = vi.fn();
    const { preflight } = createPreflight({ hydrateMedicalItemDetail });
    const card = order();
    const result = await preflight.run({ treatments: [card], includeDiagnosis: false, getAvailableExamLabItems: async () => catalog });
    expect(result.ready).toBe(false);
    expect(result.selected).toEqual([]);
    expect(hydrateMedicalItemDetail).not.toHaveBeenCalled();
  });

  it('uses the latest binding throughout the payload checks and leaves the card isolated from detail updates', async () => {
    const card = order();
    const hydrateMedicalItemDetail = vi.fn(async (rec: TreatmentRecommendation) => {
      expect(rec.matchedItem.jsonField).toBe(lab.jsonField);
      rec.matchedItem = { ...rec.matchedItem, raw: { idCli: 'STALE-DETAIL', detailExtra: '保留详情' } };
      return true;
    });
    const { preflight } = createPreflight({ hydrateMedicalItemDetail });
    const result = await preflight.run({ includeDiagnosis: false, treatments: [card], getAvailableExamLabItems: async () => [lab] });
    expect(result.ready).toBe(true);
    expect(result.selected[0]).not.toBe(card);
    expect(result.selected[0]).toMatchObject({ execDept: lab.idDeptExec, matchedItem: {
      jsonField: lab.jsonField, raw: { ...lab.raw, detailExtra: '保留详情' },
    } });
    expect(result.selected[0].matchedItem.raw).not.toHaveProperty('oldOnly');
    expect(card.matchedItem.raw).toEqual({ oldOnly: true });
  });

  it('can use a confirmed current order with complete fields when detail is unavailable, and keeps the lab data requirement', async () => {
    const { preflight, notify } = createPreflight({ hydrateMedicalItemDetail: async () => false });
    const submit = (item: MedicalItem) => preflight.run({ includeDiagnosis: false, treatments: [order()], getAvailableExamLabItems: async () => [item] });
    expect((await submit(lab)).ready).toBe(true);
    expect((await submit({ ...lab, jsonField: '' })).ready).toBe(false);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('检验附加信息'), 'warning');
  });

  it('preserves selections after an unsuccessful lookup and skips the lookup for a record-only or medicine-only submission', async () => {
    const { preflight, notify } = createPreflight();
    const card = order();
    const getAvailableExamLabItems = vi.fn().mockRejectedValue(new Error('合成目录不可用'));
    const input = { includeDiagnosis: false, getAvailableExamLabItems };
    const failed = await preflight.run({ ...input, treatments: [card] });
    expect(failed.ready).toBe(false);
    expect(card.selected).toBe(true);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('重试'), 'warning');
    expect((await preflight.run({ ...input, treatments: [] })).ready).toBe(true);
    await preflight.run({ ...input, treatments: [{ type: 'medicine', name: '合成药品', reason: '验证' }] });
    expect(getAvailableExamLabItems).toHaveBeenCalledOnce();
  });

  it('opens the live exam card with its current part choices when further input is needed', async () => {
    const openBodySiteSelector = vi.fn();
    const { preflight } = createPreflight({
      openBodySiteSelector,
      hasRequiredBodySite: () => false,
      hydrateMedicalItemDetail: async rec => {
        rec.bodySiteOptions = [{ partId: 'SYN-PART', name: '合成部位', raw: {} }];
      },
    });
    const card: TreatmentRecommendation = { ...order(), type: 'exam' };
    const getAvailableExamLabItems = async () => [{ ...lab, category: '检查', name: '本次合成检查' }];
    expect((await preflight.run({ includeDiagnosis: false, treatments: [card], getAvailableExamLabItems })).ready).toBe(false);
    expect(openBodySiteSelector.mock.calls[0][0]).toBe(card);
    expect(card.name).toBe('本次合成检查');
    expect(card.bodySiteOptions?.[0].partId).toBe('SYN-PART');
  });

  it('drops a late department lookup without marking the current cards unavailable', async () => {
    const { preflight, notify } = createPreflight();
    const result = await preflight.run({
      includeDiagnosis: false, treatments: [order()], getAvailableExamLabItems: async () => [], isCurrentSubmission: () => false,
    });
    expect(result).toEqual({ ready: false, selected: [] });
    expect(notify).not.toHaveBeenCalled();
  });
});
