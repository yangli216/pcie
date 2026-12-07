// @vitest-environment jsdom
import { createApp, nextTick } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import VoiceCapsule from '@/features/voice-consultation/ui/VoiceCapsule.vue';
import { audioRecorder } from '@/services/audioRecorder';
import { createFlowbenchBridge } from './flowbenchBridge';

const spies = vi.hoisted(() => ({ speech: vi.fn(), save: vi.fn() }));
vi.mock('./config', () => ({ getTestModeConfig: () => ({ enabled: true, mockAudioCapture: true }) }));
vi.mock('@/services/aliyunSpeech', () => ({ RealtimeSpeechService: spies.speech }));
vi.mock('@/services/voiceRecordingStorage', () => ({ saveVoiceRecording: spies.save }));
vi.mock('@/services/operationTracker', () => ({ trackClick: vi.fn(), trackError: vi.fn() }));

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('replays stop → expand → edit → confirm on the real voice capsule with timed silent capture', async () => {
  const microphone = vi.fn();
  vi.stubGlobal('navigator', { ...navigator, mediaDevices: { getUserMedia: microphone } });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const stop = vi.fn();
  const root = document.createElement('div');
  document.body.append(root);
  const app = createApp(VoiceCapsule, { onStop: stop });
  const bridge = createFlowbenchBridge(document);
  try {
    vi.useFakeTimers();
    app.mount(root);
    await vi.advanceTimersByTimeAsync(2100);
    expect(audioRecorder.isRecording()).toBe(true);
    expect(root.querySelector('.timer')?.textContent).toBe('00:02');
    vi.useRealTimers();
    await bridge.handle('session', { mode: 'replay' });
    for (const title of ['结束接诊','展开']) {
      expect(await bridge.handle('perform', { action: 'click', target: { kind: 'button', attr: 'title', key: title }, timeoutMs: 500 })).toEqual({ ok: true });
    }
    expect(audioRecorder.isRecording()).toBe(false);
    expect(await bridge.handle('perform', { action: 'fill', target: { kind: 'input', attr: 'aria-label', key: '语音转写文字' }, value: '本次合成转写。' })).toEqual({ ok: true });
    expect(await bridge.handle('perform', { action: 'click', target: { kind: 'button', attr: 'text', key: '确认' }, timeoutMs: 500 })).toEqual({ ok: true });
    await nextTick();
    expect(stop).toHaveBeenCalledWith(expect.any(Blob), '本次合成转写。');
    const blob = stop.mock.calls[0][0] as Blob;
    expect(blob.type).toBe('audio/wav');
    const bytes = await new Promise<Uint8Array>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
      reader.onerror = reject;
      reader.readAsArrayBuffer(blob);
    });
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe('RIFF');
    expect(bytes.length).toBeGreaterThan(44);
    expect(bytes.slice(44).every(byte => byte === 0)).toBe(true);
    expect(microphone).not.toHaveBeenCalled();
    expect(spies.speech).not.toHaveBeenCalled();
  } finally {
    bridge.stop(); app.unmount(); root.remove();
  }
});
