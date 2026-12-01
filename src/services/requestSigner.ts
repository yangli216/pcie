import {
  readPersistentString,
  removePersistentStrings,
  writePersistentStrings,
} from './persistentStore';

const PRIVATE_KEY_STORE_KEY = 'REGIONAL_DEVICE_PRIVATE_KEY';
const PUBLIC_KEY_STORE_KEY = 'REGIONAL_DEVICE_PUBLIC_KEY';
const SIGNATURE_CLOCK_OFFSET_STORE_KEY = 'REGIONAL_SIGNATURE_CLOCK_OFFSET_MS';

interface DeviceSigningKeys {
  keyPair: CryptoKeyPair;
  publicKeyBase64: string;
}

let cachedKeys: DeviceSigningKeys | null = null;
let keyStoreQueue: Promise<unknown> = Promise.resolve();
let cachedSignatureClockOffsetMs: number | null = null;

// Serialize loads, replacements and clears so concurrent callers use one persisted identity.
function useKeyStore<T>(operation: () => Promise<T>): Promise<T> {
  const result = keyStoreQueue.then(operation, operation);
  keyStoreQueue = result;
  return result;
}

async function sha256Hex(data: string): Promise<string> {
  const encoded = new TextEncoder().encode(data);
  const hashBuffer = await crypto.subtle.digest('SHA-256', encoded);
  return Array.from(new Uint8Array(hashBuffer))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

export function normalizeSignaturePath(path: string): string {
  try {
    return new URL(path, 'http://regional.local').pathname;
  } catch {
    const queryIndex = path.indexOf('?');
    const hashIndex = path.indexOf('#');
    const endIndexes = [queryIndex, hashIndex].filter(index => index >= 0);
    const endIndex = endIndexes.length ? Math.min(...endIndexes) : path.length;
    return path.slice(0, endIndex) || path;
  }
}

async function createStoredKeys(): Promise<DeviceSigningKeys> {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );

  const publicKeyBuffer = await crypto.subtle.exportKey('spki', keyPair.publicKey);
  const publicKeyBase64 = btoa(String.fromCharCode(...new Uint8Array(publicKeyBuffer)));

  const privateKeyJwk = await crypto.subtle.exportKey('jwk', keyPair.privateKey);

  await writePersistentStrings({
    [PRIVATE_KEY_STORE_KEY]: JSON.stringify(privateKeyJwk),
    [PUBLIC_KEY_STORE_KEY]: publicKeyBase64,
  });

  return { keyPair, publicKeyBase64 };
}

async function readOrCreateStoredKeys(): Promise<DeviceSigningKeys> {
  const storedPrivateJwk = await readPersistentString(PRIVATE_KEY_STORE_KEY);
  const storedPublicBase64 = await readPersistentString(PUBLIC_KEY_STORE_KEY);

  if (storedPrivateJwk && storedPublicBase64) {
    try {
      const jwk = JSON.parse(storedPrivateJwk);
      const privateKey = await crypto.subtle.importKey(
        'jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']
      );
      const publicKeyBuffer = Uint8Array.from(atob(storedPublicBase64), c => c.charCodeAt(0));
      const publicKey = await crypto.subtle.importKey(
        'spki', publicKeyBuffer, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']
      );

      return { keyPair: { privateKey, publicKey }, publicKeyBase64: storedPublicBase64 };
    } catch {
      // corrupted key data, regenerate
    }
  }

  return createStoredKeys();
}

function getDeviceKeys(replace = false): Promise<DeviceSigningKeys> {
  return useKeyStore(async () => {
    if (cachedKeys && !replace) return cachedKeys;
    try {
      cachedKeys = replace ? await createStoredKeys() : await readOrCreateStoredKeys();
      return cachedKeys;
    } catch (cause) {
      throw Object.assign(new Error('无法加载或创建本机设备密钥，请确认当前用户可以读写客户端数据目录后重试。'), { cause });
    }
  });
}

export async function generateKeyPair(): Promise<{ publicKeyBase64: string }> {
  const { publicKeyBase64 } = await getDeviceKeys(true);
  return { publicKeyBase64 };
}

export async function loadOrGenerateKeyPair(): Promise<{ publicKeyBase64: string }> {
  const { publicKeyBase64 } = await getDeviceKeys();
  return { publicKeyBase64 };
}

export function getPublicKeyBase64(): string | null {
  return cachedKeys?.publicKeyBase64 ?? null;
}

function readSignatureClockOffsetMs(): number {
  if (cachedSignatureClockOffsetMs !== null) {
    return cachedSignatureClockOffsetMs;
  }

  try {
    const raw = localStorage.getItem(SIGNATURE_CLOCK_OFFSET_STORE_KEY);
    const parsed = raw == null ? 0 : Number(raw);
    cachedSignatureClockOffsetMs = Number.isFinite(parsed) ? Math.round(parsed) : 0;
  } catch {
    cachedSignatureClockOffsetMs = 0;
  }

  return cachedSignatureClockOffsetMs;
}

function writeSignatureClockOffsetMs(offsetMs: number): void {
  cachedSignatureClockOffsetMs = Math.round(offsetMs);
  try {
    localStorage.setItem(SIGNATURE_CLOCK_OFFSET_STORE_KEY, String(cachedSignatureClockOffsetMs));
  } catch {
    // localStorage may be unavailable during isolated tests or early runtime bootstrap.
  }
}

export function getSignatureTimestampMs(): number {
  return Date.now() + readSignatureClockOffsetMs();
}

export function updateSignatureClockOffset(serverTime: unknown, clientNow = Date.now()): boolean {
  const serverTimeMs = typeof serverTime === 'number' ? serverTime : Number(serverTime);
  if (!Number.isFinite(serverTimeMs) || serverTimeMs <= 0) {
    return false;
  }

  const nextOffset = Math.round(serverTimeMs - clientNow);
  const previousOffset = readSignatureClockOffsetMs();
  writeSignatureClockOffsetMs(nextOffset);
  return Math.abs(nextOffset - previousOffset) >= 1000;
}

export async function clearKeyPair(): Promise<void> {
  await useKeyStore(async () => {
    cachedKeys = null;
    await removePersistentStrings([PRIVATE_KEY_STORE_KEY, PUBLIC_KEY_STORE_KEY]);
  });
}

export interface SignatureHeaders {
  'X-Timestamp': string;
  'X-Nonce': string;
  'X-Signature': string;
  'X-Body-SHA256'?: string;
}

export async function signRequest(
  method: string,
  path: string,
  body?: string
): Promise<SignatureHeaders> {
  const { keyPair } = await getDeviceKeys();

  const timestamp = String(getSignatureTimestampMs());
  const nonce = crypto.randomUUID();
  const bodyHash = await sha256Hex(body ?? '');
  const signaturePath = normalizeSignaturePath(path);

  const stringToSign = [
    method.toUpperCase(),
    signaturePath,
    timestamp,
    nonce,
    bodyHash,
    ''
  ].join('\n');

  const signatureBuffer = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    keyPair.privateKey,
    new TextEncoder().encode(stringToSign)
  );

  const signatureBase64 = btoa(String.fromCharCode(...new Uint8Array(signatureBuffer)));

  const headers: SignatureHeaders = {
    'X-Timestamp': timestamp,
    'X-Nonce': nonce,
    'X-Signature': signatureBase64,
  };

  if (body) {
    headers['X-Body-SHA256'] = bodyHash;
  }

  return headers;
}

export async function signWebSocketParams(
  path: string
): Promise<{ ts: string; nonce: string; sig: string }> {
  const { keyPair } = await getDeviceKeys();

  const timestamp = String(getSignatureTimestampMs());
  const nonce = crypto.randomUUID();
  const bodyHash = await sha256Hex('');
  const signaturePath = normalizeSignaturePath(path);

  const stringToSign = [
    'GET',
    signaturePath,
    timestamp,
    nonce,
    bodyHash,
    ''
  ].join('\n');

  const signatureBuffer = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    keyPair.privateKey,
    new TextEncoder().encode(stringToSign)
  );

  const signatureBase64 = btoa(String.fromCharCode(...new Uint8Array(signatureBuffer)));

  return {
    ts: timestamp,
    nonce,
    sig: signatureBase64,
  };
}
