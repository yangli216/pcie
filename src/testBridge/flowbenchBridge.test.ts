// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, ref, reactive, nextTick, type App, type VNode } from 'vue';
import { createFlowbenchBridge } from './flowbenchBridge';
import OutpatientEmrTemplatePreview from '@/features/outpatient-emr/ui/OutpatientEmrTemplatePreview.vue';
import VoiceOutpatientEmrRecord from '@/features/outpatient-emr/ui/VoiceOutpatientEmrRecord.vue';
import ClinicalRecordAnnotatedText from '@/features/consultation-result/ui/ClinicalRecordAnnotatedText.vue';
import DiagnosisCard from '@/features/consultation-result/ui/DiagnosisRecommendationCard.vue';
import ScopeSelector from '@/features/consultation-result/ui/ClinicalResultWritebackScopeSelector.vue';
import { parseOutpatientEmrTemplate } from '@/features/outpatient-emr/lib/outpatientEmrTemplate';
import html from '@/test/template-parsing/fixtures/his-internal-medicine-template.html?raw';
import definition from '@/test/template-parsing/fixtures/his-internal-medicine-template.json?raw';

let app: App | undefined;
let bridge: ReturnType<typeof createFlowbenchBridge>;

beforeEach(() => { bridge = createFlowbenchBridge(document, () => true); });
afterEach(() => { bridge.stop(); app?.unmount(); app = undefined; document.body.replaceChildren(); });

async function mount(render: () => VNode) {
  const root = document.createElement('div');
  document.body.append(root);
  app = createApp({ render });
  app.mount(root);
  await nextTick();
}

async function session(mode: 'record' | 'replay', sensitiveSelectors?: string[]) {
  expect(await bridge.handle('session', { mode, sensitiveSelectors })).toEqual({ ok: true });
}
async function drain(final = true) {
  const reply = await bridge.handle('drain', { final });
  if (!('events' in reply) || !reply.events) throw Error('drain failed');
  expect(reply.problem).toBe('');
  return reply.events;
}
const run = (step: Record<string, unknown>) => bridge.handle('perform', { timeoutMs: 200, ...step });
const event = (el: HTMLElement, type: string) => el.dispatchEvent(new Event(type, { bubbles: true }));
const get = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

describe('PCIE WebView recording and replay', () => {
  it('records the real template overlay select and collapses edits, then updates the Vue field values', async () => {
    const parsed = parseOutpatientEmrTemplate(html, definition, ['主诉文本','痰声标志']);
    const values = reactive<Record<string, string>>({ 主诉文本: '', 痰声标志: '无' });
    await mount(() => h(OutpatientEmrTemplatePreview, { sanitizedHtml: parsed.sanitizedHtml, fields: parsed.targetFields,
      fieldValues: values, onUpdateField: (id: string, value: string) => { values[id] = value; } }));
    await session('record');
    const select = get<HTMLSelectElement>('select');
    select.style.opacity = '0';
    select.value = '有';
    event(select, 'input'); event(select, 'change');
    const editor = get('[data-outpatient-emr-field-id="主诉文本"]');
    for (const text of ['合成', '合成正文']) { editor.textContent = text; event(editor, 'input'); }
    event(editor, 'focusout');
    const steps = await drain();
    expect(steps).toHaveLength(2);
    expect(steps[0]).toMatchObject({ payload: { action: 'select', target: { kind: 'outpatient-select', fieldId: '痰声标志' } },
      input: { action: 'select', value: '有', constraints: { type: 'select', options: expect.arrayContaining(['有','无']) } } });
    expect(steps[1]).toMatchObject({ payload: { action: 'fill', target: { kind: 'outpatient-editable', fieldId: '主诉文本' } }, input: { value: '合成正文' } });
    await session('replay');
    expect(await run({ ...steps[0].payload, value: '不存在' })).toMatchObject({ error: 'invalid_option' });
    expect(await run({ ...steps[0].payload, value: '无' })).toEqual({ ok: true });
    expect(await run({ ...steps[1].payload, value: '合成复跑\n第二行' })).toEqual({ ok: true });
    expect(values).toEqual({ 痰声标志: '无', 主诉文本: '合成复跑\n第二行' });
  });

  it.each([false, true])('folds lazy paragraph activation into a fill and verifies committed text (commitOnBlur=%s)', async commitOnBlur => {
    const text = ref('合成原值');
    await mount(() => h('div', { 'data-outpatient-emr-field-id': 'chief' }, [
      h(ClinicalRecordAnnotatedText, { title: '主诉', modelValue: text.value, placeholder: '填写', facts: [], suggestions: [],
        commitOnBlur, 'onUpdate:modelValue': v => { text.value = v; } }),
    ]));
    await session('record');
    get('.clinical-record-line label').click();
    await nextTick();
    const editor = get('.clinical-record-editable');
    editor.innerText = '两行\n合成文本';
    event(editor, 'input'); editor.blur();
    await nextTick();
    const steps = await drain();
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ label: '编辑「主诉」', payload: { target: { kind: 'annotated-textbox', title: '主诉', fieldId: 'chief' } },
      input: { value: '两行\n合成文本' } });
    await session('replay');
    expect(await run({ ...steps[0].payload, value: '改写\n<b>纯文本</b>' })).toEqual({ ok: true });
    expect(text.value).toBe('改写\n<b>纯文本</b>');
    expect(document.querySelector('.clinical-record-editable')).toBeNull();
    expect(document.querySelector('.clinical-record-line b')).toBeNull();
    expect(await run({ action: 'fill', target: { kind: 'annotated-textbox', title: '主诉' }, value: '' })).toEqual({ ok: true });
    expect(text.value).toBe('');
  });

  it('keeps clinical annotation and popup buttons as clicks inside a voice record', async () => {
    const parsed = parseOutpatientEmrTemplate(html, definition, ['主诉文本']);
    await mount(() => h(VoiceOutpatientEmrRecord, {
      title: '主诉', field: parsed.targetFields[0], value: '咳嗽。', source: 'doctor',
      factHighlights: [{ id: 'cough', field: 'historyOfPresentIllness', text: '咳嗽', source: 'template-context', polarity: 'positive' }],
    }));
    await session('record');
    get('button.clinical-record-annotation').click();
    await nextTick();
    get('button.clinical-record-popover-close').click();
    const steps = await drain();
    expect(steps.map(e => e.payload.action)).toEqual(['click','click']);
    expect(steps[1].payload.target).toMatchObject({ attr: 'aria-label', key: '关闭事实说明' });
  });

  it('records Vue checkbox state after the click and resolves the same labels after counter changes', async () => {
    const selected = ref(false), count = ref(2), field = ref(true);
    const toggle = vi.fn(() => { selected.value = !selected.value; });
    await mount(() => h(ScopeSelector, { open: true, disabled: false, recordExpanded: true,
      recordFields: [{ key: 'history', label: '既往史', available: true, selected: field.value, isNew: true }],
      recordGroupChecked: false, recordGroupIndeterminate: true, recordSelectionSummary: '1/2 项',
      diagnosisAvailable: true, diagnosisSelected: selected.value, diagnosisCount: count.value,
      medicineAvailable: false, medicineSelected: false, medicineCount: 0,
      clinicalOrdersAvailable: false, clinicalOrdersSelected: false, clinicalOrdersCount: 0,
      selectedOptionCount: count.value, availableOptionCount: 9, allAvailableSelected: false,
      partialSelection: false, creatingPartialRecord: false,
      onToggleDiagnosis: toggle, onToggleRecordField: () => { field.value = !field.value; } }));
    await session('record');
    get('.writeback-scope-trigger-count').click();
    Array.from(document.querySelectorAll<HTMLElement>('strong')).find(el => el.textContent === '诊断')!.click();
    get('.writeback-scope-check-row.is-field').click();
    const steps = await drain();
    expect(steps.map(e => e.payload.target)).toEqual([
      { kind: 'button', attr: 'text', key: '选择回写' }, { kind: 'checkbox', attr: 'label', key: '诊断' },
      { kind: 'checkbox', attr: 'label', key: '既往史' },
    ]);
    expect(steps.map(e => e.payload.checked)).toEqual([undefined, true, false]);
    count.value = 8;
    await session('replay');
    expect(await run({ ...steps[0].payload })).toEqual({ ok: true });
    expect(await run({ ...steps[1].payload })).toEqual({ ok: true });
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(await run({ ...steps[1].payload, checked: false })).toEqual({ ok: true });
    expect(selected.value).toBe(false);
  });

  it('records actual diagnosis card selection independently of its nested action buttons', async () => {
    const selected = ref(false);
    const diagnosis = { code: 'SYN001', name: '合成诊断', rate: '82%', rationale: '合成依据' };
    await mount(() => h(DiagnosisCard, { diag: diagnosis, selected: selected.value, onToggle: () => { selected.value = !selected.value; } }));
    await session('record');
    get('.card-title').click();
    await nextTick();
    get('button[aria-label="查看诊断依据"]').click();
    const steps = await drain();
    expect(steps.map(item => item.payload.action)).toEqual(['check', 'click']);
    expect(steps[0].payload).toEqual({ action: 'check', target: { kind: 'checkbox', attr: 'label', key: '合成诊断' }, checked: true });
    await session('replay');
    expect(await run({ ...steps[0].payload, checked: false })).toEqual({ ok: true });
    expect(selected.value).toBe(false);
  });

  it('clears a partially selected group through its real click behavior and ignores count badges', async () => {
    const state = ref<boolean | 'mixed'>('mixed');
    const clicks = vi.fn(() => { state.value = state.value !== true; });
    await mount(() => h('button', { role: 'checkbox', 'aria-checked': state.value, onClick: clicks },
      [h('span', '合成分组'), h('small', '2 项'), h('small', '新增')]));
    await session('replay');
    const step = { action: 'check', checked: false, target: { kind: 'checkbox', attr: 'label', key: '合成分组' } };
    expect(await run(step)).toEqual({ ok: true });
    expect(state.value).toBe(false);
    expect(await run(step)).toEqual({ ok: true });
    expect(clicks).toHaveBeenCalledTimes(2);
  });

  it('honors trust and sensitive selectors on recording and replay, including associated labels', async () => {
    document.body.innerHTML = '<input type="password" id="p"><input id="otp" autocomplete="one-time-code"><div class="masked"><textarea id="x"></textarea></div><label>API Key<input id="key"></label><input aria-label="服务 token"><input id="verify" name="verificationCode"><input id="otpEntry"><button id="b">公开</button>';
    const production = createFlowbenchBridge(document);
    await production.handle('session', { mode: 'record' });
    get('#b').click();
    expect(await production.handle('drain', { final: true })).toEqual({ problem: '', events: [] });
    production.stop();
    await session('record', ['.masked']);
    document.querySelectorAll<HTMLElement>('input,textarea').forEach(el => event(el, 'input'));
    expect(await drain()).toEqual([]);
    await session('replay', ['.masked']);
    for (const key of ['p','otp','x','key','verify','otpEntry']) {
      expect(await run({ action: 'fill', target: { kind: 'input', attr: 'id', key }, value: 'synthetic', timeoutMs: 0 })).toMatchObject({ status: 'blocked', error: 'not_found' });
    }
    expect(await bridge.handle('session', { mode: 'replay', sensitiveSelectors: ['['] })).toMatchObject({ error: 'invalid_request' });
    expect(await run({ action: 'click', target: { kind: 'button', attr: 'id', key: 'b' } })).toMatchObject({ error: 'session_required' });
  });

  it('records native checkboxes, Enter and typed inputs and flushes an active edit on the final drain', async () => {
    document.body.innerHTML = '<label><input type="checkbox">合成项</label><input id="enter"><textarea aria-label="语音转写文字" maxlength="32" required></textarea>';
    await session('record');
    get('input').click();
    get('#enter').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const area = get<HTMLTextAreaElement>('textarea');
    area.value = '原值'; event(area, 'input');
    const prior = await drain(false);
    expect(prior.map(e => e.payload.action)).toEqual(['check','press']);
    const [fill] = await drain();
    expect(fill.input).toMatchObject({ value: '原值', constraints: { type: 'textarea', maxLength: 32, required: true } });
    await session('replay');
    expect(await run({ ...prior[0].payload, checked: false })).toEqual({ ok: true });
    expect(get<HTMLInputElement>('input').checked).toBe(false);
    const enter = vi.fn(); get('#enter').addEventListener('keydown', enter);
    expect(await run({ ...prior[1].payload })).toEqual({ ok: true });
    expect(enter).toHaveBeenCalledTimes(1);
    const blur = vi.fn(); area.addEventListener('blur', blur);
    expect(await run({ ...fill.payload, value: '冻结值' })).toEqual({ ok: true });
    expect(area.value).toBe('冻结值'); expect(blur).toHaveBeenCalledOnce();
  });

  it('waits for a unique visible and enabled button and distinguishes blocked reasons', async () => {
    await session('replay');
    const step = { action: 'click', target: { kind: 'button', attr: 'title', key: '一键回写' } };
    expect(await run({ ...step, timeoutMs: 0 })).toMatchObject({ error: 'not_found' });
    document.body.innerHTML = '<button title="一键回写" disabled></button><button title="一键回写"></button>';
    expect(await run({ ...step, timeoutMs: 0 })).toMatchObject({ error: 'ambiguous' });
    document.querySelectorAll('button')[1].hidden = true;
    expect(await run({ ...step, timeoutMs: 0 })).toMatchObject({ error: 'disabled' });
    const btn = get<HTMLButtonElement>('button'), click = vi.fn();
    btn.addEventListener('click', click);
    setTimeout(() => { btn.disabled = false; }, 15);
    expect(await run(step)).toEqual({ ok: true }); expect(click).toHaveBeenCalledOnce();
  });
});
