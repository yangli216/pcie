import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRegionalSSE } from './realtime';
import { signRequest } from '../requestSigner';
import { RequestFailure } from '@shared/lib/requestControl';

vi.mock('../requestSigner', () => ({ signRequest: vi.fn(async () => ({ 'X-Signature': 'synthetic' })), updateSignatureClockOffset: vi.fn() }));
vi.mock('../updateConfig', () => ({ getActiveUpdateChannel: () => 'test' }));
vi.mock('../updatePolicy', () => ({ getCurrentClientVersion: async () => 'test' }));
vi.mock('./config', () => ({ getOrgCode: () => 'SYN', getRegionalBaseUrl: () => 'https://example.invalid' }));
vi.mock('./device', () => ({ getDeviceCode: async () => 'SYN-device' }));
vi.mock('./storage', () => ({ getDeviceToken: () => 'synthetic-token' }));
vi.mock('./registration', () => ({ registerDevice: vi.fn(), refreshDeviceRegistrationWithToken: vi.fn() }));
vi.mock('./registrationCache', () => ({ restoreCachedDeviceRegistration: vi.fn() }));

beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('fetch', vi.fn()); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); });
const content = 'data: {"choices":[{"delta":{"content":"咳嗽、感冒2天"}}]}\n\n';
function stream(text: string) {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(text)); }, cancel });
  vi.mocked(fetch).mockResolvedValue(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
  return cancel;
}

it('bounds a signing stall and never dispatches after a late signature', async () => {
  let finish!: (value: any) => void;
  vi.mocked(signRequest).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const pending = expect(createRegionalSSE('/v1/ai/chat', {}, vi.fn(), undefined, { timeoutMs: 100 })).rejects.toMatchObject({ kind: 'timeout' });
  await vi.advanceTimersByTimeAsync(100); await pending;
  finish({}); await vi.advanceTimersByTimeAsync(0);
  expect(fetch).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
});

it('bounds waiting for headers and aborts the actual fetch', async () => {
  vi.mocked(fetch).mockReturnValue(new Promise(() => {}));
  const pending = expect(createRegionalSSE('/v1/ai/chat', {}, vi.fn(), undefined, { idleTimeoutMs: 60 })).rejects.toMatchObject({ kind: 'timeout', phase: 'headers' });
  await vi.advanceTimersByTimeAsync(60); await pending;
  expect(vi.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps delivered text when a stream stalls, closes its reader and stops loading', async () => {
  const cancel = stream(content); const onChunk = vi.fn();
  const pending = expect(createRegionalSSE('/v1/ai/chat', {}, onChunk, undefined, { idleTimeoutMs: 60 })).rejects.toMatchObject({ kind: 'timeout', bodyDelivered: true, phase: 'stream' });
  await vi.advanceTimersByTimeAsync(60); await pending;
  expect(onChunk).toHaveBeenCalledExactlyOnceWith('咳嗽、感冒2天');
  expect(cancel).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0);
});

it('stops a pending read immediately on user cancellation', async () => {
  const cancel = stream(content); const controller = new AbortController();
  const pending = expect(createRegionalSSE('/v1/ai/chat', {}, vi.fn(), controller.signal)).rejects.toMatchObject({ kind: 'cancelled', bodyDelivered: true });
  await vi.advanceTimersByTimeAsync(0); controller.abort(); await pending;
  expect(cancel).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0);
});

it('does not swallow consumer errors or continue delivering later events', async () => {
  const cancel = stream(content + content + 'data: [DONE]\n\n');
  const onChunk = vi.fn(() => { throw Error('synthetic renderer failure'); });
  await expect(createRegionalSSE('/v1/ai/chat', {}, onChunk)).rejects.toMatchObject({ kind: 'consumer', bodyDelivered: true });
  expect(onChunk).toHaveBeenCalledOnce(); expect(cancel).toHaveBeenCalledOnce();
});

it('releases resources after DONE without waiting for EOF', async () => {
  const cancel = stream(content + 'data: [DONE]\n\n');
  await createRegionalSSE('/v1/ai/chat', {}, vi.fn());
  expect(cancel).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0);
});

it('preserves a parent total timeout classification', async () => {
  const controller = new AbortController(); stream(content);
  const pending = expect(createRegionalSSE('/v1/ai/chat', {}, vi.fn(), controller.signal)).rejects.toMatchObject({ kind: 'timeout', phase: 'total' });
  await vi.advanceTimersByTimeAsync(0); controller.abort(new RequestFailure('timeout', '总时限', 'total')); await pending;
});
