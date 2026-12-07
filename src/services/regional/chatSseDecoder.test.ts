import { describe, expect, it } from 'vitest';
import fixture from '../llm/__fixtures__/ai-runtime.fixture.json';
import { createChatSseDecoder } from './chatSseDecoder';

describe('shared chat SSE contract', () => {
  for (const sample of fixture.cases.filter(item => item.input.protocol === 'chat-sse')) {
    it(sample.id, () => {
      const parts: string[] = [];
      const parser = createChatSseDecoder(value => parts.push(value));
      const utf8 = new TextDecoder(); const bytes = new TextEncoder().encode(sample.input.body);
      let offset = 0; let failure: unknown;
      try {
        if (sample.input.httpStatus !== 200 || !sample.input.contentType.includes('text/event-stream')) throw Error('HTTP boundary rejected');
        for (const size of sample.input.chunkByteLengths || [bytes.length]) {
          parser.push(utf8.decode(bytes.slice(offset, offset + size), { stream: true })); offset += size;
        }
        parser.push(utf8.decode()); parser.finish();
      } catch (error) { failure = error; }
      expect(parts.join('')).toBe(sample.expected.text);
      expect(parser.bodyDelivered).toBe(sample.expected.bodyDelivered);
      expect(failure ? 'failure' : 'success').toBe(sample.expected.outcome);
    });
  }
});
