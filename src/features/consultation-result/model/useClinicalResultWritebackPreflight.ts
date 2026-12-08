import type { Ref } from 'vue';
import type { Diagnosis, TreatmentRecommendation } from '@/types/consultation';
import type { MedicalItem } from '@/services/medicalData';
import { findAvailableAuxiliaryCatalogItem, rebindAuxiliaryCatalogTreatment } from '../../clinical-result/medicalItemMatchedItem';
import { buildInventoryBlockedSubmitMessage } from '../../clinical-result/consultationSubmitPayload';
import { getMatchedMedicalItemClientId, getStandardDiagnosisId } from '../../clinical-result/recordConfirmedPayload';
import {
  validateTreatmentRequiredFields,
  type TreatmentRequiredFieldResolverOptions,
} from '../../clinical-result/treatmentRequiredFields';

export type ClinicalResultWritebackPreflightNotify = (message: string, type?: string) => void;

export interface ClinicalResultWritebackPreflightOptions {
  selectedDiagnoses: Readonly<Ref<readonly Diagnosis[]>>;
  treatments: Readonly<Ref<readonly TreatmentRecommendation[]>>;
  ensureMedicineSelectable: (rec: TreatmentRecommendation, showWarning?: boolean) => Promise<boolean>;
  checkMedicineInventoryEnough: (rec: TreatmentRecommendation, showWarning?: boolean) => Promise<boolean>;
  hydrateMedicalItemDetail: (rec: TreatmentRecommendation) => Promise<unknown>;
  hasRequiredPharmacy: (rec: TreatmentRecommendation) => boolean;
  hasRequiredExecDept: (rec: TreatmentRecommendation) => boolean;
  hasRequiredBodySite: (rec: TreatmentRecommendation) => boolean;
  openPharmacySelector: (rec: TreatmentRecommendation) => void;
  openExecDeptSelector: (rec: TreatmentRecommendation) => void;
  openBodySiteSelector: (rec: TreatmentRecommendation) => void;
  requiredFieldOptions?: TreatmentRequiredFieldResolverOptions;
  notify?: ClinicalResultWritebackPreflightNotify;
}

export interface ClinicalResultWritebackPreflightResult {
  ready: boolean;
  selected: TreatmentRecommendation[];
}

export interface ClinicalResultWritebackPreflightInput {
  includeDiagnosis?: boolean;
  treatments?: readonly TreatmentRecommendation[];
  getAvailableExamLabItems?: () => Promise<readonly MedicalItem[]>;
  includeRestricted?: boolean;
  isCurrentSubmission?: () => boolean;
}

export function useClinicalResultWritebackPreflight(options: ClinicalResultWritebackPreflightOptions) {
  function block(selected: TreatmentRecommendation[] = []): ClinicalResultWritebackPreflightResult {
    return {
      ready: false,
      selected,
    };
  }

  async function run(input: ClinicalResultWritebackPreflightInput = {}): Promise<ClinicalResultWritebackPreflightResult> {
    if (input.includeDiagnosis !== false) {
      const invalidDiagnosis = options.selectedDiagnoses.value.find((item) => !getStandardDiagnosisId(item));
      if (invalidDiagnosis) {
        options.notify?.(`${invalidDiagnosis.name} 未匹配标准诊断库，请先切换为标准诊断后再回写`, 'warning');
        return block();
      }
    }

    const original = input.treatments
      ? [...input.treatments]
      : options.treatments.value.filter((item) => item.selected);
    const selected = [...original];
    const hasExamLab = selected.some(item => item.type === 'exam' || item.type === 'lab_test');
    const currentBindings = new Map<TreatmentRecommendation, { card: TreatmentRecommendation; binding: Omit<MedicalItem, 'category'> }>();
    if (hasExamLab && input.getAvailableExamLabItems) {
      let catalog: readonly MedicalItem[];
      try {
        catalog = await input.getAvailableExamLabItems();
      } catch {
        if (input.isCurrentSubmission?.() !== false) {
          options.notify?.('当前可开检查检验目录暂不可用，请重试，或取消检查检验后提交其他内容。', 'warning');
        }
        return block();
      }
      if (input.isCurrentSubmission?.() === false) return block();
      const unavailable = [];
      for (const [index, rec] of original.entries()) {
        if (rec.type !== 'exam' && rec.type !== 'lab_test') continue;
        const item = findAvailableAuxiliaryCatalogItem(rec, catalog, { includeRestricted: input.includeRestricted });
        if (item) {
          const rebound = rebindAuxiliaryCatalogTreatment(rec, item);
          selected[index] = rebound;
          currentBindings.set(rebound, { card: rec, binding: rebound.matchedItem });
        } else {
          unavailable.push(rec);
        }
      }
      if (unavailable.length) {
        options.notify?.(`${unavailable.map(item => item.name).join('、')} 当前不可开立，请重新核对后提交。`, 'warning');
        return block();
      }
    }
    function editableCard(item: TreatmentRecommendation) {
      const card = currentBindings.get(item)?.card;
      return card ? Object.assign(card, item) : item;
    }
    const medicinesReady = await Promise.all(selected
      .filter((item) => item.type === 'medicine')
      .map((item) => options.ensureMedicineSelectable(item, true)));
    if (medicinesReady.some((ready) => !ready)) {
      options.notify?.('存在当前药房无有效详情的药品，请取消选择后再提交', 'warning');
      return block(selected);
    }

    const selectedMedicines = selected.filter((item) => item.type === 'medicine');
    const medicineInventoriesReady = await Promise.all(selectedMedicines
      .map((item) => options.checkMedicineInventoryEnough(item, false)));
    const inventoryBlockedItems = selectedMedicines.filter((_, index) => !medicineInventoriesReady[index]);
    if (inventoryBlockedItems.length > 0) {
      options.notify?.(buildInventoryBlockedSubmitMessage(inventoryBlockedItems), 'warning');
      return block(selected);
    }

    const selectedNonMedicines = selected.filter((item) => item.type !== 'medicine');
    if (selectedNonMedicines.length > 0) {
      await Promise.all(selectedNonMedicines.map((item) => options.hydrateMedicalItemDetail(item)));
    }
    if (input.isCurrentSubmission?.() === false) return block();
    // Detail hydration can add metadata and part options. Catalog identity and order bindings
    // still come from the actual openable row, even when the detail service supplies an older value.
    for (const [rec, { binding: catalogBinding }] of currentBindings) {
      const detail = rec.matchedItem;
      const supplied = Object.fromEntries(Object.entries(catalogBinding).filter(([, value]) => value !== undefined && value !== ''));
      const idCli = getMatchedMedicalItemClientId({ ...rec, matchedItem: catalogBinding });
      rec.matchedItem = { ...detail, ...supplied, raw: { ...detail?.raw, ...catalogBinding.raw, ...(idCli ? { idCli } : {}) } };
    }

    const missingPharmacy = selected.find((item) => !options.hasRequiredPharmacy(item));
    if (missingPharmacy) {
      options.openPharmacySelector(editableCard(missingPharmacy));
      options.notify?.(`${missingPharmacy.name} 当前发药药房不可用，请选择实际拥有该药品的药房后再提交`, 'warning');
      return block(selected);
    }

    const missingExecDept = selected.find((item) => !options.hasRequiredExecDept(item));
    if (missingExecDept) {
      options.openExecDeptSelector(editableCard(missingExecDept));
      options.notify?.(`${missingExecDept.name} 未设置执行科室，请先设置后再提交`, 'warning');
      return block(selected);
    }

    const missingBodySite = selected.find((item) => !options.hasRequiredBodySite(item));
    if (missingBodySite) {
      options.openBodySiteSelector(editableCard(missingBodySite));
      options.notify?.(`${missingBodySite.name} 未设置检查部位，请先设置后再提交`, 'warning');
      return block(selected);
    }

    const invalidRequiredFields = selected
      .map((item) => ({
        item,
        result: validateTreatmentRequiredFields(item, options.requiredFieldOptions || {}),
      }))
      .find(({ result }) => !result.ready);
    if (invalidRequiredFields) {
      if (invalidRequiredFields.result.issues[0]?.field === 'idPart') {
        options.openBodySiteSelector(editableCard(invalidRequiredFields.item));
      }
      options.notify?.(invalidRequiredFields.result.issues[0]?.message || `${invalidRequiredFields.item.name} 缺少必要字段，请补齐后再提交`, 'warning');
      return block(selected);
    }

    return {
      ready: true,
      selected,
    };
  }

  return {
    run,
  };
}

export type ClinicalResultWritebackPreflight = ReturnType<typeof useClinicalResultWritebackPreflight>;
