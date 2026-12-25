import { shallowRef, watchEffect } from 'vue';
import { getHisAdapter, type MedicineCatalogEntry } from '@/services/his';

export interface MedicineFlagTarget {
  medicine: Pick<MedicineCatalogEntry, 'id' | 'raw'>;
  storeId: string;
}

/** undefined 不展示，null 待确认。状态仅属于当前卡片，不修改推荐或回写数据。 */
export function useMedicineOneYuanFlag(target: MedicineFlagTarget) {
  const flag = shallowRef<boolean | null>();

  watchEffect(async (onCleanup) => {
    flag.value = undefined;
    if (!target.storeId) return;
    const his = getHisAdapter();
    if (!his?.fetchMedicineOneYuanFlag) return;

    let active = true;
    onCleanup(() => { active = false; });
    const { orgCode, tenantId } = his.getContextScope();
    let value: boolean | null = null;
    try {
      const result = await his.fetchMedicineOneYuanFlag(target.medicine, target.storeId);
      value = result.isOneYuan;
    } catch {
      // 药房配置查询失败只影响标志，不触发处方或库存提示。
    }
    if (!active || getHisAdapter() !== his) return;
    const current = his.getContextScope();
    if (current.orgCode === orgCode && current.tenantId === tenantId) {
      flag.value = value;
    }
  });

  return flag;
}
