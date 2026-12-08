import type { MedicalItem } from '@/services/medicalData';
import type { TreatmentRecommendation } from '@/types/consultation';
import { explicitlyRequestsRestrictedMedicalItem, isRestrictedMedicalCatalogItem } from '@/services/medicalCatalogPolicy';

export interface InstitutionAuxiliaryCatalogOptions {
  includeRestricted?: boolean;
}

export function buildMedicalItemMatchedItem(item: MedicalItem): TreatmentRecommendation['matchedItem'] {
  return {
    id: item.id,
    name: item.name,
    code: item.code,
    idSrv: item.idSrv,
    naSrv: item.naSrv,
    sdSrv: item.sdSrv,
    idDeptExec: item.idDeptExec,
    idPart: item.idPart,
    jsonField: item.jsonField,
    fgCheckOrd: item.fgCheckOrd,
    mutualRecognitionCode: item.mutualRecognitionCode || '',
    raw: item.raw,
  };
}

/** The PHIS item ID is the catalog identity. Names, billing codes and service IDs can be shared. */
export function findAvailableAuxiliaryCatalogItem(
  rec: TreatmentRecommendation,
  items: readonly MedicalItem[],
  options: InstitutionAuxiliaryCatalogOptions = {},
): MedicalItem | undefined {
  if (rec.type !== 'exam' && rec.type !== 'lab_test') return;
  const id = rec.matchedItem?.id;
  if (typeof id !== 'string' || !id.trim()) return;
  const category = rec.type === 'exam' ? '检查' : '检验';
  const current = items.find(item => item.id === id && item.category === category);
  if (!current || !isRestrictedMedicalCatalogItem(current)) return current;
  if (options.includeRestricted || rec.manualMatched === true || rec.matchStatus === 'manual' || rec.matchStatus === 'confirmed') return current;
  if (rec.sourceType === 'explicit' && explicitlyRequestsRestrictedMedicalItem(
    [rec.originalName || rec.name, ...(rec.aliases ?? []), rec.evidenceText].join(' '),
  )) return current;
}

export function rebindAuxiliaryCatalogTreatment(rec: TreatmentRecommendation, current: MedicalItem): TreatmentRecommendation {
  const previous = rec.matchedItem;
  const chosenDept = rec.execDept !== previous?.idDeptExec ? rec.execDept : undefined;
  // A selected exam part has its own display text. Hydration also writes that part into matchedItem.
  const customPart = rec.bodySite || (rec.bodySiteId && rec.bodySiteId !== previous?.idPart);
  return {
    ...rec,
    name: current.name,
    originalName: rec.originalName || rec.name,
    matchedItem: buildMedicalItemMatchedItem(current),
    suggestedMatchItem: undefined,
    execDept: rec.execDeptCleared ? '' : chosenDept || current.idDeptExec || '',
    bodySiteId: customPart ? rec.bodySiteId : current.idPart || '',
    bodySiteOptions: [],
  };
}

export function reconcileAuxiliaryCatalogTreatments(
  treatments: readonly TreatmentRecommendation[],
  items: readonly MedicalItem[],
  options: InstitutionAuxiliaryCatalogOptions & { preserveValidCards?: boolean } = {},
): TreatmentRecommendation[] {
  return treatments.flatMap(rec => {
    if (rec.type !== 'exam' && rec.type !== 'lab_test') return [rec];
    const current = findAvailableAuxiliaryCatalogItem(rec, items, options);
    if (current) return [options.preserveValidCards ? rec : rebindAuxiliaryCatalogTreatment(rec, current)];
    if (rec.sourceType !== 'explicit') return [];
    // Keep the documented order and its evidence; an unavailable binding cannot be selected or submitted.
    const suggested = !rec.matchedItem && rec.matchStatus === 'probable'
      ? findAvailableAuxiliaryCatalogItem({ ...rec, matchedItem: rec.suggestedMatchItem }, items, options) : undefined;
    return [{
      ...rec, name: rec.originalName || rec.name,
      matchedItem: undefined, suggestedMatchItem: suggested ? buildMedicalItemMatchedItem(suggested) : undefined,
      matchStatus: suggested ? 'probable' : 'unmatched', manualMatched: false, selected: false,
      execDept: '', bodySite: '', bodySiteId: '', bodySiteOptions: [],
    }];
  });
}
