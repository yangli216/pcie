import { AI_STREAM_IDLE_TIMEOUT_MS, checkRequestSignal, createRequestControl, RequestFailure } from '@shared/lib/requestControl';
import { createChatSseDecoder } from './chatSseDecoder';
import { getActiveUpdateChannel } from '../updateConfig';
import {
  getCurrentClientVersion,
  isUpdateRequiredCode,
  notifyForceUpdateRequired,
} from '../updatePolicy';
import { signRequest, signWebSocketParams, updateSignatureClockOffset } from '../requestSigner';
import { getOrgCode, getRegionalBaseUrl } from './config';
import { getDeviceCode } from './device';
import {
  createRegionalRequestError,
  parseRegionalError,
  parseUnexpectedSseBody,
} from './errors';
import { refreshDeviceRegistrationWithToken, registerDevice } from './registration';
import { restoreCachedDeviceRegistration } from './registrationCache';
import {
  clearDeviceRegistration,
  getDeviceToken,
  setRegionalInitialized,
} from './storage';

export async function createRegionalWebSocketUrl(path: string): Promise<string> {
  const baseUrl = getRegionalBaseUrl();
  if (!baseUrl) throw new Error('区域化服务地址未配置');

  const deviceCode = await getDeviceCode();
  let token = getDeviceToken();
  if (!token) {
    await restoreCachedDeviceRegistration(deviceCode);
    token = getDeviceToken();
  }
  if (!token) {
    await registerDevice();
    token = getDeviceToken();
  }
  if (!token) {
    throw new Error('区域化设备令牌未初始化');
  }

  await refreshDeviceRegistrationWithToken(token);
  token = getDeviceToken() || token;

  const url = new URL(path, `${baseUrl}/`);
  url.protocol = baseUrl.startsWith('https://') ? 'wss:' : 'ws:';
  url.searchParams.set('token', token);
  url.searchParams.set('clientVersion', await getCurrentClientVersion());
  url.searchParams.set('updateChannel', getActiveUpdateChannel());

  const sigParams = await signWebSocketParams(path);
  url.searchParams.set('ts', sigParams.ts);
  url.searchParams.set('nonce', sigParams.nonce);
  url.searchParams.set('sig', sigParams.sig);

  return url.toString();
}

export async function createRegionalSSE(
  path: string,
  body: unknown,
  onChunk: (chunk: string) => void,
  signal?: AbortSignal,
  options: { timeoutMs?: number; idleTimeoutMs?: number } = {},
): Promise<void> {
  const control = createRequestControl({ signal, timeoutMs: options.timeoutMs });
  const idleMs = options.idleTimeoutMs ?? AI_STREAM_IDLE_TIMEOUT_MS;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let requestId: string | undefined;
  let phase = 'preparing';
  const decoder = createChatSseDecoder(onChunk);
  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => control.abort(new RequestFailure('timeout',
      `AI 响应已等待 ${Math.round(idleMs / 1000)} 秒，请检查连接后重试`, phase)), idleMs);
  };
  const run = async (allowAuthRetry: boolean, allowClockRetry: boolean): Promise<void> => {
    checkRequestSignal(control.signal);
    const baseUrl = getRegionalBaseUrl();
    if (!baseUrl) throw new Error('区域化服务地址未配置');
    const deviceCode = await control.wait(getDeviceCode());
    let token = getDeviceToken();
    if (!token) { await control.wait(restoreCachedDeviceRegistration(deviceCode)); token = getDeviceToken(); }
    if (!token) { await control.wait(registerDevice()); token = getDeviceToken(); }
    const clientVersion = await control.wait(getCurrentClientVersion());
    const updateChannel = getActiveUpdateChannel();
    requestId = crypto.randomUUID();
    const bodyStr = JSON.stringify(body);
    const signatureHeaders = await control.wait(signRequest('POST', path, bodyStr));
    checkRequestSignal(control.signal);
    phase = 'headers';
    resetIdle();
    let response: Response;
    try {
      response = await control.wait(fetch(`${baseUrl}${path}`, {
        method: 'POST', body: bodyStr, signal: control.signal,
        headers: {
          'Content-Type': 'application/json', 'X-Tenant-Id': getOrgCode(),
          'X-Request-Id': requestId, 'X-Client-Version': clientVersion, 'X-Update-Channel': updateChannel,
          ...(token ? { Authorization: `Bearer ${token}` } : {}), ...signatureHeaders,
        },
      }));
    } catch (error) {
      checkRequestSignal(control.signal);
      throw new RequestFailure('transport', '区域化流式服务暂时无法连接，请检查后台服务地址和网络后重试', phase);
    }
    if (!response.ok) {
      const text = await control.wait(response.text());
      clearTimeout(idleTimer);
      const info = parseRegionalError(text, `区域化流式请求失败（${response.status}）`);
      if (response.status === 401 && info.code === 'SIG-401' && allowClockRetry && updateSignatureClockOffset(info.timestamp)) {
        return run(allowAuthRetry, false);
      }
      if (response.status === 401 && allowAuthRetry) {
        setRegionalInitialized(false);
        if (info.code === 'SIG-401' && token) await control.wait(refreshDeviceRegistrationWithToken(token));
        else { clearDeviceRegistration(); await control.wait(registerDevice()); }
        return run(false, allowClockRetry);
      }
      if (response.status === 426 || isUpdateRequiredCode(info.code)) {
        notifyForceUpdateRequired({ channel: updateChannel, currentVersion: clientVersion, message: info.message });
      }
      throw createRegionalRequestError(info, `区域化流式请求失败（${response.status}）`, response.status, requestId);
    }
    if (!(response.headers.get('content-type') || '').includes('text/event-stream')) {
      const text = await control.wait(response.text());
      throw new RequestFailure('protocol', parseUnexpectedSseBody(text, '区域化服务返回了非流式响应'), 'headers');
    }
    reader = response.body?.getReader();
    if (!reader) throw new RequestFailure('protocol', '无法获取流式响应', 'headers');
    phase = 'stream';
    const utf8 = new TextDecoder('utf-8');
    while (!decoder.done) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try { chunk = await control.wait(reader.read()); } catch (error) {
        checkRequestSignal(control.signal);
        throw new RequestFailure('transport', 'AI 流式连接已中断，请检查连接后重试', phase);
      }
      if (chunk.done) { decoder.push(utf8.decode()); decoder.finish(); break; }
      if (chunk.value.length) resetIdle();
      decoder.push(utf8.decode(chunk.value, { stream: true }));
    }
  };
  try { await run(true, true); } catch (error) {
    if (error instanceof RequestFailure) {
      error.bodyDelivered = decoder.bodyDelivered;
      error.requestId = requestId;
    }
    throw error;
  } finally {
    clearTimeout(idleTimer);
    control.dispose();
    // Never await cancellation: a broken transport must not hold its caller open.
    if (reader) { void reader.cancel().catch(() => {}); reader.releaseLock(); }
    control.abort();
  }
}
