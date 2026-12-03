import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { desktopData, desktopStore } = vi.hoisted(() => {
  const desktopData = new Map<string, string>();
  const desktopStore = {
    get: vi.fn(async (key: string) => desktopData.get(key)),
    set: vi.fn(async (key: string, value: string) => { desktopData.set(key, value); }),
    save: vi.fn(async () => {}),
  };
  return { desktopData, desktopStore };
});
vi.mock('@tauri-apps/plugin-store', () => ({ load: async () => desktopStore }));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '1.4.8' }));

const origin = 'https://pcie.example.invalid';
const chatPath = '/v1/ai/chat';
const chat = { messages: [{ role: 'user', content: '你好' }], stream: true };
const algorithm = { name: 'ECDSA', namedCurve: 'P-256' };

function decodeBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), char => char.charCodeAt(0));
}

async function expectValidSignature(
  publicKeyBase64: string, method: string, path: string, body: string,
  timestamp: string, nonce: string, signature: string,
) {
  const publicKey = await crypto.subtle.importKey('spki', decodeBase64(publicKeyBase64), algorithm, false, ['verify']);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  const signed = new TextEncoder().encode([method, path, timestamp, nonce, hash, ''].join('\n'));
  expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey,
    decodeBase64(signature), signed)).toBe(true);
}

beforeEach(() => {
  vi.resetModules();
  desktopData.clear();
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  const storage = new Map<string, string>([['REGIONAL_DEVICE_CODE', 'SYNTHETIC-DEVICE']]);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

it('registers after configuration, then signs the first chat after restart with the registered key', async () => {
  const { saveRegionalConnectionConfig } = await import('./config');
  saveRegionalConnectionConfig({ baseUrl: origin, orgCode: 'SYN-ORG' });
  const { initializeRegionalClient, stopHeartbeat } = await import('./bootstrap');
  const paths: string[] = [];
  let registeredKey = '';
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    const { origin: target, pathname } = new URL(url);
    expect(target).toBe(origin);
    paths.push(pathname);
    const headers = new Headers(options.headers);
    expect(headers.get('X-Tenant-Id')).toBe('SYN-ORG');
    if (pathname === '/v1/client/register') {
      const registration = JSON.parse(String(options.body));
      expect(registration).toMatchObject({ cdDevice: 'SYNTHETIC-DEVICE', cdOrg: 'SYN-ORG' });
      registeredKey = registration.publicKey;
      return Response.json({ code: '0', data: { idDevice: 'synthetic-id', deviceToken: 'synthetic-token', heartbeatInterval: 30 } });
    }
    expect(headers.get('Authorization')).toBe('Bearer synthetic-token');
    await expectValidSignature(registeredKey, options.method || 'GET', pathname,
      String(options.body ?? ''), headers.get('X-Timestamp')!, headers.get('X-Nonce')!, headers.get('X-Signature')!);
    if (pathname === '/v1/client/bootstrap') {
      return Response.json({ code: '0', data: { llm: { model: 'synthetic' } } });
    }
    expect(pathname).toBe(chatPath);
    expect(JSON.parse(String(options.body))).toEqual(chat);
    return new Response('data: {"choices":[{"delta":{"content":"收到"}}]}\n\ndata: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } });
  });
  try {
    const config = await initializeRegionalClient({ allowCachedFallback: false });
    expect(config?.llm.model).toBe('synthetic');
  } finally {
    stopHeartbeat();
  }

  // Keep both desktop stores across a fresh WebView. Chat runs before startup has loaded its key.
  vi.resetModules();
  const { createRegionalSSE } = await import('./realtime');
  const onChunk = vi.fn();
  await createRegionalSSE(chatPath, chat, onChunk);
  expect(paths).toEqual(['/v1/client/register', '/v1/client/bootstrap', chatPath]);
  expect(onChunk).toHaveBeenCalledWith('收到');
  const consumerError = new Error('synthetic chunk consumer failure');
  await expect(createRegionalSSE(chatPath, chat, () => { throw consumerError; })).rejects.toThrow(consumerError.message);
});

it('uses one device key for concurrent registration, HTTP and WebSocket signing', async () => {
  const signer = await import('../requestSigner');
  const bootstrap = '/v1/client/bootstrap';
  const speech = '/v1/ai/speech/realtime/ws';
  const [registration, http, ws] = await Promise.all([
    signer.loadOrGenerateKeyPair(), signer.signRequest('GET', bootstrap), signer.signWebSocketParams(speech),
  ]);
  expect(desktopStore.set.mock.calls.filter(([key]) => key === 'REGIONAL_DEVICE_PRIVATE_KEY')).toHaveLength(1);
  await expectValidSignature(registration.publicKeyBase64, 'GET', bootstrap, '', http['X-Timestamp'], http['X-Nonce'], http['X-Signature']);
  await expectValidSignature(registration.publicKeyBase64, 'GET', speech, '', ws.ts, ws.nonce, ws.sig);
});

it('keeps the registered key on a store read failure and retries when storage recovers', async () => {
  const { publicKeyBase64 } = await (await import('../requestSigner')).loadOrGenerateKeyPair();
  localStorage.setItem('REGIONAL_DEVICE_TOKEN', 'synthetic-token');
  vi.resetModules();
  const { createRegionalSSE } = await import('./realtime');
  vi.stubGlobal('fetch', vi.fn());
  desktopStore.get.mockRejectedValueOnce(new Error('synthetic store unavailable'));
  await expect(createRegionalSSE(chatPath, chat, vi.fn())).rejects.toThrow('本机设备密钥');
  expect(fetch).not.toHaveBeenCalled();

  const { signRequest } = await import('../requestSigner');
  const headers = await signRequest('POST', chatPath, JSON.stringify(chat));
  await expectValidSignature(publicKeyBase64, 'POST', chatPath, JSON.stringify(chat),
    headers['X-Timestamp'], headers['X-Nonce'], headers['X-Signature']);
  expect(desktopStore.set.mock.calls.filter(([key]) => key === 'REGIONAL_DEVICE_PRIVATE_KEY')).toHaveLength(1);
});
