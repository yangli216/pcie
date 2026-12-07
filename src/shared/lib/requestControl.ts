export const AI_REQUEST_TIMEOUT_MS = 180_000;
export const AI_STREAM_IDLE_TIMEOUT_MS = 60_000;

export type RequestFailureKind = 'cancelled' | 'timeout' | 'transport' | 'protocol' | 'consumer' | 'upstream';

/** Local control metadata only; never serialized into model messages. */
export class RequestFailure extends Error {
  bodyDelivered = false;
  requestId?: string;
  constructor(public readonly kind: RequestFailureKind, message: string, public readonly phase = '') {
    super(message);
    this.name = kind === 'cancelled' ? 'AbortError' : kind === 'timeout' ? 'TimeoutError' : 'RequestFailure';
  }
}

export function cancellationReason(signal: AbortSignal): Error {
  if (signal.reason instanceof RequestFailure) return signal.reason;
  return signal.reason?.name === 'TimeoutError'
    ? new RequestFailure('timeout', '本次生成已超时，请重试', 'total')
    : new RequestFailure('cancelled', '已取消本次生成');
}

export function checkRequestSignal(signal?: AbortSignal): void {
  if (signal?.aborted) throw cancellationReason(signal);
}

/** Native signing/shared catalog work may not support cancellation. Stop this waiter,
 * and keep handlers on the underlying promise so a late rejection is still consumed. */
export function waitForRequest<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = () => { cleanup(); reject(cancellationReason(signal)); };
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(value => { cleanup(); signal.aborted ? reject(cancellationReason(signal)) : resolve(value); },
      error => { cleanup(); reject(signal.aborted ? cancellationReason(signal) : error); });
    if (signal.aborted) abort();
  });
}

export function createRequestControl(options: { signal?: AbortSignal; timeoutMs?: number; timeoutMessage?: string } = {}) {
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? AI_REQUEST_TIMEOUT_MS;
  const abortFromParent = () => controller.abort(cancellationReason(options.signal!));
  if (options.signal?.aborted) abortFromParent();
  else options.signal?.addEventListener('abort', abortFromParent, { once: true });
  const timer = setTimeout(() => controller.abort(new RequestFailure('timeout',
    options.timeoutMessage ?? `本次生成超过 ${Math.round(timeoutMs / 1000)} 秒，请检查连接后重试`, 'total')), timeoutMs);
  return {
    signal: controller.signal,
    wait: <T>(promise: Promise<T>) => waitForRequest(promise, controller.signal),
    abort: (reason: RequestFailure = new RequestFailure('cancelled', '已取消本次生成')) => controller.abort(reason),
    dispose: () => { clearTimeout(timer); options.signal?.removeEventListener('abort', abortFromParent); },
  };
}

export function isRecoverableRequestFailure(error: unknown): boolean {
  if (error instanceof RequestFailure) return error.kind === 'transport' && !error.bodyDelivered;
  return error instanceof TypeError && /fetch|network|load failed/i.test(error.message);
}
