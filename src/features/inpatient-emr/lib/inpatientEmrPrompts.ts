import type { InpatientEmrContext, InpatientEmrTemplateField } from '../types';
import type { HisInpatientOrder, HisOutpatientMedicalRecord } from '@/services/his';
import { stripHtmlToText } from '@shared/lib/stripHtmlToText';
import { isDailyProgressRecord } from './inpatientEmrDailyProgress';
import { groupInpatientHerbalOrders } from './inpatientEmrHerbalOrders';
import { isAdmissionTemplate } from './inpatientEmrTemplate';

export const INPATIENT_EMR_TEMPLATE_PARSE_PROMPT = [
  '你是一名住院电子病历模板解析助手。',
  '任务：解析输入的 EMR HTML 模板，提取可由 AI 生成或应由 HIS/系统填充的字段。',
  '输出 JSON 数组，每项包含 dataId、meaning、aiSuitable、source、dependencies、constraints。',
  '判定规则：患者身份、页眉、住院号、床号、记录时间、医生签名不得由 AI 自由生成；病历正文（如主诉、现病史、病程记录正文、诊疗计划等）可由 AI 基于 HIS 住院数据生成。',
].join('\n');

export function formatOutpatientRecordForAi(record: HisOutpatientMedicalRecord | null | undefined): string {
  if (!record) return '';
  const parts: string[] = [];
  if (record.documentTitle) parts.push(`【门诊病历标题】${record.documentTitle}`);
  if (record.chiefComplaint) parts.push(`【门诊主诉】${record.chiefComplaint}`);
  if (record.historyOfPresentIllness) parts.push(`【门诊现病史】${record.historyOfPresentIllness}`);
  if (record.pastHistory) parts.push(`【门诊既往史】${record.pastHistory}`);
  if (record.physicalExamination) parts.push(`【门诊体格检查】${record.physicalExamination}`);
  if (record.auxiliaryExamination) parts.push(`【门诊辅助检查】${record.auxiliaryExamination}`);
  if (record.diagnosis) parts.push(`【门诊诊断】${record.diagnosis}`);
  if (record.treatmentPlan) parts.push(`【门诊处置/医嘱】${record.treatmentPlan}`);
  if (record.vitalSigns) parts.push(`【门诊生命体征】${JSON.stringify(record.vitalSigns)}`);
  if (record.sourceFacts) parts.push(`【所选门诊就诊原始临床资料】${JSON.stringify(record.sourceFacts)}`);
  if (!record.contentPending) {
    const body = record.plainText?.trim() ?? stripHtmlToText(record.htmlContent || '');
    if (body) parts.push(`【门诊病历正文】${body}`);
  }
  if (record.documents?.length) {
    parts.push(`【门诊病历文书列表】${record.documents.map((doc) => [
      doc.title,
      doc.titleTime || doc.createdAt,
      doc.documentId,
    ].filter(Boolean).join(' / ')).join('；')}`);
  }
  if (record.contentPending) {
    parts.push('【门诊病历正文状态】已获取文书列表，但正文内容暂不可用；禁止仅根据文书标题推断主诉、现病史、查体或诊疗事实。');
  }
  return parts.join('\n');
}

export function inferPromptIntentByRecordType(recordType: string, baseIntent: string): string {
  const type = (recordType || '').trim();
  if (type.includes('出院') || type.includes('cy')) {
    return 'inpatientDischargeRecordSection';
  }
  if (type.includes('交接') || type.includes('交班') || type.includes('接班')) {
    return 'inpatientHandoverRecordSection';
  }
  if (type.includes('转科') || type.includes('转入') || type.includes('转出')) {
    return 'inpatientTransferRecordSection';
  }
  if (type.includes('抢救') || type.includes('qj')) {
    return 'inpatientRescueRecordSection';
  }
  if (type.includes('术前') || type.includes('sq')) {
    return 'inpatientPreoperativeRecordSection';
  }
  if (type.includes('术后') || type.includes('sh')) {
    return 'inpatientPostoperativeRecordSection';
  }
  if (type.includes('阶段小结') || type.includes('小结')) {
    return 'inpatientStageSummarySection';
  }
  return baseIntent || 'inpatientRecordSection';
}

const LEGACY_GENERATED_PROMPT_MARKER = '请为以下住院病历模板字段生成可直接回填的正文：';
const LEGACY_DEFAULT_GENERATOR_INSTRUCTION = '请根据住院病历模板字段信息，生成一个严谨、可审查、可直接用于 AI 回填该字段的提示词。'
  + '提示词必须约束 AI 仅依据住院登记、诊断、医嘱、体温单等已提供资料生成，'
  + '不得编造未提供的症状、查体、检查结果或治疗效果。';
const FIELD_BODY_OUTPUT_REQUIREMENT = '输出要求：只输出该字段应回填的正文，不输出字段名、JSON、解释、免责声明或无关内容。';
const NUMBER_FIELD_OUTPUT_REQUIREMENT = '数值字段回填要求：该字段是数值输入槽位，单位由模板展示。只返回有可靠来源的单个数值字符串，不附加单位、字段名、范围或说明；缺少可靠数值时返回空字符串，不写“暂无记录”等文字，不编造数值，也不自行换算单位。';
const LEGACY_BODY_LABELS = [
  '模板名称：', '记录类型：', '字段 data-id：', '字段名称：', '字段所属段落：',
  '字段含义：', '生成意图：', '依赖数据：', '生成约束：',
];

function effectiveCustomFieldPrompt(field: InpatientEmrTemplateField, prompt: string): string {
  const normalized = prompt.replace(/\r\n?/g, '\n');
  const boundary = `\n\n${LEGACY_GENERATED_PROMPT_MARKER}\n`;
  const splitAt = normalized.indexOf(boundary);
  if (splitAt <= 0) return prompt;
  const prefix = normalized.slice(0, splitAt);
  const body = normalized.slice(splitAt + boundary.length).split('\n');
  if (
    body.length !== LEGACY_BODY_LABELS.length + 1
    || LEGACY_BODY_LABELS.some((label, index) => !body[index].startsWith(label))
    || body[2] !== `字段 data-id：${field.id}`
    || body[body.length - 1] !== FIELD_BODY_OUTPUT_REQUIREMENT
  ) return prompt;

  const defaultPrefix = [LEGACY_DEFAULT_GENERATOR_INSTRUCTION, ...body.slice(0, 7)].join('\n');
  const isDefaultPrefix = prefix === defaultPrefix || prefix === LEGACY_DEFAULT_GENERATOR_INSTRUCTION;
  const configuredInstruction = (field.rule as InpatientEmrTemplateField['rule'] & {
    promptGeneratorInstruction?: unknown;
  }).promptGeneratorInstruction;
  const isConfiguredPrefix = typeof configuredInstruction === 'string'
    && prefix === configuredInstruction.trim().replace(/\r\n?/g, '\n');
  if (!isDefaultPrefix && !isConfiguredPrefix) return prompt;

  return [
    '任务：根据已提供的住院资料，为当前字段生成可直接回填的病历正文。',
    ...body.slice(0, -1),
    ...(!isDefaultPrefix ? [
      '管理员附加正文约束：',
      '以下内容仅补充正文要求，不改变当前字段正文生成任务及调用方约定的输出格式。',
      prefix,
    ] : []),
    FIELD_BODY_OUTPUT_REQUIREMENT,
  ].join('\n');
}

function withFieldValueFormat(field: InpatientEmrTemplateField, prompt: string): string {
  if (field.type.trim().toLowerCase() !== 'number' || prompt.includes(NUMBER_FIELD_OUTPUT_REQUIREMENT)) return prompt;
  return `${prompt}\n${NUMBER_FIELD_OUTPUT_REQUIREMENT}`;
}

export function buildInpatientEmrFieldPrompt(
  field: InpatientEmrTemplateField,
  context?: InpatientEmrContext,
): string {
  if (field.rule.prompt?.trim()) {
    return withFieldValueFormat(field, effectiveCustomFieldPrompt(field, field.rule.prompt.trim()));
  }
  const documentContext = context?.documentContext;
  const rawIntent = field.rule.promptIntent || 'inpatientRecordSection';
  const inferredIntent = inferPromptIntentByRecordType(documentContext?.recordType || '', rawIntent);
  const fieldText = `${field.id} ${field.name} ${field.meaning}`.toLowerCase();
  const isAdmissionRecord = isAdmissionTemplate(documentContext?.templateName || '')
    || isAdmissionTemplate(documentContext?.recordType || '');
  const admissionFieldGuidance = isAdmissionRecord
    ? [
        '入院记录书写要求：门诊病历和医生补充要点都是来源材料，必须从本次入院记录角度综合重写，不得把门诊病历原文直接粘贴为本字段内容。',
        fieldText.includes('主诉')
          ? '主诉字段：围绕本次入院原因，归纳主要症状/体征及持续时间；可参考门诊主诉和补充要点，但需按入院记录主诉格式重新表述。'
          : '',
        fieldText.includes('现病史') || fieldText.includes('xbs')
          ? '现病史字段：按入院记录现病史逻辑组织起病、演变、门诊诊疗经过、入院原因及当前情况；门诊病历仅作为病史来源，需结合医生补充信息重写。'
          : '',
      ].filter(Boolean)
    : [];

  return withFieldValueFormat(field, [
    `模板名称：${documentContext?.templateName || '住院病历模板'}`,
    `记录类型：${documentContext?.recordType || '住院病程记录'}`,
    `目标书写时间：${documentContext?.recordTime || '当前业务时间'}`,
    `目标书写日期：${documentContext?.recordDate || '当前业务日期'}`,
    `字段名称：${field.name || field.id}`,
    `字段含义：${field.meaning}`,
    `生成意图：${inferredIntent}`,
    `依赖数据：${(field.rule.dependencies || []).join('、') || '住院上下文'}`,
    `约束：${field.rule.constraints.join('；')}`,
    ...admissionFieldGuidance,
    `请为字段标识为“${field.id}”的项仅生成应回填的正文内容；字段值内不重复字段名、JSON 结构、说明或免责声明，整体响应格式遵循本次生成任务的 JSON 协议。`,
  ].join('\n'));
}

function herbalOrderText({ name, displayText, fullText, dose, unit }: HisInpatientOrder): string {
  const texts = [displayText, fullText].filter((text): text is string => typeof text === 'string' && Boolean(text.trim()));
  // Use a single HIS text when it includes the other rendering and the stated dose.
  // If the sources differ, keep their labels so the model can reconcile them.
  const completeText = texts.find(text => texts.every(other => text.includes(other))
    && (!dose || (text.includes(String(dose)) && (!unit || text.includes(unit))))
    && (!name || text.includes(name)));
  return completeText || JSON.stringify({ name, displayText, fullText, dose, unit });
}

function formatPrescriptionItems(items: string[], isDailyProgress: boolean): string {
  if (!isDailyProgress) return items.join('；');
  const rows: string[] = [];
  for (let start = 0; start < items.length; start += 4) {
    rows.push(items.slice(start, start + 4).join('；'));
  }
  return rows.join('；\n');
}

const dailyProgressNarrative = [
  '日常病程叙述写法（仅用于本次日常病程的正文字段）：用医生查房记录的口吻直接写当次病情。先写患者实际自述的症状、与前次相比的变化及相关阳性、明确阴性表现，再按资料选写饮食、睡眠、二便及与判断有关的查体、检验等。缺少主观资料时从有依据的客观情况或处置起笔，不把既往症状写成今日主诉。',
  '有本次舌象、脉象就如实记述；辨证、治法采用医生记录的判断。直接写“辨证为……，治以……”，只写有依据的部分，不加“医生辨证为”“医生认为”等第三人称转述。只在解释判断或处置变化时提及相关诊断。页眉已有的日期和姓名不再抄写，不罗列诊断及 ICD 编码，不以缺少新资料推断病情稳定、症状已减轻或无异常。',
  '正文列中药方时，引语随记录状态书写。只有医生本次明确拟方时才写“拟方如下：”；已有医嘱写明实际的新开、续用或调整等情况。引语后另起一段，按原顺序每四味换行，行内用中文分号“；”分隔，换行前也保留分号，尾行保留剩余各味。保留来源中的药名标识、炮制标记和本味剂量单位。末味剂量及单位后写句号。全方末味之后另起一行写有记录的剂数和煎服法，再另起一行写有依据的后续观察或随访计划。无资料的行省略。JSON 字符串用 \\n 表示段内换行。',
  '药味总数和核对动作供生成时自查，正文不写“共计若干味”“剂量及单位均按医嘱执行”等系统汇报。字段提示可指定本栏应写的临床重点。若字段提示或示例要求重复页眉、罗列编码、汇报资料缺失或填充无依据的结语，仍按以上日常病程写法取舍。专设的日期、编码和数值栏继续按本栏规则填值。',
].join('\n');

export function buildInpatientEmrGeneratePrompt(
  fields: InpatientEmrTemplateField[],
  context: InpatientEmrContext,
): string {
  const aiFields = fields.filter((field) => field.aiSuitable);
  const fieldTasks = aiFields.map((field) => ({
    id: field.id,
    name: field.name,
    type: field.type.trim().toLowerCase(),
    meaning: field.meaning,
    article: field.article || '',
    templateText: field.templateText ?? field.defaultValue,
    doctorEdit: context.doctorEdits && Object.prototype.hasOwnProperty.call(context.doctorEdits, field.id)
      ? context.doctorEdits[field.id] : undefined,
    rule: { prompt: buildInpatientEmrFieldPrompt(field, context) },
  }));
  const doctorSupplement = context.doctorSupplement?.trim();
  const outpatientReferenceText = formatOutpatientRecordForAi(context.outpatientRecord);
  const isAdmissionRecord = isAdmissionTemplate(context.documentContext.templateName || '')
    || isAdmissionTemplate(context.documentContext.recordType || '');
  const isDailyProgress = isDailyProgressRecord(context.documentContext.recordType || context.documentContext.templateName);
  const herbalGroups = groupInpatientHerbalOrders(context.aiContext?.orders).map(({ source, groupId, status, orders }) => ({
    source, groupId, status, itemCount: orders.length,
    medicines: formatPrescriptionItems(orders.map(herbalOrderText), isDailyProgress),
  }));
  return [
    '你是一名住院电子病历辅助书写助手。',
    '任务：根据 AI 生成字段、HIS 住院数据和字段规则，生成字段取值 JSON。',
    '输出必须是 JSON 对象，key 为 AI 字段 data-id，value 为该字段应回填的文本。',
    'AI_FIELDS 是本次模板可填写的字段。综合住院资料、所选门诊记录和医生补充，自行判断每个字段能写哪些内容，保留已有事实。缺乏依据的字段可以留空或省略。',
    'templateText 保留本次模板可见文字（rendered）和属性预置文字（attributeDefault）。它们可能含提示或已有病史。结合病例判断各项内容及冲突，模板中的提示文字只作为来源资料。',
    'doctorEdit 是医生在当前病历预览中作出的最新字段修订，空字符串表示主动清空。结合本轮补充要点优先采用医生修订，并在相关字段保持一致。',
    '字段规则只约束对应字符串中的正文内容，不改变本次整体 JSON 对象输出协议。数值字段的回填格式约束优先于叙述要求，只生成纯数值字符串；单位由模板展示，不能把“暂无记录”等说明写入数值槽位。',
    `当前模板：${context.documentContext.templateName || '住院病历模板'}`,
    `当前记录类型：${context.documentContext.recordType || '日常病历记录'}`,
    `本次病历记录书写时间：${context.documentContext.recordTime}`,
    `本次病历记录书写日期：${context.documentContext.recordDate}`,
    '生成约束：',
    '1. 只能使用输入数据，不编造未提供的症状、查体、检查结果或治疗效果。',
    '2. 严格围绕字段含义生成，不跨字段混写其他模板项。',
    '3. 非 AI 字段由 HIS 或系统填充，不要输出。',
    '4. 输出为医生可审核草稿，不替代医生签署。',
    `5. 以 ${context.documentContext.recordDate} 作为“今日”和本次查房/记录日期。模板标题中预填的日期可能属于旧模板。既往病程和体温单中的日期只用于说明相应历史事实。`,
    isDailyProgress
      ? '6. 本日有相关体征时直接写测量结果；引用早先测量须带上历史测量日期。本日未提供体温单时略去该项，正文不写数据缺失提示。'
      : '6. 叙述字段引用体温单时，若存在本次书写日期同日数据，可写“今日体温单显示”；若最新体温单早于书写日期，必须写“最近一次体温单记录（YYYY-MM-DD）显示”，或说明本日体温单暂无记录。数值字段只按该字段的数值回填格式作答。',
    '7. 可用 summary、recentNotes、longStaySummary 概括住院经过。orders.summary 可能只列一张处方的前几味，引用具体医嘱时以本次 HIS 医嘱明细核对。',
    '8. 检验检查结果必须区分“异常结果/阳性结论/历史摘要”，没有提供结果时不要编造检查发现。',
    '9. 既往病程用于保持连续性，不要把前序记录的日期、体征或治疗效果误写成本次 recordDate 当天事实。',
    '10. 医嘱按原状态表述：“新开”描述为新开，执行、继续执行或停用须有相应记录。正文列出中药处方时，按同方原顺序逐味列全药名、炮制标记、各自剂量和单位，核对至末味。煎药处置单列；总量与单味剂量分开，剂数、煎服法、频次仅引用 HIS 明示的资料。同方归属不明时保留原医嘱表述。',
    '11. previousRecords 中 medType=0 表示入院记录，已结构化抽取 chiefComplaint、presentIllness 和 structuredSections；生成病程时优先把主诉、现病史作为病史背景，不要复述整篇入院记录。',
    isDailyProgress ? dailyProgressNarrative : [
      '12. 针对长期住院且病情平稳无明显变化的患者，病程记录应重点概括今日生命体征与继续原治疗方案，行文保持精炼，避免无意义地机械重复既往病理事实。',
      '13. 日常病程正文按已有资料组织：概括本次患者情况，引用实际提供的检验检查及医嘱，表述有依据的病情判断和诊疗计划。缺少本次症状、查体或检查记录时，不据此写“病情平稳”“无新发症状”或“检查无异常”。',
    ].join('\n'),
    '14. 严格保证各 AI 字段生成的正文边界独立。例如生成“诊疗经过”时切勿混写“入院情况”或“诊疗计划”等其他字段的内容，各字段应根据其特定的含义 and 约束精准独立作答，禁止内容交叉粘连。',
    '15. 未提供本次记录日期的体征或检验检查数据时，对应字段允许返回空字符串或仅描述已提供事实；未提供结果不等于患者未做检查，不得写成“近期未做此项检查”、正常、病情好转或其他推断事实。',
    '16. 在生成主诉、现病史、既往史、查房记录等正文字段时，禁止在正文开头或段落中重复输出患者的基本身份信息（如患者姓名、性别、年龄、住院号等基本信息描述，因病历页眉中已有展示），应当直接开始书写对应的临床正文内容（如查房记录直接从今日病情写起，主诉直接书写主要症状与持续时间）。',
    isAdmissionRecord
      ? '17. 当前为入院记录/首次记录时，必须以“本次入院病历书写”为目标重组材料：门诊病历用于提供入院前病史、门诊诊疗经过和初步诊断，医生补充要点用于补充或校正最新事实；两者可以同时引用并综合判断，不是互斥来源。'
      : '',
    isAdmissionRecord
      ? '18. 严禁把门诊主诉、门诊现病史或门诊病历正文原样复制到入院记录字段。应结合住院登记、门诊病历和医生补充要点，按入院记录的主诉、现病史、入院情况等字段要求重新组织语言。'
      : '',
    doctorSupplement
      ? '19. 医生补充要点优先级高于 HIS 摘要和门诊病历中的模糊或较旧信息；可作为本次入院/查房的主观症状、查体发现、诊疗判断或计划依据，但不得扩展成补充要点之外的事实。'
      : '',
    outpatientReferenceText
      ? '20. 检测到医生引用了门诊病历（OUTPATIENT_RECORD_REFERENCE）。若引用中包含门诊主诉、现病史、诊断或“门诊病历正文”等事实，只能作为入院记录病史来源参考；若引用只包含文书列表且标记正文暂不可用，禁止根据文书标题扩展病史事实。'
      : '',
    doctorSupplement ? `DOCTOR_SUPPLEMENT=${doctorSupplement}` : '',
    outpatientReferenceText ? `OUTPATIENT_RECORD_REFERENCE=${outpatientReferenceText}` : '',
    `AI_FIELDS=${JSON.stringify(fieldTasks, null, 2)}`,
    `HIS_AI_CONTEXT=${JSON.stringify(context.aiContext || null, null, 2)}`,
    `PATIENT_INFO=${JSON.stringify({
      name: context.registration?.name || '',
      gender: context.registration?.gender || '',
      age: context.registration?.ageText || context.registration?.inHospitalAgeText || '',
      inpatientNo: context.registration?.inpatientNo || '',
      bedNo: context.registration?.bedNo || '',
      admissionTime: context.registration?.admissionTime || '',
      allergyText: context.registration?.allergyText || '',
    }, null, 2)}`,
    herbalGroups.length ? '下列整方引用文字取自 HIS_AI_CONTEXT.orders，按来源、组号和医嘱状态分列。列出某方组成时逐项引用 medicines，并按 itemCount 核对条目数和末味。各项以 HIS 原文或带来源字段的明细呈现，正文只写临床内容。不同来源涉及同一医嘱时核对原记录，避免重复列方或混写不同状态。' : '',
    herbalGroups.length ? `INPATIENT_HERBAL_ORDER_GROUPS=${JSON.stringify(herbalGroups)}` : '',
  ].join('\n');
}
