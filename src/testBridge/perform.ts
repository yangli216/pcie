import { invoke, isTauri } from '@tauri-apps/api/core';
import { nextTick } from 'vue';
import { getTestModeConfig } from './config';
import { checkState, clinicalEditor, clinicalLine, committedText, locate, operable, validTarget, type Target } from './controls';

export class ControlError extends Error {
  constructor(readonly reason: string, message: string) { super(message); }
}

export type Action = 'click' | 'fill' | 'select' | 'check' | 'press';
export interface Step {
  action: Action;
  target: Target;
  value?: string;
  checked?: boolean;
  key?: string;
  timeoutMs?: number;
}

async function pause(ms: number): Promise<void> {
  if (isTauri()) {
    await invoke<void>('flowbench_test_sleep', { ms: Math.max(1, Math.ceil(ms)) });
  } else {
    await new Promise<void>(resolve => setTimeout(resolve, ms));
  }
}

function change(el: HTMLElement, event: string) {
  el.dispatchEvent(new Event(event, { bubbles: true, composed: true }));
}

function finishEdit(el: HTMLElement) {
  if (el.ownerDocument.activeElement === el) {
    el.blur();
  } else {
    el.dispatchEvent(new FocusEvent('blur'));
    el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  }
}

function validStep(step: Record<string, unknown>): step is Step & Record<string, unknown> {
  if (!validTarget(step.target)) return false;
  switch (step.action) {
    case 'click': return step.target.kind === 'button';
    case 'check': return step.target.kind === 'checkbox' && typeof step.checked === 'boolean';
    case 'select': return ['outpatient-select','select'].includes(step.target.kind) && typeof step.value === 'string';
    case 'fill': return ['annotated-textbox','outpatient-editable','input'].includes(step.target.kind) && typeof step.value === 'string';
    case 'press': return step.target.kind === 'input' && step.key === 'Enter';
    default: return false;
  }
}

export async function perform(doc: Document, payload: Record<string, unknown>, selectors: string, sessionActive: () => boolean) {
  if (isTauri() && !getTestModeConfig()?.enabled) throw new ControlError('session_required', '测试桥未启用');
  if (!validStep(payload)) throw new ControlError('invalid_request', '动作、目标或值无效');
  const step: Step = payload;
  const budget = typeof step.timeoutMs === 'number' && Number.isFinite(step.timeoutMs)
    ? Math.min(60000, Math.max(0, step.timeoutMs)) : 8000;
  const deadline = performance.now() + budget;

  async function nextFrame(): Promise<void> {
    // Vue updates on a microtask; a covered WKWebView may stop delivering frames.
    await nextTick();
    const left = deadline - performance.now();
    if (left > 0) await pause(Math.min(16, left));
  }

  async function waitFor(
    ready: (el: HTMLElement) => boolean = () => true,
    mismatch = 'disabled',
    requireOperable = true,
  ): Promise<HTMLElement> {
    let reason: string;
    do {
      if (!sessionActive()) throw new ControlError('session_changed', '录放会话已切换');
      const matches = locate(doc, step.target, selectors);
      reason = !matches.length ? 'not_found' : matches.length > 1 ? 'ambiguous' : 'disabled';
      if (matches.length === 1 && (!requireOperable || operable(matches[0]))) {
        if (ready(matches[0])) return matches[0];
        reason = mismatch;
      }
      const left = deadline - performance.now();
      if (left <= 0) break;
      await pause(Math.min(45, left));
    } while (performance.now() <= deadline);
    throw new ControlError(reason, ({
      not_found: '未找到可见目标', ambiguous: '有多个匹配目标', disabled: '目标不可操作',
      state_mismatch: '控件未提交期望的状态',
    } as Record<string, string>)[reason]);
  }

  let el = await waitFor();
  switch (step.action) {
    case 'click':
      el.click();
      break;
    case 'check': {
      const before = checkState(el);
      if (before === step.checked) break;
      el.click();
      await nextFrame();
      if (before === 'mixed') {
        // A partial group can select all on its first click. Wait for the Vue
        // update before deciding whether it still needs a click to clear it.
        el = await waitFor(node => checkState(node) !== 'mixed', 'state_mismatch');
        if (checkState(el) !== step.checked) {
          el.click();
          await nextFrame();
        }
      }
      await waitFor(node => checkState(node) === step.checked, 'state_mismatch', false);
      break;
    }
    case 'press':
      el.focus();
      for (const type of ['keydown','keyup']) {
        el.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
      }
      break;
    case 'select': {
      const select = el as HTMLSelectElement;
      const choices = Array.from(select.options).filter(o => !o.disabled && !o.closest('optgroup[disabled]'));
      const byValue = choices.filter(o => o.value === step.value);
      const found = byValue.length ? byValue : choices.filter(o => o.text === step.value);
      if (found.length !== 1) throw new ControlError(found.length ? 'ambiguous' : 'invalid_option', '字典值无法唯一匹配到可用选项');
      select.value = found[0].value;
      change(select, 'input');
      change(select, 'change');
      break;
    }
    case 'fill': {
      if (step.target.kind === 'annotated-textbox' && el.matches(clinicalLine)) {
        el.click();
        el = await waitFor(node => node.matches(clinicalEditor));
      }
      el.focus();
      const value = step.value!;
      if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
        el.value = value;
        change(el, 'input');
        change(el, 'change');
      } else {
        el.textContent = value;
        // ClinicalRecordAnnotatedText reads innerText. jsdom exposes it separately from textContent.
        if (el.matches(clinicalEditor) && el.innerText !== value) el.innerText = value;
        change(el, 'input');
      }
      finishEdit(el);
      if (step.target.kind === 'annotated-textbox') {
        await nextFrame();
        await waitFor(node => node.matches(clinicalLine) && committedText(node) === value.replace(/\u00a0/g, ' ').trim(), 'state_mismatch', false);
      }
      break;
    }
  }
  return { ok: true };
}
