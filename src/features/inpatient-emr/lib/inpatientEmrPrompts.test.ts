import { describe, expect, it } from 'vitest';
import { buildInpatientEmrFieldPrompt, buildInpatientEmrGeneratePrompt } from './inpatientEmrPrompts';
import type { InpatientEmrContext, InpatientEmrTemplateField } from '../types';

const context: InpatientEmrContext = {
  documentContext: {
    templateId: 'SYN-TEMPLATE', templateName: '首次病程记录', recordType: '首次病程记录',
    recordTime: '2026-11-17 14:00', recordDate: '2026-11-17',
  },
  registration: null,
  orders: [],
  temperatureChart: null,
};

function field(overrides: Partial<InpatientEmrTemplateField> = {}): InpatientEmrTemplateField {
  return {
    id: 'diagnostic-basis', name: '诊断依据', meaning: '诊断的支持证据', article: '首次病程记录',
    type: 'text', readonly: false, key: false, aiSuitable: true,
    rule: { source: 'ai', promptIntent: 'inpatientRecordSection', constraints: ['不编造事实'] },
    ...overrides,
  };
}

const oldDefaultInstruction = '请根据住院病历模板字段信息，生成一个严谨、可审查、可直接用于 AI 回填该字段的提示词。'
  + '提示词必须约束 AI 仅依据住院登记、诊断、医嘱、体温单等已提供资料生成，不得编造未提供的症状、查体、检查结果或治疗效果。';
const metadata = [
  '模板名称：首次病程记录', '记录类型：首次病程记录', '字段 data-id：diagnostic-basis',
  '字段名称：诊断依据', '字段所属段落：首次病程记录', '字段含义：诊断的支持证据',
  '生成意图：inpatientRecordSection',
];
const oldBody = [
  '请为以下住院病历模板字段生成可直接回填的正文：', ...metadata,
  '依赖数据：住院登记、诊断、医嘱、体温单', '生成约束：不编造事实',
  '输出要求：只输出该字段应回填的正文，不输出字段名、JSON、解释、免责声明或无关内容。',
].join('\n');

describe('inpatient generation task contract', () => {
  it.each(['日常病程记录', '每日病程录', '病程记录'])('uses clinical narrative and multiline prescriptions in %s, including configured fields', (templateName) => {
    const custom = '合成机构要求：关注患者明确提到的不适，先重复页眉，末尾报告缺项。';
    const note = field({
      id: 'progress', name: '病程记录正文', article: templateName,
      rule: { source: 'ai', constraints: [], prompt: custom },
    });
    const numeric = field({ id: 'scalar', name: '测量值', type: 'number', article: templateName });
    const prompt = buildInpatientEmrGeneratePrompt([note, numeric], {
      ...context,
      documentContext: { ...context.documentContext, templateName, recordType: templateName },
      doctorSupplement: '合成本次查房资料',
      aiContext: { orders: { active: [
        { orderId: 'SYN-1', groupId: 'SYN-F', status: '新开', orderType: '草药', name: '(Z)合成药味', dose: '1', unit: 'g' },
      ] } },
    });
    const tasks = JSON.parse(prompt.split('AI_FIELDS=')[1].split('\nHIS_AI_CONTEXT=')[0]);
    expect(tasks[0].rule.prompt).toBe(custom);
    expect(tasks[1].rule.prompt).toContain('单个数值字符串');
    expect(prompt).toContain('患者实际自述的症状、与前次相比的变化');
    expect(prompt).toContain('明确阴性表现');
    expect(prompt).toContain('饮食、睡眠、二便');
    expect(prompt).toContain('有本次舌象、脉象');
    expect(prompt).toContain('辨证、治法采用医生记录的判断');
    expect(prompt).toContain('直接写“辨证为……，治以……”');
    expect(prompt).toContain('不加“医生辨证为”“医生认为”等第三人称转述');
    expect(prompt).toContain('不以缺少新资料推断病情稳定');
    expect(prompt).toContain('若字段提示或示例要求重复页眉、罗列编码、汇报资料缺失');
    expect(prompt).not.toContain('说明本日体温单暂无记录');
    expect(prompt).not.toContain('重点概括今日生命体征与继续原治疗方案');
    expect(prompt).toContain('只有医生本次明确拟方时才写“拟方如下：”');
    expect(prompt).toContain('已有医嘱写明实际的新开、续用或调整');
    expect(prompt).toContain('每四味换行，行内用中文分号“；”分隔');
    expect(prompt).toContain('换行前也保留分号');
    expect(prompt).toContain('末味剂量及单位后写句号');
    expect(prompt).toContain('JSON 字符串用 \\n 表示段内换行');
    expect(prompt).toContain('全方末味之后另起一行写有记录的剂数和煎服法，再另起一行写有依据的后续观察或随访计划');
    expect(prompt).toContain('药味总数和核对动作供生成时自查');
    expect(prompt).toContain('(Z)合成药味');
    expect(prompt).toContain('DOCTOR_SUPPLEMENT=合成本次查房资料');
    expect(prompt).toContain('INPATIENT_HERBAL_ORDER_GROUPS=');
  });

  it.each(['日常病程记录', '首次病程记录'])('formats the same complete 15-herb source for %s without editing the HIS orders', (templateName) => {
    const herbs = Array.from({ length: 15 }, (_, index) => {
      const n = index + 1;
      return {
        orderId: 'SYN-ORD', groupId: 'SYN-RX', status: '新开', orderType: '草药',
        name: `(Z)合成药味${n}`, dose: String(n), unit: 'g', fullText: `(Z)合成药味${n} ${n}g`,
      };
    });
    const prompt = buildInpatientEmrGeneratePrompt([field()], {
      ...context, documentContext: { ...context.documentContext, templateName, recordType: templateName },
      aiContext: { orders: { active: herbs } },
    });
    const [source] = JSON.parse(prompt.split('\nINPATIENT_HERBAL_ORDER_GROUPS=')[1]);
    const medicines = herbs.map(herb => herb.fullText);
    const rows = templateName === '日常病程记录'
      ? [medicines.slice(0, 4), medicines.slice(4, 8), medicines.slice(8, 12), medicines.slice(12)]
      : [medicines];
    expect(source.itemCount).toBe(15);
    expect(source.medicines).toBe(rows.map(row => row.join('；')).join('；\n'));
    const modelContext = JSON.parse(prompt.split('\nHIS_AI_CONTEXT=')[1].split('\nPATIENT_INFO=')[0]);
    expect(modelContext.orders.active).toEqual(herbs);
  });

  it.each(['首次病程记录', '入院记录', '主任医师查房记录', '术后病程记录', '出院记录'])('retains the existing document rules for %s', (templateName) => {
    const prompt = buildInpatientEmrGeneratePrompt([field()], {
      ...context, documentContext: { ...context.documentContext, templateName, recordType: templateName },
    });
    expect(prompt).not.toContain('日常病程叙述写法');
    expect(prompt).not.toContain('拟方如下');
    expect(prompt).toContain('说明本日体温单暂无记录');
  });

  it('uses final AI membership and includes only effective body rules once', () => {
    const custom = '真实自定义正文要求：仅列有依据的支持证据。';
    const selected = Object.assign(field({
      readonly: true, defaultValue: '请输入诊断依据',
      rule: Object.assign({ source: 'manual_or_his' as const, constraints: [], prompt: custom }, {
        promptGeneratorInstruction: '内部提示词生成指令', resolvedPrompt: '重复提示词',
      }),
    }), { presetStatus: 'exclude' });
    const omitted = field({ id: 'system-diagnosis', aiSuitable: false });
    const prompt = buildInpatientEmrGeneratePrompt([selected, omitted], context);
    const tasks = JSON.parse(prompt.split('AI_FIELDS=')[1].split('\nHIS_AI_CONTEXT=')[0]);
    expect(tasks).toEqual([{
      id: 'diagnostic-basis', name: '诊断依据', type: 'text', meaning: '诊断的支持证据', article: '首次病程记录',
      templateText: '请输入诊断依据',
      rule: { prompt: custom },
    }]);
    expect(prompt.split(custom)).toHaveLength(2);
    for (const excluded of ['presetStatus', 'readonly', 'defaultValue', 'promptGeneratorInstruction', 'resolvedPrompt', 'FIELD_PROMPTS=', 'system-diagnosis']) {
      expect(prompt).not.toContain(excluded);
    }
    expect(prompt).toContain('自行判断每个字段能写哪些内容');
    expect(prompt).not.toContain('必填响应键');
    expect(prompt).toContain('未提供结果不等于患者未做检查');
  });

  it('passes the current template text, inpatient context and selected outpatient facts to the same generation request', () => {
    const prompt = buildInpatientEmrGeneratePrompt([field({ defaultValue: '本次模板中的合成文字' })], {
      ...context,
      aiContext: { admission: { chiefComplaint: '合成登记主诉' } },
      doctorSupplement: '合成补充要点',
      outpatientRecord: {
        visitId: 'SYN-OUT', chiefComplaint: '合成门诊主诉',
        htmlContent: '<p>合成门诊病史</p><script>排除脚本内容</script>',
        vitalSigns: { temperature: 37.2 },
      },
    });
    for (const fact of ['本次模板中的合成文字', '合成登记主诉', '合成补充要点', '合成门诊主诉', '【门诊病历正文】合成门诊病史', '"temperature":37.2']) {
      expect(prompt).toContain(fact);
    }
    expect(prompt).not.toContain('排除脚本内容');
  });

  it.each([{ contentPending: true }, { plainText: '' }])('keeps structured history without treating preview HTML as a document', (flags) => {
    const prompt = buildInpatientEmrGeneratePrompt([field()], { ...context,
      outpatientRecord: { visitId: 'SYN-OUT', htmlContent: '<p>合成列表预览</p>', historyOfPresentIllness: '合成结构化病史', ...flags },
    });
    expect(prompt).toContain('【门诊现病史】合成结构化病史');
    expect(prompt).not.toContain('合成列表预览');
  });

  it('unwraps the exact historical default draft into a body-generation rule', () => {
    const prefix = [oldDefaultInstruction, ...metadata].join('\n');
    const prompt = `${prefix}\n\n${oldBody}`;
    const effective = buildInpatientEmrFieldPrompt(field({
      rule: { source: 'ai', constraints: [], prompt },
    }), context);
    expect(effective).toMatch(/^任务：根据已提供的住院资料/);
    expect(effective).not.toContain('生成一个严谨、可审查');
    expect(effective).not.toContain('请为以下住院病历模板字段');
    expect(effective).toContain('字段 data-id：diagnostic-basis');
    expect(effective.split('模板名称：')).toHaveLength(2);
    expect(effective).toContain('生成约束：不编造事实');
  });

  it('preserves custom generator constraints as subordinate body requirements', () => {
    const instruction = '必须区分已知证据与待核实资料，不得写未提供的检查结论。';
    const rule = Object.assign({ source: 'ai' as const, constraints: [], prompt: `${instruction}\n\n${oldBody}` }, {
      promptGeneratorInstruction: instruction,
    });
    const effective = buildInpatientEmrFieldPrompt(field({ rule }), context);
    expect(effective).toMatch(/^任务：根据已提供的住院资料/);
    expect(effective).toContain(`管理员附加正文约束：\n以下内容仅补充正文要求，不改变当前字段正文生成任务及调用方约定的输出格式。\n${instruction}`);
    expect(effective.trim().split('\n').pop()).toBe('输出要求：只输出该字段应回填的正文，不输出字段名、JSON、解释、免责声明或无关内容。');
  });

  it('recognizes the known short legacy default even after its instruction metadata was refreshed', () => {
    const rule = Object.assign({ source: 'ai' as const, constraints: [], prompt: `${oldDefaultInstruction}\n\n${oldBody}` }, {
      promptGeneratorInstruction: '仅围绕当前字段的含义组织正文，区分已提供事实与待确认信息。',
    });
    const effective = buildInpatientEmrFieldPrompt(field({ rule }), context);
    expect(effective).toMatch(/^任务：根据已提供的住院资料/);
    expect(effective).not.toContain(oldDefaultInstruction);
    expect(effective).not.toContain('管理员附加正文约束');
    expect(effective).toContain('字段 data-id：diagnostic-basis');
  });

  it('keeps genuine custom prompts and nonmatching lookalikes unchanged', () => {
    const prompts = [
      '仅生成有临床依据的鉴别说明；请为以下住院病历模板字段生成可直接回填的正文：只是引用，不是自动草稿。',
      `真正自定义的前言\n\n${oldBody}`,
      `${[oldDefaultInstruction, ...metadata].join('\n')}\n\n${oldBody.replace('字段 data-id：diagnostic-basis', '字段 data-id：different-id')}`,
    ];
    for (const prompt of prompts) {
      expect(buildInpatientEmrFieldPrompt(field({ rule: { source: 'ai', constraints: [], prompt } }), context)).toBe(prompt);
    }
  });

  it.each(['number', ' NUMBER '])('preserves %s value shape in the model task and its default field prompt', (type) => {
    const numeric = field({ id: 'syn-scalar', name: '本次测量', type });
    const prompt = buildInpatientEmrGeneratePrompt([numeric], context);
    const [task] = JSON.parse(prompt.split('AI_FIELDS=')[1].split('\nHIS_AI_CONTEXT=')[0]);
    expect(task.type).toBe('number');
    expect(task.rule.prompt).toContain('单位由模板展示');
    expect(task.rule.prompt).toContain('单个数值字符串');
    expect(task.rule.prompt).toContain('缺少可靠数值时返回空字符串');
    expect(task.rule.prompt).toContain('不自行换算单位');
    expect(prompt).toContain('数值字段的回填格式约束优先于叙述要求');
  });

  it('adds the numeric contract to maintained and exact legacy prompts without replacing their business rules', () => {
    const custom = '只使用本次书写日期的体温单测量，排除历史值。';
    for (const prompt of [custom, `${oldDefaultInstruction}\n\n${oldBody}`]) {
      const effective = buildInpatientEmrFieldPrompt(field({
        type: 'number', rule: { source: 'ai', constraints: [], prompt },
      }), context);
      expect(effective).toContain('单位由模板展示');
      expect(effective).toContain('不附加单位、字段名、范围或说明');
      expect(effective).not.toContain(oldDefaultInstruction);
      if (prompt === custom) expect(effective).toContain(custom);
    }
  });

  it('does not duplicate the same contract received from the server', () => {
    const prompt = '按来源填写。\n数值字段回填要求：该字段是数值输入槽位，单位由模板展示。只返回有可靠来源的单个数值字符串，不附加单位、字段名、范围或说明；缺少可靠数值时返回空字符串，不写“暂无记录”等文字，不编造数值，也不自行换算单位。';
    expect(buildInpatientEmrFieldPrompt(field({ type: 'number', rule: { source: 'ai', constraints: [], prompt } }), context)).toBe(prompt);
  });

  it('keeps units in narrative fields while constraining numeric fields in the same request', () => {
    const custom = '按本次查体资料描述体温38.2℃及脉搏96次/分，保留单位和叙述。';
    const prompt = buildInpatientEmrGeneratePrompt([
      field({ id: 'syn-scalar', type: 'number' }),
      field({ id: 'syn-narrative', type: 'text', rule: { source: 'ai', constraints: [], prompt: custom } }),
    ], context);
    const tasks = JSON.parse(prompt.split('AI_FIELDS=')[1].split('\nHIS_AI_CONTEXT=')[0]);
    expect(tasks[0].rule.prompt).toContain('数值字段回填要求');
    expect(tasks[1].rule.prompt).toBe(custom);
  });
});
