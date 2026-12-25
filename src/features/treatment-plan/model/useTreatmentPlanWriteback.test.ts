// @vitest-environment jsdom
// 引入 @features/clinical-result barrel 会连带加载 services/regional → updatePolicy 顶层 localStorage，
// 与 useClinicalRecordFactConfirmation.test 等既有用例一致，本文件使用 jsdom 环境。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import type { AppPatient } from '@/types/appState';
import type { Diagnosis, TreatmentRecommendation } from '@/types/consultation';
import type { ExecDeptOption } from '@/utils/medicalDictionaryHelpers';
import type { HisService } from '@/services/hisService';
import { PhisHisAdapter } from '@/services/his/PhisHisAdapter';
import { useTreatmentPlanWriteback } from './useTreatmentPlanWriteback';

const invokeMock = vi.hoisted(() => vi.fn());
const listenMock = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@tauri-apps/api/event', () => ({ listen: listenMock }));
const getHis = vi.hoisted(() => vi.fn());
vi.mock('@/services/his', () => ({ getHisAdapter: getHis }));
vi.mock('@/services/recommendationPreferenceTracker', () => ({
  trackFinalRecommendationPreferences: vi.fn(),
}));

const diagnosis = {
  id: 'DIA-STD-1',
  name: '上呼吸道感染',
  code: 'J06.900',
  rate: '高',
  rationale: '符合当前症状',
} satisfies Diagnosis;

// 合成检验项目：目录带真实互认编码，普通提交不得透传
const labItem = {
  type: 'lab_test',
  name: '血常规',
  reason: '辅助判断感染',
  selected: true,
  execDept: 'DEPT-1',
  insuranceType: '1',
  matchedItem: {
    id: 'LAB-1',
    idCli: 'LAB-1',
    name: '血常规',
    sdSrv: '41',
    jsonField: '{"idLisCategory":"CAT-1"}',
    mutualRecognitionCode: 'MUTUAL-1',
  },
} satisfies TreatmentRecommendation;

const patient = { visitId: 'visit-1', patientName: '测试患者' } as unknown as AppPatient;

function createWriteback(notify = vi.fn(), items: TreatmentRecommendation[] = [labItem]) {
  const currentPatient = ref({ ...patient });
  const writeback = useTreatmentPlanWriteback({
    patient: currentPatient,
    diagnosis: ref(diagnosis),
    treatments: ref(items),
    recordContext: ref({
      chiefComplaint: '发热1天',
      historyOfPresentIllness: '患者发热1天。',
      pastMedicalHistory: '既往体健。',
      allergyHistory: '',
      diagnosisText: '上呼吸道感染',
      followUpEvidence: '',
      isFollowUp: false,
    }),
    execDeptOptions: ref([] as ExecDeptOption[]),
    normalizeTreatment: (rec) => rec as TreatmentRecommendation,
    findFrequencyOptionByValue: () => undefined,
    findRouteOptionByValue: () => undefined,
    getDefaultPharmacyOption: () => undefined,
    findMatchedPharmacyOption: (_, value) => ({ idSto: value }),
    ensureMedicineSelectable: async () => true,
    checkMedicineInventoryEnough: async () => true,
    hydrateMedicalItemDetail: async () => undefined,
    hasRequiredPharmacy: () => true,
    hasRequiredExecDept: () => true,
    hasRequiredBodySite: () => true,
    notify,
  });
  return { writeback, notify, currentPatient };
}

function medicine(pharmacy: string): TreatmentRecommendation {
  return {
    type: 'medicine', name: '合成片', selected: true, reason: '测试', pharmacy,
    insuranceType: '1', dosage: '1', dosageUnit: '片', days: '1', totalQty: '1',
    frequencyKey: 'QD', routeKey: 'PO',
    matchedItem: { id: 'MED', name: '合成片', raw: { idMedPro: 'MED', idSto: 'OLD', fgQy: '1' } },
  };
}

describe('medicine flags in the final PHIS batch', () => {
  const fetchStoreMedicineConfig = vi.fn();
  const his = new PhisHisAdapter({
    getOrgCode: () => 'CODE', getTenantId: () => 'TENANT', getLoginOrgId: () => 'ORG',
    fetchStoreMedicineConfig,
  } as unknown as HisService);
  const row = { idMedPro: 'MED', idSto: 'A', idTet: 'TENANT', idOrg: 'ORG', fgQy: '1' };

  afterEach(() => {
    getHis.mockReset();
    fetchStoreMedicineConfig.mockReset();
    vi.useRealTimers();
  });

  it('keeps both flags and a lab in one ordered batch, scoped to the final product and pharmacy', async () => {
    getHis.mockReturnValue(his);
    fetchStoreMedicineConfig.mockResolvedValue([row, { ...row, idSto: 'B', fgQy: 0 }]);
    const items = [medicine('A'), labItem, medicine('B'), { ...medicine('C'), selected: false }];
    const { writeback } = createWriteback(vi.fn(), items);
    expect(await writeback.submit()).toBe(true);
    expect(fetchStoreMedicineConfig.mock.calls).toEqual([['MED', 'A'], ['MED', 'B']]);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    const [command, { result }] = invokeMock.mock.calls[0];
    expect(command).toBe('complete_consultation');
    expect(result).toMatchObject({
      resultType: 'record-confirmed', referenceType: 'batch',
      orderList: [
        { idSrv: 'MED', idDeptExec: 'A', fgQy: '1' },
        { idSrv: 'LAB-1' },
        { idSrv: 'MED', idDeptExec: 'B', fgQy: '0' },
      ],
    });
    expect(result.orderList[1]).not.toHaveProperty('fgQy');
    expect(items[2].matchedItem?.raw?.fgQy).toBe('1');
  });

  it('omits only unknown flags, even if stale catalog data contains fgQy', async () => {
    getHis.mockReturnValue(his);
    fetchStoreMedicineConfig.mockImplementation(async (_, store) => {
      if (store === 'A') return [{ ...row, idOrg: 'OTHER' }];
      if (store === 'B') return [{ ...row, idSto: store, fgQy: '0' }];
      if (store === 'C') return [{ ...row, idSto: store, fgQy: null }];
      throw new Error('offline');
    });
    const { writeback } = createWriteback(vi.fn(), ['A', 'B', 'C', 'D'].map(medicine));
    expect(await writeback.submit()).toBe(true);
    const orders = invokeMock.mock.calls[0][1].result.orderList;
    expect(orders).toHaveLength(4);
    expect(orders[1].fgQy).toBe('0');
    for (const i of [0, 2, 3]) expect(orders[i]).not.toHaveProperty('fgQy');
  });

  it('keeps resolved flags when another store times out and ignores its late response', async () => {
    vi.useFakeTimers();
    getHis.mockReturnValue(his);
    let finish!: (rows: unknown[]) => void;
    fetchStoreMedicineConfig.mockResolvedValueOnce([row])
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const { writeback } = createWriteback(vi.fn(), [medicine('A'), medicine('B')]);
    const submitted = writeback.submit();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await submitted).toBe(true);
    finish([{ ...row, idSto: 'B' }]);
    await vi.advanceTimersByTimeAsync(1);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    const orders = invokeMock.mock.calls[0][1].result.orderList;
    expect(orders[0].fgQy).toBe('1');
    expect(orders[1]).not.toHaveProperty('fgQy');
  });

  it('discards flags if only the login organization ID changes during preflight', async () => {
    let loginOrgId = 'ORG';
    getHis.mockReturnValue({
      getContextScope: () => ({ orgCode: 'CODE', tenantId: 'TENANT', loginOrgId }),
      fetchMedicineOneYuanFlag: async () => {
        loginOrgId = 'OTHER';
        return { isOneYuan: true };
      },
    });
    const { writeback } = createWriteback(vi.fn(), [medicine('A')]);
    expect(await writeback.submit()).toBe(true);
    expect(invokeMock.mock.calls[0][1].result.orderList[0]).not.toHaveProperty('fgQy');
  });

  it('does not send a result to another visit while the pharmacy lookup is pending', async () => {
    getHis.mockReturnValue(his);
    const { writeback, currentPatient } = createWriteback(vi.fn(), [medicine('A')]);
    fetchStoreMedicineConfig.mockImplementationOnce(async () => {
      currentPatient.value.visitId = 'visit-2';
      return [row];
    });
    expect(await writeback.submit()).toBe(false);
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe('useTreatmentPlanWriteback pending identity semantics', () => {
  it('submits selected exam/lab orders once without a recognition code', async () => {
    invokeMock.mockResolvedValueOnce(undefined);
    const { writeback } = createWriteback();

    const submitted = await writeback.submit();


    expect(submitted).toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    const result = invokeMock.mock.calls[0][1].result as Record<string, any>;
    // 白云已移除互认决策流程：orderList 不透传目录真实互认编码
    expect(result.orderList[0].mutualRecognitionCode).toBe('');
    expect(writeback.writebackStatus.waitingWritebackFeedback.value).toBe(true);
    expect(writeback.writebackStatus.pendingWritebackRequestId.value).toBe(result.requestId);
  });

  it('blocks resubmit while waiting after a pending feedback (handler-level guard)', async () => {
    // 独立治疗方案 pending 等待期不得发出新请求，引出重复开立
    invokeMock.mockResolvedValue(undefined);
    const { writeback, notify } = createWriteback();

    await writeback.submit();
    const requestId = writeback.writebackStatus.pendingWritebackRequestId.value;
    writeback.writebackStatus.applyWritebackFeedback({ requestId, status: 'pending' });

    const second = await writeback.submit();

    expect(second).toBe(false);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(writeback.writebackStatus.pendingWritebackRequestId.value).toBe(requestId);
    expect(writeback.writebackStatus.waitingWritebackFeedback.value).toBe(true);
    expect(writeback.writebackStatus.isWritebackBusy.value).toBe(true);
    expect(notify).toHaveBeenCalledWith('HIS 正在处理本次回写，请等待结果回执。', 'info');
  });

  it('accepts a late real success for the same requestId after pending and allows a fresh submit', async () => {
    invokeMock.mockResolvedValue(undefined);
    const { writeback } = createWriteback();

    await writeback.submit();
    const firstRequestId = writeback.writebackStatus.pendingWritebackRequestId.value;
    writeback.writebackStatus.applyWritebackFeedback({ requestId: firstRequestId, status: 'pending' });
    writeback.writebackStatus.applyWritebackFeedback({ requestId: firstRequestId, status: 'success' });

    expect(writeback.writebackStatus.waitingWritebackFeedback.value).toBe(false);
    expect(writeback.writebackStatus.pendingWritebackRequestId.value).toBe('');

    // requestId 取 Date.now()，跨毫秒保证新请求 ID 不同
    await new Promise((resolve) => setTimeout(resolve, 3));
    await writeback.submit();
    expect(invokeMock).toHaveBeenCalledTimes(2);
    const secondRequestId = writeback.writebackStatus.pendingWritebackRequestId.value;
    expect(secondRequestId).not.toBe(firstRequestId);

    // 旧请求迟到的终态不得覆盖新请求
    writeback.writebackStatus.applyWritebackFeedback({ requestId: firstRequestId, status: 'failed' });
    expect(writeback.writebackStatus.waitingWritebackFeedback.value).toBe(true);
    expect(writeback.writebackStatus.pendingWritebackRequestId.value).toBe(secondRequestId);
  });

  it('accepts a late real failed for the same requestId after pending without faking success', async () => {
    invokeMock.mockResolvedValue(undefined);
    const { writeback } = createWriteback();

    await writeback.submit();
    const requestId = writeback.writebackStatus.pendingWritebackRequestId.value;
    writeback.writebackStatus.applyWritebackFeedback({ requestId, status: 'pending' });
    writeback.writebackStatus.applyWritebackFeedback({ requestId, status: 'failed', message: 'HIS 保存失败' });

    expect(writeback.writebackStatus.waitingWritebackFeedback.value).toBe(false);
    expect(writeback.writebackStatus.writebackBannerTone.value).toBe('error');
    expect(writeback.writebackStatus.writebackBannerText.value).toBe('HIS 保存失败');
  });
});
