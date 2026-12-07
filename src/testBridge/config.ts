import { invoke, isTauri } from '@tauri-apps/api/core';

interface TestModeConfig {
  enabled: true;
  bridgePort: number;
  dataDir: string | null;
  regionalBaseUrl: string | null;
  regionalOrgCode: string | null;
  mockAudioCapture: boolean;
  driverBridgeEnabled: boolean;
}

let config: TestModeConfig | null = null;

export async function loadTestModeConfig(): Promise<TestModeConfig | null> {
  try {
    config = await invoke<TestModeConfig | null>('get_test_mode_config');
  } catch (error) {
    // A native configuration error must not redirect test writes to the daily store.
    if (isTauri()) throw error;
    config = null;
  }
  return config;
}

export function getTestModeConfig(): TestModeConfig | null {
  return config;
}
