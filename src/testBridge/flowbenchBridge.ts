import { invoke } from '@tauri-apps/api/core';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { nextTick } from 'vue';
import {
  checkState, clinicalLine, constraints, controlSelector, describe, diagnosisCard, isSensitive, locate, readValue, titleOf,
} from './controls';
import { ControlError, perform, type Action, type Step } from './perform';
import { getTestModeConfig } from './config';

interface RecordedEvent {
  label: string;
  at: number;
  payload: Step;
  input?: { action: Action; value: string | boolean; constraints: Record<string, unknown> };
}

interface Command {
  commandId: string;
  expiresAt: number;
  action: 'session' | 'perform' | 'drain' | 'status';
  payload: Record<string, unknown> | null;
}

export function createFlowbenchBridge(doc: Document, trusted: (event: Event) => boolean = e => e.isTrusted) {
  let mode: 'record' | 'replay' | null = null;
  let selectors = '';
  let problem = '';
  let generation = 0;
  let performing = false;
  let queue: Promise<RecordedEvent | null>[] = [];
  let pending: { el: HTMLElement; event: RecordedEvent } | null = null;
  const types = ['click','input','change','focusout','blur','keydown'];

  function enqueue(entry: RecordedEvent | Promise<RecordedEvent | null>) {
    if (queue.length >= 1000) { problem = '待取录制步骤超过 1000 条'; return; }
    queue.push(Promise.resolve(entry));
  }
  function flush() {
    if (pending && !isSensitive(pending.el, selectors)) enqueue(pending.event);
    pending = null;
  }
  function stop() {
    generation++;
    mode = null;
    for (const type of types) doc.removeEventListener(type, record, true);
    doc.defaultView?.removeEventListener('blur', flush);
    pending = null;
    queue = [];
    problem = '';
    performing = false;
  }

  function record(event: Event) {
    if (mode !== 'record' || !trusted(event) || problem) return;
    const raw = event.composedPath()[0];
    if (!(raw instanceof Element)) return;
    if (event.type === 'focusout' || event.type === 'blur') {
      if (pending?.el.contains(raw)) flush();
      return;
    }
    const el = raw.closest<HTMLElement>(controlSelector);
    // Clicking the paragraph to mount its editor is part of the ensuing fill.
    if (!el || isSensitive(raw, selectors) || isSensitive(el, selectors)) return;
    const line = raw.closest(clinicalLine);
    if (event.type === 'click' && line && !line.contains(el)) return;
    const target = describe(el);
    if (!target) {
      if (event.type === 'input' || event.type === 'change' || (event.type === 'click' && el.matches('button,[role="button"]'))) {
        flush();
        problem = '该控件缺少稳定的录放定位';
      }
      return;
    }
    const check = target.kind === 'checkbox';
    const nativeCheck = check && el instanceof HTMLInputElement;
    const select = el instanceof HTMLSelectElement;
    const button = target.kind === 'button';
    let action: Action;
    if (event.type === 'keydown') {
      const key = event as KeyboardEvent;
      if (key.key !== 'Enter' || key.isComposing || target.kind !== 'input' || !(el instanceof HTMLInputElement)) return;
      action = 'press';
    } else if (check) {
      if (event.type !== (nativeCheck ? 'change' : 'click')) return;
      action = 'check';
    } else if (select) {
      if (event.type !== 'change') return;
      action = 'select';
    } else if (button) {
      if (event.type !== 'click') return;
      action = 'click';
    } else {
      if (!['input','change'].includes(event.type)) return;
      action = 'fill';
    }
    if (pending && (pending.el !== el || action !== 'fill')) flush();
    if (locate(doc, target, selectors).length !== 1) {
      problem = '录制的控件不可见或存在多个匹配';
      return;
    }
    const title = titleOf(target, el);
    const entry: RecordedEvent = {
      label: title, at: performance.timeOrigin + performance.now(), payload: { action, target },
    };
    if (action === 'fill' || action === 'select') {
      entry.label = (select ? '选择「' : '编辑「') + title + '」';
      entry.input = { action, value: readValue(el), constraints: constraints(el) };
      if (action === 'fill') { pending = { el, event: entry }; return; }
    }
    if (action === 'press') entry.payload.key = 'Enter';
    if (action === 'check') {
      const epoch = generation;
      const originalDiagnosisState = el.matches(diagnosisCard) ? checkState(el) : null;
      // Capture runs before the Vue click handler (including @click.stop). Reserve its
      // place now, then sample aria-checked after the handler's scheduled DOM patch.
      enqueue(Promise.resolve().then(() => nextTick()).then(() => {
        if (generation !== epoch) return null;
        const matches = locate(doc, target, selectors);
        if (matches.length !== 1) { problem = '勾选后无法核对控件状态'; return null; }
        const value = checkState(matches[0]) === true;
        if (originalDiagnosisState === value) return null;
        entry.payload.checked = value;
        entry.input = { action, value, constraints: { type: 'checkbox' } };
        entry.label = (value ? '勾选回写项「' : '取消勾选「') + title + '」';
        return entry;
      }));
      return;
    }
    enqueue(entry);
  }

  function session(payload: Record<string, unknown>) {
    stop();
    if (payload.mode !== 'record' && payload.mode !== 'replay') throw new ControlError('invalid_request', '会话模式无效');
    const list = payload.sensitiveSelectors === undefined ? [] : payload.sensitiveSelectors;
    if (!Array.isArray(list) || !list.every(s => typeof s === 'string' && s.trim())) {
      throw new ControlError('invalid_request', '敏感控件选择器无效');
    }
    try { for (const selector of list) doc.querySelector(selector); }
    catch { throw new ControlError('invalid_request', '敏感控件选择器无效'); }
    selectors = list.join(',');
    mode = payload.mode;
    if (mode === 'record') {
      for (const type of types) doc.addEventListener(type, record, true);
      doc.defaultView?.addEventListener('blur', flush);
    }
    return { ok: true };
  }

  async function handle(action: Command['action'], payload: Record<string, unknown> = {}) {
    try {
      if (action === 'status') {
        const data = doc.querySelector<HTMLElement>('#main-content')?.dataset;
        return { currentView: data?.flowbenchView || null, consultationId: data?.flowbenchConsultation || null,
          visitId: data?.flowbenchVisit || null, requestId: data?.flowbenchRequest || null };
      }
      if (action === 'session') return session(payload);
      if (action === 'drain' && mode === 'record') {
        if (payload.final) flush();
        const events = (await Promise.all(queue.splice(0))).filter((event): event is RecordedEvent => event !== null);
        return { problem, events };
      }
      if (action !== 'perform' || mode !== 'replay') throw new ControlError('session_required', '需要先启动对应的录放会话');
      if (performing) throw new ControlError('busy', '上一条重放动作仍在执行');
      const epoch = generation;
      performing = true;
      try {
        return await perform(doc, payload, selectors, () => generation === epoch);
      } finally {
        if (generation === epoch) performing = false;
      }
    } catch (error) {
      if (error instanceof ControlError) {
        const status = error.reason === 'state_mismatch' ? 'unknown' : 'blocked';
        return { ok: false, status, error: error.reason, message: error.message };
      }
      return { ok: false, status: 'unknown', error: 'unknown', message: '主窗口无法确认动作结果' };
    }
  }

  return { handle, stop };
}

export async function startFlowbenchBridge() {
  const config = getTestModeConfig();
  if (!config?.enabled) return;
  const window = getCurrentWebviewWindow();
  if (window.label !== 'main') return;
  if (!document.head.querySelector('style[data-flowbench-test-style]')) {
    const style = document.createElement('style');
    style.setAttribute('data-flowbench-test-style', '');
    style.textContent = `
      *, *::before, *::after {
        transition-duration: 0s !important;
        transition-delay: 0s !important;
        animation-duration: 0s !important;
        animation-delay: 0s !important;
      }
      .morph-enter-from, .morph-leave-to, .is-content-hidden {
        opacity: 1 !important;
        transform: none !important;
      }`;
    document.head.append(style);
  }
  if (!config.driverBridgeEnabled) return;
  const bridge = createFlowbenchBridge(document);
  const unlisten = await window.listen<Command>('flowbench-test-command', async ({ payload: command }) => {
    const remaining = command.expiresAt - Date.now();
    let result;
    if (remaining <= 0) {
      result = { ok: false, status: 'unknown', error: 'unknown', message: '主窗口收到指令时已超时' };
    } else if (command.action === 'session' && !document.querySelector('[data-flowbench-view]')) {
      result = { ok: false, status: 'unknown', error: 'bridge_not_ready', message: '主窗口正在初始化' };
    } else {
      const payload = command.payload || {};
      if (command.action === 'perform') payload.timeoutMs = Math.min(Number(payload.timeoutMs), Math.max(0, remaining - 100));
      result = await bridge.handle(command.action, payload);
    }
    // Late replies after navigation or timeout have no pending Rust receiver.
    await invoke('flowbench_test_command_result', { commandId: command.commandId, result }).catch(() => {});
  });
  globalThis.addEventListener('pagehide', () => { unlisten(); bridge.stop(); }, { once: true });
}
