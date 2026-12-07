export type Attribute = 'data-testid' | 'id' | 'aria-label' | 'title' | 'text' | 'label' | 'name' | 'placeholder';
export type Target =
  | { kind: 'outpatient-select' | 'outpatient-editable'; fieldId: string }
  | { kind: 'annotated-textbox'; title: string; fieldId?: string }
  | { kind: 'button' | 'input' | 'select' | 'checkbox'; attr: Attribute; key: string };

const button = 'button,[role="button"],input[type="button"],input[type="submit"],input[type="reset"]';
export const diagnosisCard = 'li.vcn-diagnosis-item';
const checkbox = 'input[type="checkbox"],[role="checkbox"],' + diagnosisCard;
const editor = '[contenteditable]:not([contenteditable="false"])';
export const clinicalEditor = '.clinical-record-editable[role="textbox"]';
export const clinicalLine = 'p.clinical-record-line';
const field = '[data-outpatient-emr-field-id]';
export const controlSelector = [button, checkbox, 'input,textarea,select', editor].join(',');
const privateSelector = [
  'input[type="password"]', 'input[type="hidden"]', '[data-private]', '[data-sensitive]',
  '[autocomplete*="password" i]', '[autocomplete~="one-time-code" i]', '[autocomplete*="cc-" i]',
].join(',');
const secretName = /password|passwd|passcode|secret|token|api[\s_-]*key|one[\s_-]*time[\s_-]*(?:code|password)|(?:^|[^a-z])otp(?:$|[^a-z]|code|entry|field|input)|(?:verification|verify|auth)[\s_-]*code|captcha|验证码|校验码|动态码|密码|口令|密钥/i;
const clean = (text?: string | null) => (text || '').replace(/\s+/g, ' ').trim();

function labelsOf(el: Element): HTMLLabelElement[] {
  return 'labels' in el ? Array.from((el as HTMLInputElement).labels || []) : [];
}

export function isSensitive(el: Element, selectors: string): boolean {
  const mask = selectors ? privateSelector + ',' + selectors : privateSelector;
  if (el.closest(mask) || el.querySelector(mask)) return true;
  const attributes = ['id', 'name', 'aria-label', 'title', 'placeholder', 'autocomplete', 'data-testid', 'data-outpatient-emr-field-id'];
  if (attributes.some(attr => secretName.test(el.getAttribute(attr) || ''))) return true;
  if (secretName.test(el.closest(field)?.getAttribute('data-outpatient-emr-field-id') || '')) return true;
  const labelledBy = (el.getAttribute('aria-labelledby') || '').split(/\s+/);
  if (labelledBy.some(id => {
    const label = id && el.ownerDocument.getElementById(id);
    return label && (label.closest(mask) || secretName.test(label.textContent || ''));
  })) return true;
  return labelsOf(el).some(label => label.closest(mask) || secretName.test(label.textContent || ''))
    || (el.matches(button) && secretName.test(stableText(el)));
}

function stableText(el: Element): string {
  if (el instanceof HTMLInputElement && el.matches(button)) return clean(el.value);
  const copy = el.cloneNode(true) as Element;
  copy.querySelectorAll('svg,[aria-hidden="true"],.writeback-scope-trigger-count,.badge,.count-badge,[data-count]').forEach(node => node.remove());
  for (const node of copy.querySelectorAll('span,small,sup,i')) {
    if (!node.children.length && /^(?:\d+|\(\d+\)|\d+\s*项)$/.test(clean(node.textContent))) node.remove();
  }
  return clean(copy.textContent);
}

function checkboxLabel(el: Element): string {
  if (el.matches(diagnosisCard)) {
    const title = el.querySelector('.diagnosis-title-line .card-title')?.cloneNode(true) as Element | undefined;
    title?.querySelector('.tcm-badge')?.remove();
    return clean(title?.textContent);
  }
  const scopeTitle = el.querySelector('.writeback-scope-row-copy > strong,.writeback-scope-row-copy > span:first-child');
  if (scopeTitle) return clean(scopeTitle.textContent);
  for (const label of [...labelsOf(el), el]) {
    for (const child of label.querySelectorAll(':scope > strong,:scope > span:not([aria-hidden="true"])')) {
      const text = stableText(child);
      if (text && !/^(?:\d+(?:\s*项)?|新增|暂无内容)$/u.test(text)) return text;
    }
  }
  const aria = clean(el.getAttribute('aria-label'));
  if (aria) return aria.replace(/^(?:(?:取消|已|未)?(?:勾选|选中|选择))(?:回写项)?[：:\s]*/u, '').trim();
  const copy = labelsOf(el)[0] || el;
  return stableText(copy).replace(/\s*(?:新增|暂无内容|\d+\s*项)\s*$/u, '').trim();
}

function fieldId(el: Element): string | undefined {
  return el.closest<HTMLElement>(field)?.dataset.outpatientEmrFieldId || undefined;
}

function lineTitle(line: Element): string {
  return clean(line.querySelector(':scope > label')?.textContent).replace(/[：:]\s*$/, '').trim();
}

export function describe(el: HTMLElement): Target | null {
  const id = fieldId(el);
  if (el.matches(clinicalEditor) || el.matches(clinicalLine)) {
    const title = el.matches(clinicalLine) ? lineTitle(el) : clean(el.getAttribute('aria-label'));
    return title ? { kind: 'annotated-textbox', title, ...(id && { fieldId: id }) } : null;
  }
  if (id && el.matches('select')) return { kind: 'outpatient-select', fieldId: id };
  if (id && el.matches(editor)) return { kind: 'outpatient-editable', fieldId: id };
  const kind = el.matches(checkbox) ? 'checkbox' : el.matches(button) ? 'button'
    : el.matches('select') ? 'select' : el.matches('textarea,input') ? 'input' : null;
  if (!kind || el.matches('input[type="file"],input[type="radio"],input[type="image"],select[multiple]')) return null;
  if (kind === 'checkbox') {
    const label = checkboxLabel(el);
    if (label) return { kind, attr: 'label', key: label };
  }
  for (const attr of ['data-testid', 'id', 'aria-label', 'title'] as const) {
    const key = el.getAttribute(attr);
    if (key) return { kind, attr, key };
  }
  if (kind === 'button') {
    const key = stableText(el);
    return key ? { kind, attr: 'text', key } : null;
  }
  const label = clean(labelsOf(el).map(stableText).join(' '));
  if (label) return { kind, attr: 'label', key: label };
  for (const attr of ['name', 'placeholder'] as const) {
    const key = el.getAttribute(attr);
    if (key) return { kind, attr, key };
  }
  return null;
}

export function validTarget(t: unknown): t is Target {
  if (!t || typeof t !== 'object' || !('kind' in t)) return false;
  if (t.kind === 'annotated-textbox') {
    return 'title' in t && typeof t.title === 'string' && !!t.title
      && (!('fieldId' in t) || typeof t.fieldId === 'string');
  }
  if (t.kind === 'outpatient-select' || t.kind === 'outpatient-editable') {
    return 'fieldId' in t && typeof t.fieldId === 'string' && !!t.fieldId;
  }
  return ['button','input','select','checkbox'].includes(String(t.kind))
    && 'attr' in t && ['data-testid','id','aria-label','title','text','label','name','placeholder'].includes(String(t.attr))
    && 'key' in t && typeof t.key === 'string' && !!t.key;
}

function visible(el: HTMLElement): boolean {
  if (!el.isConnected || el.closest('[hidden],[aria-hidden="true"]')) return false;
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    // The transparent select is the interactive surface over the displayed dictionary word.
    if (style.opacity === '0' && !(node === el && el instanceof HTMLSelectElement)) return false;
  }
  return true;
}

export function locate(doc: Document, target: Target, selectors: string): HTMLElement[] {
  const selector = {
    'annotated-textbox': clinicalLine, 'outpatient-editable': '[contenteditable]', 'outpatient-select': 'select',
    button, input: 'textarea,input', select: 'select', checkbox,
  }[target.kind];
  const matches: HTMLElement[] = [];
  for (const node of doc.querySelectorAll<HTMLElement>(selector)) {
    if (isSensitive(node, selectors)) continue;
    let el = node;
    if (target.kind === 'annotated-textbox') {
      if (target.fieldId && fieldId(node) !== target.fieldId || lineTitle(node) !== target.title) continue;
      el = node.querySelector<HTMLElement>(clinicalEditor) || node;
    } else if ('fieldId' in target) {
      if (fieldId(node) !== target.fieldId || node.matches(clinicalEditor)) continue;
    } else if ('attr' in target) {
      const desc = describe(node);
      if (!desc || desc.kind !== target.kind || !('key' in desc)) continue;
      const value = target.attr === 'text' ? stableText(node)
        : target.attr === 'label' ? (target.kind === 'checkbox' ? checkboxLabel(node) : clean(labelsOf(node).map(stableText).join(' ')))
        : node.getAttribute(target.attr);
      if (value !== target.key) continue;
    }
    if (!isSensitive(el, selectors) && visible(el)) matches.push(el);
  }
  return matches;
}

export function operable(el: HTMLElement): boolean {
  return !el.closest('[inert],[aria-disabled="true"]') && !el.matches(':disabled,[readonly],[aria-readonly="true"],[contenteditable="false"]')
    && !(el.matches(clinicalLine) && el.getAttribute('aria-label')?.endsWith('，只读'))
    && getComputedStyle(el).pointerEvents !== 'none';
}

export function checkState(el: HTMLElement): boolean | 'mixed' {
  if (el.matches(diagnosisCard)) return el.classList.contains('selected');
  if (el instanceof HTMLInputElement) return el.indeterminate ? 'mixed' : el.checked;
  const state = el.getAttribute('aria-checked');
  return state === 'mixed' ? 'mixed' : state === 'true';
}

export function titleOf(target: Target, el: HTMLElement): string {
  if ('title' in target) return target.title;
  if ('key' in target && target.kind === 'checkbox') return target.key;
  return el.getAttribute('aria-label') || el.title || ('key' in target ? target.key : target.fieldId);
}

export function readValue(el: HTMLElement): string {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return el.value;
  return (el.innerText ?? el.textContent ?? '').replace(/\u00a0/g, ' ');
}

export function constraints(el: HTMLElement) {
  const result: Record<string, unknown> = {
    type: el instanceof HTMLSelectElement ? 'select' : el instanceof HTMLInputElement ? el.type : el instanceof HTMLTextAreaElement ? 'textarea' : 'text',
    required: el.hasAttribute('required') || el.getAttribute('aria-required') === 'true',
  };
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    for (const key of ['maxLength','minLength'] as const) if (el[key] >= 0) result[key] = el[key];
    for (const key of ['min','max','pattern']) if (el.hasAttribute(key)) result[key] = el.getAttribute(key);
  }
  if (el instanceof HTMLSelectElement) {
    result.options = Array.from(el.options).filter(option => !option.disabled && !option.closest('optgroup[disabled]')).map(option => option.value);
  }
  return result;
}

export function committedText(line: HTMLElement): string {
  const copy = line.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('label,.clinical-record-placeholder,.clinical-record-popover,.clinical-record-annotation-sign,.clinical-record-selection-copy').forEach(el => el.remove());
  // Vue inserts whitespace around the text inside annotation buttons.
  for (const annotation of copy.querySelectorAll('button.clinical-record-annotation')) {
    annotation.textContent = annotation.textContent?.trim() || '';
  }
  return (copy.textContent || '').replace(/\u00a0/g, ' ').trim();
}
