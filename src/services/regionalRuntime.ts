import {
  type BootstrapConfig,
  initializeRegionalClient,
  shutdownRegionalClient,
} from './regionalClient';
import { startAuditUploader, stopAuditUploader } from './auditUploader';
import {
  sanitizeFeatureUsageStorage,
  setFeatureUsageClientVersion,
  startFeatureUsageUploader,
  stopFeatureUsageUploader,
} from './featureUsageTracker';
import { startRecommendationPreferenceUploader, stopRecommendationPreferenceUploader } from './recommendationPreferenceTracker';
import { syncRemotePrompts } from './promptOverride';
import { syncRemoteTemplates } from './templateService';
import { medicalDataService } from './medicalData';
import { feedbackService } from './feedback';
import { checkForceUpdateRequired } from './updatePolicy';

async function syncRegionalRuntimeData(): Promise<void> {
  await Promise.allSettled([
    syncRemotePrompts(),
    syncRemoteTemplates(),
    medicalDataService.syncRemoteData(),
  ]);
}

export async function initializeRegionalRuntime(options?: {
  allowCachedFallback?: boolean;
  skipDataSync?: boolean;
  skipAuditLog?: boolean;
}): Promise<BootstrapConfig | null> {
  sanitizeFeatureUsageStorage();
  const updateState = await checkForceUpdateRequired();
  setFeatureUsageClientVersion(updateState.currentVersion);
  const config = updateState.required
    ? null
    : await initializeRegionalClient({ allowCachedFallback: options?.allowCachedFallback });
  if (!config) {
    if (options?.allowCachedFallback === false) {
      throw new Error(updateState.required
        ? updateState.message || '请先完成客户端更新，再测试连接。'
        : '未获取到服务端启动配置，请检查后端地址和机构编码后重试。');
    }
    return null;
  }

  startAuditUploader();
  startFeatureUsageUploader();
  startRecommendationPreferenceUploader();
  if (!options?.skipDataSync) {
    await syncRegionalRuntimeData();
  }
  if (!options?.skipAuditLog) {
    await feedbackService.logOperation({
      module: 'regional_runtime',
      action: 'initialize_runtime',
      title: '初始化服务端运行时',
      sourceModule: 'regional_runtime',
      scene: 'regional-runtime',
      operationType: 'api_call',
      operationName: 'regional_runtime_initialized',
      details: {
        model: config.llm.model,
        promptVersion: config.promptVersion,
        templateVersion: config.templateVersion,
        dataPackageVersion: config.dataPackageVersion,
      },
      success: true,
    });
  }
  return config;
}

export async function reinitializeRegionalRuntime(options?: {
  skipDataSync?: boolean;
  skipAuditLog?: boolean;
}): Promise<BootstrapConfig | null> {
  shutdownRegionalRuntime();
  return initializeRegionalRuntime({
    allowCachedFallback: false,
    skipDataSync: options?.skipDataSync,
    skipAuditLog: options?.skipAuditLog,
  });
}

export function shutdownRegionalRuntime(): void {
  stopAuditUploader();
  stopFeatureUsageUploader();
  stopRecommendationPreferenceUploader();
  shutdownRegionalClient();
}
