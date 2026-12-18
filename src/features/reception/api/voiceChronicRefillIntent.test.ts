import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatFast } from '@services/llm';
import { classifyVoiceChronicRefillIntent } from './voiceChronicRefillIntent';

vi.mock('@services/llm', () => ({ chatFast: vi.fn() }));
const chat = vi.mocked(chatFast);
const conditions = [
  {
    id: 'bp',
    diagnosis: '原发性高血压',
    diagnosisGroup: '高血压',
    medications: ['苯磺酸氨氯地平片'],
    internalField: '不发送',
  },
  {
    id: 'copd',
    diagnosis: '慢性阻塞性肺疾病II级',
    diagnosisGroup: '慢性阻塞性肺疾病',
    medications: [],
  },
];

afterEach(() => {
  chat.mockReset();
  vi.useRealTimers();
});

describe('classifyVoiceChronicRefillIntent', () => {
  it('sends the full dialogue and only the candidate identities to the single decision request', async () => {
    const response = '{"intent":"chronic","conditionIds":["bp"]}';
    chat.mockResolvedValueOnce(response);
    const transcript = '医生：今天开什么？\n患者：那血压药，吃完了再开点。';
    await expect(classifyVoiceChronicRefillIntent(transcript, conditions)).resolves.toBe(response);
    expect(chat).toHaveBeenCalledOnce();
    const [messages, , retry, , config] = chat.mock.calls[0];
    expect(JSON.parse(messages[1].content)).toEqual({
      transcript,
      conditions: [
        { id: 'bp', diagnosis: '原发性高血压', diagnosisGroup: '高血压', medications: ['苯磺酸氨氯地平片'] },
        { id: 'copd', diagnosis: '慢性阻塞性肺疾病II级', diagnosisGroup: '慢性阻塞性肺疾病' },
      ],
    });
    expect(retry?.maxRetries).toBe(0);
    expect(config?.temperature).toBe(0);
  });

  it('falls back without retrying on request failure', async () => {
    chat.mockRejectedValueOnce(new Error('service unavailable'));
    await expect(classifyVoiceChronicRefillIntent('来院配药', conditions)).resolves.toBeNull();
    expect(chat).toHaveBeenCalledOnce();
  });

  it('unblocks ordinary voice and aborts a slow request after six seconds', async () => {
    vi.useFakeTimers();
    chat.mockImplementationOnce(() => new Promise(() => undefined));
    const result = classifyVoiceChronicRefillIntent('来院配药', conditions);
    const signal = chat.mock.calls[0][4]?.signal;
    await vi.advanceTimersByTimeAsync(5999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBeNull();
    expect(signal?.aborted).toBe(true);
  });
});
