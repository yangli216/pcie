// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({ invoke: vi.fn(), isTauri: vi.fn(), load: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke, isTauri: native.isTauri }));
vi.mock('@tauri-apps/api/path', () => ({ join: async (...parts: string[]) => parts.join('/') }));
vi.mock('@tauri-apps/plugin-store', () => ({ load: native.load }));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  native.load.mockResolvedValue({});
});

it('opens the daily settings file when the native command reports normal mode', async () => {
  native.invoke.mockResolvedValue(null);
  const { loadTestModeConfig } = await import('./config');
  expect(await loadTestModeConfig()).toBeNull();
  await (await import('@/services/persistentStore')).getSettingsStore();
  expect(native.load).toHaveBeenCalledWith('.settings.dat');
});

it.each(['/isolated/test', null])('isolates persistent settings in test mode with dataDir=%s', async dataDir => {
  native.invoke.mockResolvedValue({ enabled: true, dataDir });
  await (await import('./config')).loadTestModeConfig();
  const { getSettingsStore } = await import('@/services/persistentStore');
  const store = await getSettingsStore();
  if (dataDir) {
    expect(native.load).toHaveBeenCalledWith('/isolated/test/.settings.dat');
  } else {
    await store.set('window_pos', { x: 12, y: 16 });
    await store.save();
    expect(await (await getSettingsStore()).get('window_pos')).toEqual({ x: 12, y: 16 });
    expect(native.load).not.toHaveBeenCalled();
  }
});

it('falls back in a browser and surfaces a native configuration error before loading a store', async () => {
  native.invoke.mockRejectedValue(new Error('cannot resolve directory'));
  const { loadTestModeConfig } = await import('./config');
  native.isTauri.mockReturnValue(false);
  expect(await loadTestModeConfig()).toBeNull();
  native.isTauri.mockReturnValue(true);
  await expect(loadTestModeConfig()).rejects.toThrow('cannot resolve directory');
  expect(native.load).not.toHaveBeenCalled();
});
