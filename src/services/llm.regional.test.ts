import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  regionalPost: vi.fn(),
  regionalGet: vi.fn(),
  createRegionalSSE: vi.fn(),
}));

vi.mock('./regionalClient', () => ({
  getCachedBootstrap: () => ({ llm: { model: 'managed-model', audioModel: 'managed-audio' } }),
  regionalPost: mocks.regionalPost,
  regionalGet: mocks.regionalGet,
  createRegionalSSE: mocks.createRegionalSSE,
  buildRegionalSpeechUploadPayload: vi.fn(async () => ({ audio: 'encoded', mimeType: 'audio/webm' })),
}));

vi.mock('./aiTrace', () => ({
  beginAiTrace: () => ({ traceId: 'trace-1', sessionId: 'session-1' }),
  failAiTrace: vi.fn(),
  finishAiTrace: vi.fn(),
  updateAiTraceRequestPayload: vi.fn(),
}));

import { chat, chatStream, chatStreamWithFallback, transcribeAudio } from './llm';
import { RequestFailure } from '@shared/lib/requestControl';
import { setFeedbackActor, clearFeedbackActor } from './feedbackContext';

describe('server-managed LLM routing', () => {
  beforeEach(() => {
    clearFeedbackActor();
    mocks.regionalPost.mockReset();
    mocks.createRegionalSSE.mockReset();
  });

  it('never replays or falls back after a delivered fragment, including whitespace', async () => {
    mocks.createRegionalSSE.mockImplementation(async (_path, _body, onChunk) => {
      onChunk(' '); throw new RequestFailure('transport', 'synthetic disconnect');
    });
    await expect(chatStreamWithFallback([{ role: 'user', content: 'synthetic' }], vi.fn())).rejects.toThrow('synthetic disconnect');
    expect(mocks.createRegionalSSE).toHaveBeenCalledOnce(); expect(mocks.regionalPost).not.toHaveBeenCalled();
  });

  it('shares the remaining deadline with a single zero-output fallback', async () => {
    vi.useFakeTimers();
    try {
      mocks.createRegionalSSE.mockImplementation(async () => {
        await new Promise(resolve => setTimeout(resolve, 70));
        throw new RequestFailure('transport', 'synthetic disconnect');
      });
      mocks.regionalPost.mockReturnValue(new Promise(() => {}));
      const pending = expect(chatStreamWithFallback([{ role: 'user', content: 'synthetic' }], vi.fn(), undefined,
        { maxRetries: 0, initialDelay: 0, maxDelay: 0, backoffMultiplier: 1 }, undefined, { timeoutMs: 100 })).rejects.toMatchObject({ kind: 'timeout' });
      await vi.advanceTimersByTimeAsync(70);
      expect(mocks.regionalPost).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(30); await pending;
      expect(mocks.regionalPost.mock.calls[0][3].aborted).toBe(true);
      expect(mocks.createRegionalSSE).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('cancels retry backoff without starting another request', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      mocks.createRegionalSSE.mockRejectedValue(new RequestFailure('transport', 'synthetic disconnect'));
      const pending = expect(chatStream([{ role: 'user', content: 'synthetic' }], vi.fn(), undefined,
        { maxRetries: 3, initialDelay: 1000, maxDelay: 1000, backoffMultiplier: 1 }, undefined,
        { signal: controller.signal })).rejects.toMatchObject({ kind: 'cancelled' });
      await vi.advanceTimersByTimeAsync(1); controller.abort(); await pending;
      await vi.advanceTimersByTimeAsync(3000);
      expect(mocks.createRegionalSSE).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('routes non-stream chat through the signed server endpoint', async () => {
    mocks.regionalPost.mockResolvedValue({ content: 'ok' });
    await expect(chat([{ role: 'user', content: 'hello' }])).resolves.toBe('ok');
    expect(mocks.regionalPost).toHaveBeenCalledWith('/v1/ai/chat', expect.objectContaining({ stream: false }), undefined, expect.any(AbortSignal));
  });

  it('routes streaming chat through the signed SSE endpoint', async () => {
    mocks.createRegionalSSE.mockImplementation(async (_path, _body, onChunk) => onChunk('chunk'));
    const chunks: string[] = [];
    await chatStream([{ role: 'user', content: 'hello' }], chunk => chunks.push(chunk));
    expect(mocks.createRegionalSSE).toHaveBeenCalledWith('/v1/ai/chat', expect.objectContaining({ stream: true }), expect.any(Function), expect.any(AbortSignal), { idleTimeoutMs: undefined });
    expect(chunks).toEqual(['chunk']);
  });

  it('preserves explicit zero temperature for voice streaming and fallback without changing default calls', async () => {
    mocks.createRegionalSSE.mockResolvedValue(undefined);
    mocks.regionalPost.mockResolvedValue({ content: 'ok' });
    const messages = [{ role: 'user' as const, content: 'sample' }];
    await chatStream(messages, vi.fn(), undefined, undefined, undefined, { temperature: 0 });
    await chat(messages, undefined, undefined, undefined, { temperature: 0 });
    expect(mocks.createRegionalSSE.mock.calls[0][1].temperature).toBe(0);
    expect(mocks.regionalPost.mock.calls[0][1].temperature).toBe(0);
    await chatStream(messages, vi.fn());
    await chat(messages);
    expect(mocks.createRegionalSSE.mock.calls[1][1]).not.toHaveProperty('temperature');
    expect(mocks.regionalPost.mock.calls[1][1]).not.toHaveProperty('temperature');
  });

  it('forwards the business action and title for server-side latency logs', async () => {
    mocks.regionalPost.mockResolvedValue({ content: 'ok' });

    await chat([{ role: 'user', content: 'hello' }], undefined, undefined, undefined, {
      traceContext: {
        scene: 'current-information-medication',
        sourceModule: 'voice_treatment_recommendation',
        operationAction: 'assess_medication_with_current_information',
        title: '医生主动基于现有信息评估用药',
      },
    });

    expect(mocks.regionalPost).toHaveBeenCalledWith(
      '/v1/ai/chat',
      expect.objectContaining({
        operationAction: 'assess_medication_with_current_information',
        operationTitle: '医生主动基于现有信息评估用药',
      }),
      undefined, expect.any(AbortSignal),
    );
  });

  it('enables web search only for the assistant streaming scene', async () => {
    mocks.createRegionalSSE.mockResolvedValue(undefined);

    await chatStream([{ role: 'user', content: 'latest guidance' }], vi.fn(), undefined, undefined, undefined, {
      enableWebSearch: true,
      traceContext: {
        scene: 'chat-stream',
        sourceModule: 'chat_panel',
      },
    });

    expect(mocks.createRegionalSSE).toHaveBeenCalledWith(
      '/v1/ai/chat',
      expect.objectContaining({ enableSearch: true, stream: true }),
      expect.any(Function), expect.any(AbortSignal), { idleTimeoutMs: undefined },
    );
  });

  it('rejects web search intent outside the assistant streaming scene', async () => {
    mocks.createRegionalSSE.mockResolvedValue(undefined);

    await chatStream([{ role: 'user', content: 'clinical task' }], vi.fn(), undefined, undefined, undefined, {
      enableWebSearch: true,
      traceContext: {
        scene: 'voice-intent-recognition',
        sourceModule: 'voice_consultation',
      },
    });

    expect(mocks.createRegionalSSE).toHaveBeenCalledWith(
      '/v1/ai/chat',
      expect.objectContaining({ enableSearch: false, stream: true }),
      expect.any(Function), expect.any(AbortSignal), { idleTimeoutMs: undefined },
    );
  });

  it('keeps web search disabled by default', async () => {
    mocks.createRegionalSSE.mockResolvedValue(undefined);

    await chatStream([{ role: 'user', content: 'hello' }], vi.fn(), undefined, undefined, undefined, {
      traceContext: {
        scene: 'chat-stream',
        sourceModule: 'chat_panel',
      },
    });

    expect(mocks.createRegionalSSE).toHaveBeenCalledWith(
      '/v1/ai/chat',
      expect.objectContaining({ enableSearch: false, stream: true }),
      expect.any(Function), expect.any(AbortSignal), { idleTimeoutMs: undefined },
    );
  });

  it('captures actor identity for assistant calls through existing signed exits only', async () => {
    mocks.createRegionalSSE.mockResolvedValue(undefined);
    mocks.regionalPost.mockResolvedValue({ content: 'ok' });
    setFeedbackActor({ doctorId: 'd1', doctorName: '张医生', hisOrgId: 'his1', orgName: '社区医院' });
    await chatStream([{ role: 'user', content: '提问' }], vi.fn(), undefined, undefined, undefined, {
      traceContext: { scene: 'chat-stream', sourceModule: 'chat_panel' },
    });
    expect(mocks.createRegionalSSE.mock.calls[0][1]).toMatchObject({ doctorId: 'd1', doctorName: '张医生', hisOrgId: 'his1', hisOrgName: '社区医院' });
    clearFeedbackActor();
    await chatStream([{ role: 'user', content: '提问' }], vi.fn(), undefined, undefined, undefined, {
      traceContext: { scene: 'chat-stream', sourceModule: 'chat_panel' },
    });
    expect(mocks.createRegionalSSE.mock.calls[1][1].doctorName).toBeUndefined();
    await chat([{ role: 'user', content: '其他场景' }]);
    expect(mocks.regionalPost.mock.calls[0][1]).not.toHaveProperty('doctorName');
  });

  it('routes transcription through the signed server endpoint', async () => {
    mocks.regionalPost.mockResolvedValue({ text: 'transcript' });
    const blob = new Blob(['audio'], { type: 'audio/webm' });
    await expect(transcribeAudio(blob)).resolves.toBe('transcript');
    expect(mocks.regionalPost).toHaveBeenCalledWith('/v1/ai/speech/transcribe', expect.objectContaining({ audio: 'encoded' }));
  });
});
