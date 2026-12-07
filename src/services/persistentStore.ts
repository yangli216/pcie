import { load } from '@tauri-apps/plugin-store';

import { join } from '@tauri-apps/api/path';
import { getTestModeConfig } from '@/testBridge/config';

type SettingsStore = Pick<Awaited<ReturnType<typeof load>>, 'get' | 'set' | 'save' | 'delete'>;
let settingsStorePromise: Promise<SettingsStore> | null = null;

async function openSettingsStore(): Promise<SettingsStore> {
  const config = getTestModeConfig();
  if (!config?.enabled) return load('.settings.dat');
  if (config.dataDir) return load(await join(config.dataDir, '.settings.dat'));

  const values = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => values.get(key) as T | undefined,
    set: async (key, value) => { values.set(key, value); },
    delete: async key => values.delete(key),
    save: async () => {},
  };
}

export function getSettingsStore(): Promise<SettingsStore> {
  if (!settingsStorePromise) {
    settingsStorePromise = openSettingsStore().catch((error) => {
      settingsStorePromise = null;
      throw error;
    });
  }
  return settingsStorePromise;
}

function normalizeStoredString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const text = value.trim();
  return text ? text : null;
}

export async function readPersistentString(key: string): Promise<string | null> {
  const store = await getSettingsStore();
  return normalizeStoredString(await store.get<unknown>(key));
}

export async function writePersistentString(key: string, value: string): Promise<void> {
  const store = await getSettingsStore();
  await store.set(key, value);
  await store.save();
}

export async function writePersistentStrings(values: Record<string, string>): Promise<void> {
  const store = await getSettingsStore();
  await Promise.all(
    Object.entries(values).map(([key, value]) => store.set(key, value))
  );
  await store.save();
}

export async function removePersistentStrings(keys: string[]): Promise<void> {
  const store = await getSettingsStore();
  await Promise.all(keys.map(key => store.delete(key)));
  await store.save();
}
