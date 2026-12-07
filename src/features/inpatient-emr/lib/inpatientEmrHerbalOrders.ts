import type { HisInpatientEmrContextPackage, HisInpatientOrder } from '@/services/his';

interface HerbalOrderGroup {
  source: 'active' | 'changedNearRecordDate';
  groupId: string;
  status?: string;
  orders: HisInpatientOrder[];
}

/** Preserve each prescription's source, status and original order lines for quoting and layout. */
export function groupInpatientHerbalOrders(orders: HisInpatientEmrContextPackage['orders']): HerbalOrderGroup[] {
  const result: HerbalOrderGroup[] = [];
  for (const source of ['active', 'changedNearRecordDate'] as const) {
    const records = orders?.[source];
    if (!Array.isArray(records)) continue;
    const groups = new Map<string, HerbalOrderGroup>();
    for (const order of records) {
      const groupId = String(order?.groupId ?? '');
      if (!groupId.trim() || !/^(?:草药|中草药|中药|饮片|中药饮片)$/u.test(String(order.orderType).trim())) continue;
      const status = order.status;
      const key = JSON.stringify([groupId, status]);
      let group = groups.get(key);
      if (!group) {
        group = { source, groupId, status, orders: [] };
        groups.set(key, group);
        result.push(group);
      }
      group.orders.push(order);
    }
  }
  return result;
}
