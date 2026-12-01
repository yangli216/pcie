// @vitest-environment jsdom
import { createApp, nextTick } from 'vue';
import { expect, it, vi } from 'vitest';
import SettingsPanel from './SettingsPanel.vue';
import { getRegionalBaseUrl, saveRegionalConnectionConfig } from '../services/regionalClient';
import { reinitializeRegionalRuntime } from '../services/regionalRuntime';

vi.mock('../services/regionalRuntime', () => ({ reinitializeRegionalRuntime: vi.fn() }));
vi.mock('../services/regionalClient', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/regionalClient')>(),
  getDeviceCode: async () => 'SYNTHETIC-DEVICE',
}));
vi.mock('../services/operationTracker', () => ({
  trackClick: vi.fn(), trackError: vi.fn(), trackFormSubmit: vi.fn(),
}));

it('keeps the test failure visible after restoring the previous address and distinguishes saved settings from a live connection', async () => {
  const previousUrl = 'https://previous.example.invalid';
  const testUrl = 'https://candidate.example.invalid';
  saveRegionalConnectionConfig({ baseUrl: previousUrl, orgCode: 'SYN-ORG' });
  localStorage.setItem('REGIONAL_BOOTSTRAP_CACHE', JSON.stringify({ llm: { model: 'synthetic' } }));
  const reason = '测试机构未启用';
  vi.mocked(reinitializeRegionalRuntime).mockRejectedValue(new Error(reason));
  const root = document.createElement('div');
  const app = createApp(SettingsPanel);
  app.provide('showToast', vi.fn());
  app.mount(root);
  try {
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(root.textContent).not.toContain('已连接服务端');
    const address = root.querySelector<HTMLInputElement>('#regional-base-url')!;
    expect(address.value).toBe(previousUrl);
    address.value = testUrl;
    address.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();
    const test = Array.from(root.querySelectorAll('button')).find(button => button.textContent?.includes('测试 server 连通性'))!;
    test.click();
    await vi.waitFor(() => {
      expect(address.value).toBe(previousUrl);
      expect(test.disabled).toBe(false);
    });
    expect(getRegionalBaseUrl()).toBe(previousUrl);
    const status = root.querySelector('.regional-status')?.textContent;
    expect(status).toContain(reason);
    expect(status).not.toContain('参数已保存');
  } finally {
    app.unmount();
    localStorage.clear();
  }
});
