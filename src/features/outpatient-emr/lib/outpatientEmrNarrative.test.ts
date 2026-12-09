// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import html from '@/test/template-parsing/fixtures/his-internal-medicine-template.html?raw';
import definition from '@/test/template-parsing/fixtures/his-internal-medicine-template.json?raw';
import { parseOutpatientEmrTemplate, restoreOutpatientEmrTemplateFromSnapshot } from './outpatientEmrTemplate';
import { describeOutpatientTemplateReferences } from './voiceOutpatientEmrRecognition';
import { buildOutpatientEmrPromptMessages } from './outpatientEmrPromptGenerator';
import {
  buildOutpatientEmrDocument, describeOutpatientEmrNarrative, isVoiceOutpatientEmrFieldPlaceholder,
  outpatientEmrAdviceTextControl, outpatientEmrChapterTextField, outpatientEmrPrecautionsControlValue,
  parseOutpatientEmrNarrative, renderOutpatientEmrNarrative, renderOutpatientEmrNarrativeSections,
  renderVoiceOutpatientEmrChapter, reviewedOutpatientEmrAdviceValue,
} from './outpatientEmrNarrative';
import type { OutpatientEmrTemplateField } from '../types';

const ids = ['舒张压', '体温', '收缩压', '体格检查-精神', '胃纳', '痰声标志', '呕吐标志', '时间单位', '持续时间', '主诉文本'];

function customField(id: string, name: string, recordField: OutpatientEmrTemplateField['recordField'] = null): OutpatientEmrTemplateField {
  return {
    id, name, type: 'text', articleId: '观察', articleTemplateId: 'custom', articleName: '观察', articleDefinitionName: '观察',
    readonly: false, aiSuitable: true, baselineValue: '', baselineDictionaryValue: '', dictionaryItems: [],
    recordField, mappingSource: recordField ? 'manual-override' : 'unmapped', projectionMode: recordField ? 'direct' : null,
  };
}

const idsOf = (fields: OutpatientEmrTemplateField[]) => fields.map(field => field.id);

describe('outpatient clinical narrative', () => {
  it.each(['fresh', 'cache'] as const)('derives sections, connectors and slot identity from the current HTML on a %s parse', mode => {
    const parsed = parseOutpatientEmrTemplate(html, definition, ids);
    const parsedOrRestored = mode === 'fresh' ? parsed : restoreOutpatientEmrTemplateFromSnapshot(
      html.replace('痰声。', '合成观察。'), parsed.fields, ids, definition,
    );
    const sections = parseOutpatientEmrNarrative(parsedOrRestored.sanitizedHtml, parsedOrRestored.targetFields);
    expect(sections.map(section => section.title)).toEqual(['主诉', '现病史', '体格检查']);
    const [chief, history, exam] = sections;
    expect(chief.directField?.id).toBe('主诉文本');
    expect(history.directField).toBeNull();
    expect(idsOf(history.fields)).toEqual(['持续时间', '时间单位', '痰声标志', '呕吐标志', '胃纳']);
    const values = { 持续时间: '3', 时间单位: '天', 痰声标志: '有', 呕吐标志: '无', 胃纳: '', 体温: '37.2', 收缩压: '120', 舒张压: '80' };
    const rendered = renderOutpatientEmrNarrative(history, values);
    const topic = mode === 'fresh' ? '痰声' : '合成观察';
    expect(rendered.map(part => part.text).join('')).toBe(`患者3天前，有${topic}。无呕吐`);
    expect(rendered.filter(part => part.kind === 'field').map(part => part.field.id)).toEqual(['持续时间', '时间单位', '痰声标志', '呕吐标志']);
    expect(renderOutpatientEmrNarrative(exam, values).map(part => part.text).join('')).toBe('体温：37.2℃；血压：120/80mmHg');
    const grammar = describeOutpatientEmrNarrative([history, exam]);
    expect(grammar[0].clauses).toContainEqual([
      { kind: 'field', id: '痰声标志', name: '痰声标志' }, { kind: 'text', text: topic }, { kind: 'text', text: '。' },
    ]);
    expect(JSON.stringify(grammar)).not.toMatch(/页眉|签名|NS（-）|腹软|呼吸性吸凹|data-id|<span|placeholder/);
  });

  it('keeps the edit target when a value is empty, without inferring a finding from its template words', () => {
    const parsed = parseOutpatientEmrTemplate(html, definition, ids);
    const [, history, exam] = parseOutpatientEmrNarrative(parsed.sanitizedHtml, parsed.targetFields);
    expect(renderOutpatientEmrNarrative(history, {})).toEqual([]);
    expect(renderOutpatientEmrNarrative(exam, { 收缩压: '108' }).map(part => part.text).join('')).toBe('收缩压：108mmHg');
    expect(idsOf(exam.fields)).toContain('舒张压');
    // The suffix unit alone cannot stand in for a missing duration.
    expect(renderOutpatientEmrNarrative(history, { 时间单位: '天' }).map(part => part.text).join('')).toBe('时间单位：天');
  });

  it('labels a partial flag when a missing detail would leave a sentence fragment', () => {
    function flagText(name: string, literal: string, detail: string) {
      const flag = { ...customField('flag', name), dictionaryItems: [{ value: '0', text: '无' }] };
      const note = customField('detail', detail);
      const [section] = parseOutpatientEmrNarrative('<section data-id="custom" data-article="观察">'
        + '<span data-id="flag" data-type="text"></span>' + literal
        + '<span data-id="detail" data-type="text"></span>。</section>', [flag, note]);
      return renderOutpatientEmrNarrative(section, { flag: '0' }).map(part => part.text).join('');
    }
    expect(flagText('家族史分类', '家族', '家族史说明')).toBe('家族史分类：无。');
    expect(flagText('肝炎史标志', '肝炎史', '肝炎史补充')).toBe('无肝炎史。');
  });

  it('preserves a custom section with inline prose, same-name slots, original values as text and no paper or action nodes', () => {
    const fields = [customField('first', '数值'), customField('last', '数值')];
    const source = '<header>姓名：敏感示例</header><section data-id="custom" data-article="观察" data-name="观察">'
      + '<h3>纸张标题</h3><div class="tag-article-title">观察：</div><div>先测'
      + '<span data-id="first" data-type="text">模板旧值</span>次。复测'
      + '<span data-id="last" data-type="text">模板旧值</span>次。'
      + '<button>保存</button><span data-id="action" data-type="import">导入病历</span>'
      + '<span hidden>隐藏文字</span><span style="visibility:hidden">不可见文字</span></div></section><footer>签名</footer>';
    const [section] = parseOutpatientEmrNarrative(source, [...fields].reverse());
    expect(section.title).toBe('观察');
    expect(section.directField).toBeNull();
    expect(idsOf(section.fields)).toEqual(['first', 'last']);
    const parts = renderOutpatientEmrNarrative(section, { first: '<b>3</b>', last: '4' });
    expect(parts.map(part => part.text).join('')).toBe('先测<b>3</b>次。复测4次。');
    expect(parts.filter(part => part.kind === 'field').map(part => part.field.id)).toEqual(['first', 'last']);
    expect(JSON.stringify(describeOutpatientEmrNarrative([section]))).not.toMatch(/姓名|敏感示例|纸张标题|模板旧值|导入病历|隐藏文字|不可见文字|签名/);
    const [single] = parseOutpatientEmrNarrative(source, [fields[0]]);
    expect(single.directField).toBeNull();
    expect(renderOutpatientEmrNarrative(single, { first: '2' }).map(part => part.text).join('')).toBe('先测2次。');
  });

  it('keeps the full attached guidance sentence and does not add template advice for an empty slot', () => {
    const parsed = parseOutpatientEmrTemplate(html, definition, ['注意事项文本']);
    const [section] = parseOutpatientEmrNarrative(parsed.sanitizedHtml, parsed.targetFields);
    expect(section.directField).toBeNull();
    expect(renderOutpatientEmrNarrative(section, { 注意事项文本: '合成指导。' }).map(part => part.text).join(''))
      .toBe('合成指导。本科随诊，告知若病情变化及时上级医院就诊。');
    expect(renderOutpatientEmrNarrative(section, {})).toEqual([]);
  });

  it('separates the printed advice sentence from the control and retains the doctor’s own words and numbers', () => {
    const parsed = parseOutpatientEmrTemplate(html, definition, ['注意事项文本']);
    const sections = parseOutpatientEmrNarrative(parsed.sanitizedHtml, parsed.targetFields);
    const control = outpatientEmrAdviceTextControl(sections)!;
    expect(control.field.id).toBe('注意事项文本');
    const ending = '本科随诊，告知若病情变化及时上级医院就诊。';
    expect(control.ending).toBe(ending);
    const original = '1111按约复诊。';
    expect(outpatientEmrPrecautionsControlValue(original + ending, ending)).toBe(original);
    expect(outpatientEmrPrecautionsControlValue('医生未要求' + ending, ending)).toBe('医生未要求' + ending);
    expect(outpatientEmrPrecautionsControlValue(original + ending + ending, ending)).toBe(original + ending);
    expect(reviewedOutpatientEmrAdviceValue(original + ending + '333', ending, original)).toBe(original + '333');
    expect(reviewedOutpatientEmrAdviceValue('改写123。' + ending + '333', ending, original)).toBe('改写123。333');
    expect(reviewedOutpatientEmrAdviceValue(original + ending + ending, ending, original)).toBe(original + ending);
    expect(reviewedOutpatientEmrAdviceValue('医生未要求' + ending, ending, original)).toBe('医生未要求' + ending);
    expect(reviewedOutpatientEmrAdviceValue(ending, ending, original)).toBe('');
    expect(reviewedOutpatientEmrAdviceValue('医生新增123', ending, original)).toBe('医生新增123');
    expect(reviewedOutpatientEmrAdviceValue('前文改变。' + ending + '另一医嘱。' + ending + '333', ending, original)).toBeUndefined();
  });

  it('keeps leaf dictionary codes and renders their dictionary text in the sentence', () => {
    const parsed = parseOutpatientEmrTemplate(html, definition, ['痰声标志']);
    const [section] = parseOutpatientEmrNarrative(parsed.sanitizedHtml, parsed.targetFields);
    const input = { 痰声标志: '0' };
    expect(renderOutpatientEmrNarrative(section, input).map(part => part.text).join('')).toBe('无痰声。');
    expect(input.痰声标志).toBe('0');
  });

  it('retains a writable administrative field for review without copying the paper header or adding model context', () => {
    const field = { ...customField('页眉姓名', '姓名'), articleId: 'header', articleTemplateId: 'header', articleName: '页眉' };
    const source = '<header data-article="header" data-id="header">医师姓名：<span data-id="页眉姓名" data-type="text">示例姓名</span></header>';
    const [section] = parseOutpatientEmrNarrative(source, [field]);
    expect(section.fallback).toBe(true);
    expect(idsOf(section.fields)).toEqual(['页眉姓名']);
    expect(section.title).toBe('姓名');
    expect(renderOutpatientEmrNarrative(section, { 页眉姓名: '合成名字' }).map(part => part.text).join('')).toBe('合成名字');
    expect(describeOutpatientEmrNarrative([section])).toEqual([]);
  });

  it('preserves the displayed sentence while omitting visit identifiers prefilled in fixed text from the model', () => {
    const field = customField('note', '描述');
    const [section] = parseOutpatientEmrNarrative(
      '<p data-article="观察" data-id="custom">合成人甲（SYN-ID / SYN-VISIT）描述<span data-id="note" data-type="text"></span></p>', [field],
    );
    expect(renderOutpatientEmrNarrative(section, { note: '已记录' }).map(part => part.text).join('')).toContain('合成人甲');
    const grammar = JSON.stringify(describeOutpatientEmrNarrative([section], ['合成人甲', 'SYN-ID', 'SYN-VISIT']));
    expect(grammar).not.toMatch(/合成人甲|SYN-ID|SYN-VISIT/);
    expect(grammar).toContain('描述');
  });

  it('distinguishes an unadorned free-text section from a template with its own final punctuation', () => {
    const field = customField('narrative', '观察');
    const [section] = parseOutpatientEmrNarrative(
      '<section data-article="观察" data-id="custom"><span data-id="narrative" data-type="text"></span>。</section>', [field],
    );
    expect(section.directField).toBeNull();
    expect(renderOutpatientEmrNarrative(section, { narrative: '合成观察' }).map(part => part.text).join('')).toBe('合成观察。');
  });

  it('splits overrides by standard destination and retains unmapped fields under their own chapter identity', () => {
    const fields = [customField('chief', '主诉', 'chiefComplaint'), customField('extra', '病程补述')];
    const source = '<section data-id="custom" data-article="观察"><h3>HIS标题</h3>'
      + '<div><span data-id="extra" data-type="text"></span></div><div><span data-id="chief" data-type="text"></span></div></section>';
    const sections = parseOutpatientEmrNarrative(source, fields);
    expect(sections.map(section => section.recordField)).toEqual([null, 'chiefComplaint']);
    expect(sections[0].key).not.toBe(sections[1].key);
    expect(renderOutpatientEmrNarrativeSections(sections, { extra: '合成补述', chief: '合成主诉' })
      .map(part => part.text).join('')).toBe('合成补述\n合成主诉');
    expect(renderOutpatientEmrNarrativeSections(sections, { chief: '合成主诉' })
      .map(part => part.text).join('')).toBe('合成主诉');
    expect(sections.map(section => section.directField?.id)).toEqual(['extra', 'chief']);
  });
});


describe('the rendered HIS chapter document', () => {
  it('includes visible clinical sources from a new read-only chapter when a registered template is reused', () => {
    const source = '<section data-id="custom" data-article="观察"><span data-id="note" data-name="观察" data-type="text" data-readonly="false"></span></section>'
      + '<section data-id="labs" data-article="检验结果"><span data-id="result" data-name="检验值" data-type="text" data-readonly="true">合成渲染值</span>'
      + '<span data-id="hidden-result" data-type="text" hidden>合成隐藏值</span></section>';
    const currentDefinition = JSON.stringify([
      { ID: 'custom', ARTICLE: '观察', eles: [{ ID: 'note', NAME: '观察', TYPE: 'text', READONLY: false }] },
      { ID: 'labs', ARTICLE: '检验结果', eles: [{ ID: 'result', TEXT: '合成定义值' }] },
    ]);
    const restored = restoreOutpatientEmrTemplateFromSnapshot(source, [customField('note', '观察')], ['note'], currentDefinition);
    const messages = buildOutpatientEmrPromptMessages({
      request: { templateId: 'synthetic', templateName: '合成模板', recordContext: {} },
      fields: restored.targetFields,
      templateReferenceChapters: describeOutpatientTemplateReferences(restored, currentDefinition, []),
    });

    const payload = JSON.parse(String(messages[1].content).split('\n')[1]);
    expect(payload.templateReferenceChapters).toContainEqual(expect.objectContaining({
      chapterId: 'labs', fields: [],
      referenceSlots: [{ id: 'result', name: '检验值', readonly: true, htmlText: '合成渲染值', definitionValues: [{ text: '合成定义值' }] }],
    }));
    expect(messages[1].content).not.toContain('合成隐藏值');
    expect(payload.template.fields).toMatchObject([{ id: 'note' }]);
    expect(idsOf(restored.targetFields)).toEqual(['note']);
    expect(buildOutpatientEmrDocument(restored).map(chapter => chapter.id)).toEqual(['custom']);
  });

  it.each([
    ['主诉', '请输入主诉', 'chiefComplaint'],
    ['现病史', '请输入现病史', 'historyOfPresentIllness'],
    ['既往史', '请填写既往史', 'pastMedicalHistory'],
    ['个人史', '个人史文本', 'personalHistory'],
    ['家族史', '家族史文本', 'familyHistory'],
    ['月经史', '月经史文本', 'menstrualHistory'],
    ['婚育史', '婚育史文本', 'maritalReproductiveHistory'],
    ['体格检查', '其他体格检查', 'physicalExam'],
    ['注意事项及宣教', '注意事项文本', 'precautions'],
    ['辅助检查', '辅助检查文本', null],
    ['西医诊断', '西医诊断文本', null],
  ] as const)('renders %s once when its template caption is split across inline nodes', (title, name, recordField) => {
    const field = { ...customField('body', name, recordField), articleId: title,
      articleName: title, articleDefinitionName: title, projectionMode: 'section-compose' as const };
    const source = `<section data-id="custom" data-article="${title}"><span>${title.slice(0, 1)}</span>`
      + `<span>${title.slice(1)} </span><span> ： </span><span data-id="body" data-type="text"></span></section>`;
    const [chapter] = buildOutpatientEmrDocument({ sanitizedHtml: source, fields: [field], targetFields: [field] });
    const body = `医生原文保留“${title}：待补充”。`;
    expect(chapter.title).toBe(title);
    expect(renderVoiceOutpatientEmrChapter(chapter, { body })).toBe(body);
    expect(field.name).toBe(name);
  });

  it.each([' ： ', ' : '])('normalizes only template captions with delimiter %s', delimiter => {
    const field = { ...customField('其他体格检查', '其他体格检查', 'physicalExam'),
      articleId: '体格检查', articleName: '体格检查', articleDefinitionName: '体格检查', projectionMode: 'section-compose' as const };
    const source = `<section data-id="custom" data-article="体格检查">其他体格检查${delimiter}`
      + '<span data-id="其他体格检查" data-type="text"></span></section>';
    const [chapter] = buildOutpatientEmrDocument({ sanitizedHtml: source, fields: [field], targetFields: [field] });
    expect(renderVoiceOutpatientEmrChapter(chapter, { 其他体格检查: '鼻黏膜充血。' })).toBe('鼻黏膜充血。');
  });

  it('avoids duplicated punctuation for source chapter and measurement names without rewriting their metadata', () => {
    const field = { ...customField('体温', '体温 ：', 'physicalExam'), articleId: '体格检查',
      articleName: '体格检查 ：', articleDefinitionName: '体格检查', projectionMode: 'section-compose' as const };
    const source = '<section data-id="custom" data-article="体格检查" data-name="体格检查 ：">'
      + '<span data-id="体温" data-type="text"></span></section>';
    const [chapter] = buildOutpatientEmrDocument({ sanitizedHtml: source, fields: [field], targetFields: [field] });
    expect(chapter.title).toBe('体格检查');
    expect(renderVoiceOutpatientEmrChapter(chapter, { 体温: '37.2' })).toBe('体温：37.2');
    expect(field.name).toBe('体温 ：');
    expect(field.articleName).toBe('体格检查 ：');
  });

  it.each([
    ['其他体格检查', false], ['其他体格检查', true], ['其他体格检查文本', false],
    ['其他查体', false], ['其他查体文本', true],
  ] as const)('omits the redundant examination caption %s (template caption=%s), preserving values and specific labels', (name, caption) => {
    const fields = ['体温', name, '鼻腔检查'].map(id => ({
      ...customField(id, id, 'physicalExam'), articleId: '体格检查', articleTemplateId: 'exam',
      articleName: '体格检查', articleDefinitionName: '体格检查', projectionMode: 'section-compose' as const,
    }));
    const control = (id: string) => `<span data-id="${id}" data-type="text"></span>`;
    const source = `<section data-id="exam" data-article="体格检查"><p>体温：${control('体温')}℃</p>`
      + `<p>${caption ? `${name}：` : ''}${control(name)}</p><p>${control('鼻腔检查')}</p></section>`;
    const [chapter] = buildOutpatientEmrDocument({ sanitizedHtml: source, fields, targetFields: fields });
    const body = '腹软。医生原文：其他体格检查：待补充。';
    const values = { 体温: '37.2', [name]: body, 鼻腔检查: '黏膜充血' };
    expect(renderVoiceOutpatientEmrChapter(chapter, values)).toBe(`体温：37.2℃；${body}鼻腔检查：黏膜充血`);
    expect(renderVoiceOutpatientEmrChapter(chapter, { [name]: body })).toBe(body);
    // Display aliases must not expand which field accepts an entire chapter, or rewrite source metadata.
    expect(outpatientEmrChapterTextField(chapter)).toBeUndefined();
    expect(fields[1].name).toBe(name);
    expect(values[name]).toBe(body);
    expect(JSON.stringify(describeOutpatientEmrNarrative(chapter.sections))).toContain(`"name":"${name}"`);
  });

  it('omits only the narrative caption when neighbouring measurement slots are empty, populated or outside the target list', () => {
    const fields = ['体温', '其他体格检查'].map(id => ({
      ...customField(id, id, 'physicalExam'), articleId: '体格检查', articleTemplateId: 'exam',
      articleName: '体格检查', articleDefinitionName: '体格检查', projectionMode: 'section-compose' as const,
    }));
    const source = '<section data-id="exam" data-article="体格检查">'
      + fields.map(field => `<span data-id="${field.id}" data-type="text"></span>`).join('') + '</section>';
    const [chapter] = buildOutpatientEmrDocument({ sanitizedHtml: source, fields, targetFields: fields });
    const body = '双肺呼吸音粗。';
    expect(renderVoiceOutpatientEmrChapter(chapter, { 其他体格检查: body })).toBe(body);
    expect(renderVoiceOutpatientEmrChapter(chapter, { 体温: '37.2', 其他体格检查: body })).toBe(`体温：37.2；${body}`);
    const [partial] = buildOutpatientEmrDocument({ sanitizedHtml: source, fields, targetFields: [fields[1]] });
    expect(renderVoiceOutpatientEmrChapter(partial, { 体温: '37.2', 其他体格检查: body })).toBe(body);
  });

  it.each(['请输入既往史', '请填写既往史'])('renders the full history body without repeating the input instruction %s', name => {
    const full = { ...customField(name, name, 'pastMedicalHistory'), articleId: 'history', articleTemplateId: 'history',
      articleName: '既往史', articleDefinitionName: '既往史', projectionMode: 'section-compose' as const };
    const source = `<section data-id="history" data-article="既往史"><span data-id="${name}" data-type="text"></span></section>`;
    const [chapter] = buildOutpatientEmrDocument({ sanitizedHtml: source, fields: [full], targetFields: [full] });
    const body = '有哮喘史。类似发病史、乙肝及结核史未详。';
    expect(outpatientEmrChapterTextField(chapter)?.id).toBe(name);
    expect(renderVoiceOutpatientEmrChapter(chapter, { [name]: body })).toBe(body);
    expect(describeOutpatientEmrNarrative(chapter.sections)[0].clauses).toEqual([
      [{ kind: 'field', id: name, name }],
    ]);
    // Matching is local to paragraph presentation; neither source metadata nor keys change.
    expect(full.name).toBe(name);
    expect(full.projectionMode).toBe('section-compose');
  });

  it('preserves actual chapters and headings for a partial target list, independent of target or JSON order', () => {
    const parsed = parseOutpatientEmrTemplate(html, definition, ['收缩压', '注意事项文本', '就诊时间', '痰声标志']);
    const chapters = buildOutpatientEmrDocument({ ...parsed, fields: [...parsed.fields].reverse() });
    const chapterIds = chapters.map(chapter => chapter.id);
    expect(chapterIds).toEqual(['主诉', '现病史', '既往史', '体格检查', '辅助检查', '门急诊诊断', '处理', '注意事项']);
    expect(chapters.find(chapter => chapter.id === '处理')?.title).toBe('医嘱');
    const exam = chapters.find(chapter => chapter.id === '体格检查')!;
    expect(exam.fields.find(item => item.field.id === '舒张压')?.editable).toBe(false);
    expect(exam.fields.find(item => item.field.id === '收缩压')?.editable).toBe(true);
    expect(renderOutpatientEmrNarrativeSections(exam.sections, { 舒张压: '不在授权范围', 收缩压: '120' })
      .map(part => part.text).join('')).toBe('收缩压：120mmHg');
    expect(chapters.flatMap(chapter => chapter.fields.filter(item => item.editable).map(item => item.field.id)))
      .toEqual(['痰声标志', '收缩压', '注意事项文本']);
    expect(chapters.find(chapter => chapter.id === '主诉')?.sections).toEqual([]);
  });

  it('distinguishes a full-body control from a single narrow text control or a unit-bound slot', () => {
    function chapter(fields: OutpatientEmrTemplateField[], suffix = '') {
      const html = '<section data-id="custom" data-article="观察">' + fields.map(field =>
        `<p><span data-id="${field.id}" data-type="text"></span>${suffix}</p>`).join('') + '</section>';
      return buildOutpatientEmrDocument({ sanitizedHtml: html, fields, targetFields: fields })[0];
    }
    for (const name of ['体重', '发病时间', '症状持续时间', '其他观察补充', '请输入手术名称']) {
      expect(outpatientEmrChapterTextField(chapter([customField('narrow', name)]))).toBeUndefined();
    }
    const full = customField('body', '观察结果文本');
    expect(outpatientEmrChapterTextField(chapter([full, customField('duration', '持续时间')]))?.id).toBe('body');
    expect(outpatientEmrChapterTextField(chapter([full], '次。'))).toBeUndefined();
    expect(outpatientEmrChapterTextField(chapter([full, customField('other', '观察内容')]))).toBeUndefined();
  });

  it('isolates exact paper prompts without hiding valid dictionary hits or clinical text containing the label', () => {
    const note = customField('note', '观察说明');
    const option = { ...customField('choice', '反应'), dictionaryItems: [{ value: 'C', text: '无' }] };
    const html = '<section data-id="custom" data-article="观察">'
      + '<p><span data-id="note" data-type="text"></span></p><p><span data-id="choice" data-type="text"></span></p></section>';
    const definition = JSON.stringify([{ ID: 'custom', eles: [{ ID: 'note', DEFAULTVALUE: '请补录本次观察' }] }]);
    const chapter = buildOutpatientEmrDocument({ sanitizedHtml: html, fields: [note, option], targetFields: [note, option] }, false, definition)[0];
    expect(chapter.fields[0].placeholder).toBe('请补录本次观察');
    for (const value of ['请补录本次观察', '观察说明', '{观察说明}', '请输入观察说明', '请选择']) {
      expect(renderVoiceOutpatientEmrChapter(chapter, { note: value })).toBe('');
    }
    expect(isVoiceOutpatientEmrFieldPlaceholder(option, '无', '无')).toBe(false);
    const full = { ...customField('chief', '主诉', 'chiefComplaint'), articleName: '主诉' };
    expect(isVoiceOutpatientEmrFieldPlaceholder(full, '主诉', '请输入主诉')).toBe(true);
    const cough = { ...customField('cough', '咳嗽'), articleName: '咳嗽', articleDefinitionName: '咳嗽' };
    expect(isVoiceOutpatientEmrFieldPlaceholder(cough, '咳嗽')).toBe(false);
    expect(isVoiceOutpatientEmrFieldPlaceholder(cough, '咳嗽', '请输入咳嗽')).toBe(false);
    const clinicalDefault = '今晨起反复咳嗽。';
    const clinical = buildOutpatientEmrDocument({ sanitizedHtml: html, fields: [note], targetFields: [note] }, false,
      JSON.stringify([{ ID: 'custom', eles: [{ ID: 'note', DEFAULTVALUE: clinicalDefault }] }]))[0];
    expect(clinical.fields[0].placeholder).toBeUndefined();
    expect(renderVoiceOutpatientEmrChapter(clinical, {})).toBe('');
    expect(renderVoiceOutpatientEmrChapter(clinical, { note: clinicalDefault })).toContain(clinicalDefault);
    expect(renderVoiceOutpatientEmrChapter(chapter, { note: '已查阅观察说明，今晨仍有咳嗽。', choice: 'C' })).toContain('今晨仍有咳嗽。');
    expect(renderVoiceOutpatientEmrChapter(chapter, { note: null, choice: 'not-a-code' })).toBe('');
  });

  it('preserves a single source sentence across standard mappings and omits clinical conclusions from read-only slots', () => {
    const first = customField('one', '测量', 'physicalExam');
    const last = customField('two', '测量');
    const readonly = { ...customField('prior', '受限项'), readonly: true, baselineValue: '模板预置阴性' };
    const result = buildOutpatientEmrDocument({
      sanitizedHtml: '<section data-id="custom" data-name="注册名" data-article="观察">'
        + '<span class="tag-article-title" hidden>旧标题</span><span class="tag-article-title"><i style="display:none">隐藏题注</i>源章标题：</span>'
        + '初测<span data-id="one" data-type="text"></span>后复测<span data-id="two" data-type="text"></span>次。'
        + '<span data-id="prior" data-type="text" data-readonly="true">模板预置阴性</span>'
        + '<span hidden>隐藏<span data-id="hidden" data-type="text"></span></span></section>'
        + '<p data-id="named" data-name="空观察章" data-article="观察">固定预置说明。</p>'
        + '<p hidden data-id="off" data-article="隐藏">禁止显示</p>',
      targetFields: [last, first], fields: [readonly, last, customField('hidden', '隐藏'), first],
    });
    expect(result.map(chapter => [chapter.id, chapter.title])).toEqual([['custom', '源章标题'], ['named', '空观察章']]);
    const [chapter] = result;
    expect(chapter.fields.map(item => [item.field.id, item.editable])).toEqual([['one', true], ['two', true], ['prior', false]]);
    expect(chapter.sections).toHaveLength(1);
    expect(chapter.sections[0].recordField).toBeNull();
    expect(renderOutpatientEmrNarrativeSections(chapter.sections, { one: '3', two: '4', prior: '预置阴性' })
      .map(part => part.text).join('')).toBe('初测3后复测4次。');
    expect(renderOutpatientEmrNarrativeSections(chapter.sections, {})).toEqual([]);
    expect(result[1].sections).toEqual([]);
  });

  it('retains both independent direct targets with identical captions and an ambiguous standard destination', () => {
    const chapters = [{ id: 'chapter-2', fieldId: 'field-B' }, { id: 'chapter-1', fieldId: 'field-A' }];
    const template = chapters.map(({ id, fieldId }) => `<section data-id="${id}" data-article="复查记录" data-name="复查记录">
      <span class="tag-article-title">复查记录：</span><span data-id="${fieldId}" data-type="text"
        data-name="记录" data-record-field="historyOfPresentIllness" data-readonly="false"></span></section>`).join('');
    const source = JSON.stringify([...chapters].reverse().map(({ id, fieldId }) => ({
      ID: id, NAME: '复查记录', ARTICLE: '复查记录',
      eles: [{ ID: fieldId, TYPE: 'text', NAME: '记录', RECORD_FIELD: 'historyOfPresentIllness', READONLY: false, VALUE: '', TEXT: '' }],
    })));
    const requested = ['field-A', 'field-B'];
    const parsed = parseOutpatientEmrTemplate(template, source, requested);
    expect(parsed.targetFields.map(field => field.id).sort()).toEqual(requested);
    expect(parsed.targetFields.every(field => field.recordField === null)).toBe(true);
    const restored = restoreOutpatientEmrTemplateFromSnapshot(template, parsed.fields, requested, source);
    for (const pair of [parsed, restored]) {
      const documentChapters = buildOutpatientEmrDocument(pair);
      expect(documentChapters.map(chapter => [chapter.id, chapter.title, chapter.fields[0].field.id]))
        .toEqual([['chapter-2', '复查记录', 'field-B'], ['chapter-1', '复查记录', 'field-A']]);
      expect(documentChapters.every(chapter => chapter.fields[0].editable)).toBe(true);
      expect(documentChapters.map(chapter => renderOutpatientEmrNarrativeSections(chapter.sections,
        { 'field-A': '第二章', 'field-B': '第一章' }).map(part => part.text).join(''))).toEqual(['第一章', '第二章']);
    }
  });
});
