// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadTestModeConfig } from './config';
import { createFlowbenchBridge, startFlowbenchBridge } from './flowbenchBridge';

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke, isTauri: () => true }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ label: 'main', listen: native.listen }),
}));

const stopTarget = { kind: 'button', attr: 'title', key: '结束接诊' };
let bridge: ReturnType<typeof createFlowbenchBridge>;

async function loadMode(enabled: boolean, driver = true) {
  native.invoke.mockResolvedValueOnce(enabled ? { enabled, driverBridgeEnabled: driver } : null);
  await loadTestModeConfig();
}

// Advance only the native wait. A background WebView never delivers its animation frame.
function nativeClock(onSleep?: (count: number) => void) {
  let now = 0;
  const waits: number[] = [];
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  native.invoke.mockImplementation(async (command, { ms }) => {
    expect(command).toBe('flowbench_test_sleep');
    waits.push(ms);
    now += ms;
    onSleep?.(waits.length);
  });
  return waits;
}

beforeEach(async () => {
  native.invoke.mockReset();
  native.listen.mockReset().mockResolvedValue(() => {});
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
  bridge = createFlowbenchBridge(document);
  await bridge.handle('session', { mode: 'replay' });
});

afterEach(() => {
  bridge.stop();
  globalThis.dispatchEvent(new Event('pagehide'));
  document.head.querySelectorAll('style').forEach(style => style.remove());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('replay in a throttled WKWebView', () => {
  it('makes stuck morph and hidden content visible only in test mode, without registering a tokenless driver', async () => {
    // Vitest stubs CSS imports. Read the two shipped stylesheets to exercise their actual cascade.
    const { readFileSync } = await vi.importActual<{ readFileSync(path: string, encoding: 'utf8'): string }>('node:fs');
    const productionStyles = document.createElement('style');
    productionStyles.textContent = ['animations/morph.css', 'layouts/app-layout.css']
      .map(path => readFileSync('src/styles/' + path, 'utf8')).join('\n');
    document.head.append(productionStyles);
    document.body.innerHTML = '<div class="assistant-layer morph-enter-from"><div class="assistant-container is-content-hidden"><button title="结束接诊"></button></div></div>';
    const layer = document.querySelector<HTMLElement>('.assistant-layer')!;
    const content = document.querySelector<HTMLElement>('.assistant-container')!;
    const styleSelector = 'style[data-flowbench-test-style]';
    await loadMode(false);
    await startFlowbenchBridge();
    expect(document.head.querySelector(styleSelector)).toBeNull();
    expect(getComputedStyle(layer).opacity).toBe('0');
    expect(getComputedStyle(content).opacity).toBe('0');

    await loadMode(true, false);
    await startFlowbenchBridge();
    await startFlowbenchBridge();
    expect(document.head.querySelectorAll(styleSelector)).toHaveLength(1);
    expect(native.listen).not.toHaveBeenCalled();
    for (const state of ['morph-enter-from', 'morph-leave-to']) {
      layer.className = 'assistant-layer ' + state;
      expect(getComputedStyle(layer).opacity).toBe('1');
      expect(getComputedStyle(layer).transform).toBe('none');
      expect(getComputedStyle(content).opacity).toBe('1');
    }
    const clicked = vi.fn();
    content.querySelector('button')!.addEventListener('click', clicked);
    await loadMode(true);
    await startFlowbenchBridge();
    expect(native.listen).toHaveBeenCalledOnce();
    expect(await bridge.handle('perform', { action: 'click', target: stopTarget, timeoutMs: 0 })).toEqual({ ok: true });
    expect(clicked).toHaveBeenCalledOnce();
  });

  it('finds a button on the sixth native poll and confirms a checkbox after the Vue update', async () => {
    await loadMode(true);
    document.body.innerHTML = '<button title="结束接诊" disabled></button><label><input type="checkbox">合成项</label>';
    const button = document.querySelector('button')!;
    const clicked = vi.fn();
    button.addEventListener('click', clicked);
    const waits = nativeClock(count => { if (count === 6) button.disabled = false; });
    const browserTimer = vi.spyOn(globalThis, 'setTimeout');
    expect(await bridge.handle('perform', { action: 'click', target: stopTarget, timeoutMs: 400 })).toEqual({ ok: true });
    expect(waits).toEqual([45, 45, 45, 45, 45, 45]);
    expect(clicked).toHaveBeenCalledOnce();
    const check = { action: 'check', target: { kind: 'checkbox', attr: 'label', key: '合成项' } };
    expect(await bridge.handle('perform', { ...check, checked: true, timeoutMs: 60 })).toEqual({ ok: true });
    expect(waits[waits.length - 1]).toBe(16);
    expect(await bridge.handle('perform', { ...check, checked: false, timeoutMs: 7 })).toEqual({ ok: true });
    expect(waits[waits.length - 1]).toBe(7);
    expect(browserTimer).not.toHaveBeenCalled();
    expect(requestAnimationFrame).not.toHaveBeenCalled();
  });

  it.each(['not_found', 'disabled'])('reports blocked/%s at the shared deadline with no browser timer', async reason => {
    await loadMode(true);
    if (reason === 'disabled') document.body.innerHTML = '<button title="结束接诊" disabled></button>';
    const waits = nativeClock();
    const browserTimer = vi.spyOn(globalThis, 'setTimeout');
    const result = await bridge.handle('perform', { action: 'click', target: stopTarget, timeoutMs: 230 });
    expect(result).toMatchObject({ ok: false, status: 'blocked', error: reason });
    expect(waits).toEqual([45, 45, 45, 45, 45, 5]);
    expect(browserTimer).not.toHaveBeenCalled();
    expect(requestAnimationFrame).not.toHaveBeenCalled();
  });

  it('surfaces a failed native wait immediately without falling back to a WebView timer', async () => {
    await loadMode(true);
    native.invoke.mockRejectedValueOnce(new Error('native clock unavailable'));
    const browserTimer = vi.spyOn(globalThis, 'setTimeout');
    expect(await bridge.handle('perform', { action: 'click', target: stopTarget, timeoutMs: 30000 }))
      .toMatchObject({ ok: false, status: 'unknown' });
    expect(native.invoke).toHaveBeenLastCalledWith('flowbench_test_sleep', { ms: 45 });
    expect(browserTimer).not.toHaveBeenCalled();
  });
});
