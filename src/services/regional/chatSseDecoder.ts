import { RequestFailure } from '@shared/lib/requestControl';

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Decode SSE event boundaries separately from the consumer; consumer errors must escape. */
export function createChatSseDecoder(onChunk: (chunk: string) => void) {
  let buffer = '';
  let data: string[] = [];
  let sawContent = false;
  let done = false;
  let bodyDelivered = false;
  const invalid = () => new RequestFailure('protocol', 'AI 流式响应格式异常，请重试');
  function dispatch() {
    if (!data.length || done) return;
    const value = data.join('\n');
    data = [];
    if (value === '[DONE]') {
      if (!sawContent) throw invalid();
      done = true;
      return;
    }
    let frame: unknown;
    try { frame = JSON.parse(value); } catch { throw invalid(); }
    if (!object(frame)) throw invalid();
    if ('error' in frame) {
      if (!object(frame.error) || typeof frame.error.message !== 'string' || !frame.error.message.trim()) throw invalid();
      throw new RequestFailure('upstream', frame.error.message);
    }
    if ('usage' in frame && frame.usage !== null && !object(frame.usage)) throw invalid();
    if ('choices' in frame) {
      if (!Array.isArray(frame.choices)) throw invalid();
      for (const choice of frame.choices) {
        if (!object(choice)) throw invalid();
        if ('finish_reason' in choice && choice.finish_reason !== null && typeof choice.finish_reason !== 'string') throw invalid();
        if (!('delta' in choice)) continue;
        if (!object(choice.delta)) throw invalid();
        if ('role' in choice.delta && typeof choice.delta.role !== 'string') throw invalid();
        const content = choice.delta.content;
        if (content === null || content === undefined) continue;
        if (typeof content !== 'string') throw invalid();
        sawContent = true;
        if (content.length) {
          bodyDelivered = true;
          try { onChunk(content); } catch (error) {
            throw new RequestFailure('consumer', error instanceof Error ? error.message : '生成结果处理失败');
          }
        }
      }
    }
  }
  function line(value: string) {
    if (!value) { dispatch(); return; }
    if (value.startsWith(':')) return;
    const colon = value.indexOf(':');
    const field = colon < 0 ? value : value.slice(0, colon);
    if (field !== 'data') return;
    let payload = colon < 0 ? '' : value.slice(colon + 1);
    if (payload.startsWith(' ')) payload = payload.slice(1);
    data.push(payload);
  }
  function drain(final = false) {
    while (!done) {
      const match = /\r\n|\r|\n/u.exec(buffer);
      if (!match || (!final && match[0] === '\r' && match.index === buffer.length - 1)) break;
      const value = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      line(value);
    }
  }
  return {
    get done() { return done; }, get bodyDelivered() { return bodyDelivered; },
    push(chunk: string) { buffer += chunk; drain(); },
    finish() {
      drain(true);
      if (buffer) { line(buffer); buffer = ''; }
      dispatch();
      if (!done) throw new RequestFailure('protocol', 'AI 流式响应已中断，生成未完成');
    },
  };
}
