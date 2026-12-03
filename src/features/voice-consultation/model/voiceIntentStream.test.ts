import { describe, expect, it } from 'vitest';
import missingWrapper from './__fixtures__/missing-event-wrapper.ndjson?raw';
import {
  applyVoiceIntentStreamEvent,
  createVoiceIntentStreamAccumulator,
  createVoiceIntentStreamParser,
  sanitizeExplicitTreatmentHints,
  sanitizeVoiceExtractionTreatmentSections,
  type VoiceIntentStreamEvent,
} from './voiceIntentStream';

describe('voiceIntentStream', () => {
  it.each([
    '```json\n{"event":"record_core","data":{}}\n{"event":"done","data":{}}\n```',
    '[\n{"event":"record_core","data":{}},\n{"event":"done","data":{}}\n]',
  ])('retains complete fenced and multiline array event responses', text => {
    const events: string[] = [];
    const parser = createVoiceIntentStreamParser(event => events.push(event.event));
    for (const character of text) parser.push(character);
    parser.flush();
    expect(events).toEqual(['record_core', 'done']); expect(parser.issues).toEqual([]);
  });
  it.each([1, 7, 1024])('recovers the configured model missing-envelope response across %s-character chunks without losing later partitions', size => {
    const accumulator = createVoiceIntentStreamAccumulator();
    const parser = createVoiceIntentStreamParser(event => applyVoiceIntentStreamEvent(accumulator, event));
    for (let i = 0; i < missingWrapper.length; i += size) parser.push(missingWrapper.slice(i, i + size));
    parser.flush();
    expect(parser.issues.map(issue => issue.kind)).toEqual(Array(3).fill('closed-event-wrapper'));
    expect(parser.issues.every(issue => missingWrapper.includes(issue.raw))).toBe(true);
    expect(accumulator.payload.recordDraft?.chiefComplaint).toBe('咳嗽、感冒2天');
    expect(accumulator.payload.recordDraft?.templateChapterFieldValues?.['现病史']).toHaveProperty('现病史文本');
    expect(accumulator.readySections).toContain('record_core');
    expect(accumulator.readySections).toContain('diagnoses');
    expect(accumulator.readySections).toContain('recommendation_plan');
    expect(accumulator.readySections).toContain('record_extra');
  });

  it.each(['{"event":"template_chapter","data":{"chapterId":"history","fieldValues":{"x":"unfinished',
    '{"event":"template_chapter","data":{"chapterId":"history","fieldValues":{"x":',
    '{"event":"template_chapter","data":{"chapterId":"history","fieldValues":{'])('preserves an unrecoverable frame and still delivers the next independent event: %s', raw => {
    const events: string[] = [];
    const parser = createVoiceIntentStreamParser(event => events.push(event.event));
    parser.push(raw + '\n{"event":"record_core","data":{"chiefComplaint":"咳嗽"}}\n'); parser.flush();
    expect(parser.issues).toEqual([{ kind: 'malformed-event', raw }]);
    expect(events).toEqual(['record_core']);
  });

  it.each([1, 13, 1024])('recovers complete event values and preserves the original frames across %i-character chunks', size => {
    const rawFrames = [
      "{'event':'record_core',data:{chiefComplaint:'咳嗽2天'}}",
      '{"event":"history_context","data":{"personalHistory":"无" "familyHistory":"未知"}}',
      '{"event":"diagnoses","data":[{"name":"合成诊断"},]}',
      '{"event":"done","data":false,}',
    ];
    const events: VoiceIntentStreamEvent[] = [];
    const parser = createVoiceIntentStreamParser(event => events.push(event));
    const stream = rawFrames.join('\r\n');
    for (let index = 0; index < stream.length; index += size) {
      parser.push(stream.slice(index, index + size));
    }
    parser.flush();

    expect(events).toEqual([
      { event: 'record_core', data: { chiefComplaint: '咳嗽2天' } },
      { event: 'history_context', data: { personalHistory: '无', familyHistory: '未知' } },
      { event: 'diagnoses', data: [{ name: '合成诊断' }] },
      { event: 'done', data: false },
    ]);
    expect(parser.issues).toEqual(rawFrames.map(raw => ({ kind: 'repaired-event-syntax', raw })));
  });

  it('preserves quotes, punctuation and escapes in complete field values on strict and recovered frames', () => {
    const events: VoiceIntentStreamEvent[] = [];
    const parser = createVoiceIntentStreamParser(event => events.push(event));
    const event = {
      event: 'record_core',
      data: { chiefComplaint: `含引号 "及'"、反斜线 \\、换行\n及分隔符 ,:[]{}` },
    };
    const strict = JSON.stringify(event);
    const trailingComma = strict.slice(0, -1) + ',}';
    for (const character of strict + '\n' + trailingComma) parser.push(character);
    parser.flush();

    expect(events).toEqual([event, event]);
    expect(parser.issues).toEqual([{ kind: 'repaired-event-syntax', raw: trailingComma }]);
  });

  it('keeps line-leading event-shaped objects inside a valid data array', () => {
    const raw = '{"event":"diagnoses","data":[\n  {"event":"done","data":{}},\n  {"event":"record_core","data":false}\n]}';
    const events: VoiceIntentStreamEvent[] = [];
    const parser = createVoiceIntentStreamParser(event => events.push(event));
    for (const character of raw) parser.push(character);
    parser.flush();

    expect(events).toEqual([JSON.parse(raw)]);
    expect(parser.issues).toEqual([]);
  });

  it('waits for the end of the stream before closing a final event envelope', () => {
    const raw = '{"event":"template_chapter","data":{"chapterId":"history","fieldValues":{"x":"已有记录"}}';
    const events: VoiceIntentStreamEvent[] = [];
    const parser = createVoiceIntentStreamParser(event => events.push(event));
    parser.push(raw);
    expect(events).toEqual([]);
    expect(parser.issues).toEqual([]);
    parser.flush();

    expect(events).toEqual([{ event: 'template_chapter', data: { chapterId: 'history', fieldValues: { x: '已有记录' } } }]);
    expect(parser.issues).toEqual([{ kind: 'closed-event-wrapper', raw }]);
  });

  it.each([
    '{"event":"diagnoses","data":[{"code":}]}',
    '{"event":"record_core","data":{"count" 5}}',
    '{"event":"record_core","data":{主诉:"咳嗽"}}',
    '{"event":"record_core","data":{"主诉":咳嗽}}',
    '{"event":"record_core","data":{"主诉" "咳嗽"}}',
    '{“event”:“record_core”,“data”:{“主诉”:“咳嗽”}}',
    '{"event":"record_core","data":{"chiefComplaint":"头痛","chiefComplaint":"胸痛",}}',
    '{"event":"record_core","data":{"chiefComplaint":"半句',
    '{"event":"diagnoses","data":[{"name":"合成诊断"}',
    '{"event":"diagnoses","data":[],"extra":true,}',
    '{"event":"unknown_event","data":[],}',
  ])('preserves the malformed event and isolates it from the following recovered event: %s', raw => {
    const events: VoiceIntentStreamEvent[] = [];
    const parser = createVoiceIntentStreamParser(event => events.push(event));
    const following = '{"event":"done","data":{},}';
    for (const character of raw + '\n' + following) parser.push(character);
    parser.flush();

    expect(events).toEqual([{ event: 'done', data: {} }]);
    expect(parser.issues).toEqual([
      { kind: 'malformed-event', raw },
      { kind: 'repaired-event-syntax', raw: following },
    ]);
  });
  it('propagates a result handler failure instead of treating it as malformed JSON', () => {
    const failure = new Error('synthetic result application failed');
    let events = 0;
    const parser = createVoiceIntentStreamParser(() => { events += 1; throw failure; });
    expect(() => parser.push('{"event":"record_core","data":{"chiefComplaint":"咳嗽、感冒2天"}}\n{"event":"done","data":{}}\n')).toThrow(failure);
    expect(events).toBe(1);
  });
  it('parses chunked NDJSON events and builds a compatible extraction payload', () => {
    const accumulator = createVoiceIntentStreamAccumulator();
    const parser = createVoiceIntentStreamParser((event) => applyVoiceIntentStreamEvent(accumulator, event));

    parser.push('{"event":"record_core","data":{"chiefComplaint":"咳嗽2天"}}\n{"event":"diag');
    parser.push('noses","data":[{"name":"急性支气管炎"}]}\n');
    parser.push('{"event":"history_context","data":{"personalHistory":"吸烟20年","menstrualHistory":"周期28天"}}\n');
    parser.push('{"event":"record_suggestions","data":[{"field":"physicalExam","question":"核查肺部听诊","negativeRecordText":"双肺未闻及啰音","priority":"general"}]}\n');
    parser.push('{"event":"record_extra","data":{"physicalExam":"血压128/76mmHg"}}\n');
    parser.push('{"event":"recommendation_plan","data":{"mode":"diagnostic_first","recommendNow":["lab_test"]}}');
    parser.flush();

    expect(accumulator.payload.recordDraft?.chiefComplaint).toBe('咳嗽2天');
    expect(accumulator.payload.recordDraft?.personalHistory).toBe('吸烟20年');
    expect(accumulator.payload.recordDraft?.menstrualHistory).toBe('周期28天');
    expect(accumulator.payload.recordDraft?.physicalExam).toBe('血压128/76mmHg');
    expect(accumulator.payload.recordFactSuggestions?.[0]?.negativeRecordText).toBe('双肺未闻及啰音');
    expect(accumulator.payload.diagnosisHints?.[0]?.name).toBe('急性支气管炎');
    expect(accumulator.payload.recommendationPlan?.mode).toBe('diagnostic_first');
    expect(accumulator.readySections).toEqual([
      'record_core',
      'diagnoses',
      'history_context',
      'record_suggestions',
      'record_extra',
      'recommendation_plan',
    ]);
  });

  it('ignores ordinary pretty-printed JSON so the legacy parser can handle it at completion', () => {
    const events: unknown[] = [];
    const parser = createVoiceIntentStreamParser((event) => events.push(event));
    parser.push('{\n  "recordDraft": {\n    "chiefComplaint": "咳嗽"\n  }\n}');
    parser.flush();
    expect(events).toEqual([]);
  });

  it('keeps chapter patches by source ID when an optional record partition reports a partial map', () => {
    const state = createVoiceIntentStreamAccumulator();
    applyVoiceIntentStreamEvent(state, { event: 'template_chapter', data: { chapterId: 'first', text: '已到达正文' } });
    applyVoiceIntentStreamEvent(state, { event: 'record_extra', data: { templateChapterTexts: { second: '第二章', first: null } } });
    expect(state.payload.recordDraft?.templateChapterTexts).toEqual({ first: '已到达正文', second: '第二章' });
    expect(state.readySections).toEqual(['record_extra']);
  });

  it('replaces a revised chapter and its old field bindings together, preserving other source chapters', () => {
    const state = createVoiceIntentStreamAccumulator();
    for (const data of [
      { chapterId: 'history', text: '三天', fieldValues: { duration: '3' } },
      { chapterId: 'exam', fieldValues: { weight: '54' } },
      { chapterId: 'history', text: '病程待核对。' },
    ]) applyVoiceIntentStreamEvent(state, { event: 'template_chapter', data });
    expect(state.payload.recordDraft?.templateChapterTexts).toEqual({ history: '病程待核对。' });
    expect(state.payload.recordDraft?.templateChapterFieldValues).toEqual({ history: {}, exam: { weight: '54' } });
  });

  it('parses pretty-printed, concatenated and array-wrapped stream events', () => {
    const accumulator = createVoiceIntentStreamAccumulator();
    const parser = createVoiceIntentStreamParser((event) => applyVoiceIntentStreamEvent(accumulator, event));

    parser.push('```json\n{\n  "event": "record_core",\n  "data": {"chiefComplaint": "头晕3天"}\n}\n```');
    parser.push('{"event":"diagnoses","data":[{"name":"眩晕综合征"}]}');
    parser.push('[{"event":"recommendation_plan","data":{"mode":"diagnostic_first"}},');
    parser.push('{"event":"done","data":{"error":false}}]');
    parser.flush();

    expect(accumulator.payload.recordDraft?.chiefComplaint).toBe('头晕3天');
    expect(accumulator.payload.diagnosisHints?.[0]?.name).toBe('眩晕综合征');
    expect(accumulator.payload.recommendationPlan?.mode).toBe('diagnostic_first');
    expect(accumulator.eventCount).toBe(4);
  });

  it('isolates malformed explicit orders without discarding valid orders or core payload', () => {
    const sanitized = sanitizeExplicitTreatmentHints([
      { type: { value: 'medicine' }, name: '硝苯地平片' },
      { type: 'exam', name: ' 心电图 ' },
      { type: 'medicine', name: '' },
    ]);

    expect(sanitized.hints).toEqual([
      expect.objectContaining({ type: 'examination', name: '心电图' }),
    ]);
    expect(sanitized.warnings).toHaveLength(2);

    const payloadResult = sanitizeVoiceExtractionTreatmentSections({
      recordDraft: { chiefComplaint: '头晕' },
      diagnosisHints: [{ name: '高血压' }],
      explicitTreatmentHints: [{ type: null, name: '氨氯地平片' }],
      error: false,
    });
    expect(payloadResult.payload).toEqual(expect.objectContaining({
      recordDraft: { chiefComplaint: '头晕' },
      diagnosisHints: [{ name: '高血压' }],
      explicitTreatmentHints: [],
      error: false,
    }));
    expect(payloadResult.warnings).toHaveLength(1);
  });

  it('records an explicit-order warning while keeping required stream sections usable', () => {
    const accumulator = createVoiceIntentStreamAccumulator();
    applyVoiceIntentStreamEvent(accumulator, {
      event: 'record_core',
      data: { chiefComplaint: '咳嗽2天' },
    });
    applyVoiceIntentStreamEvent(accumulator, {
      event: 'diagnoses',
      data: [{ name: '急性支气管炎' }],
    });
    applyVoiceIntentStreamEvent(accumulator, {
      event: 'recommendation_plan',
      data: { mode: 'parallel' },
    });
    applyVoiceIntentStreamEvent(accumulator, {
      event: 'explicit_orders',
      data: [{ type: ['medicine'], name: '阿莫西林胶囊' }],
    });

    expect(accumulator.readySections).toEqual(expect.arrayContaining([
      'record_core',
      'diagnoses',
      'recommendation_plan',
      'explicit_orders',
    ]));
    expect(accumulator.payload.explicitTreatmentHints).toEqual([]);
    expect(accumulator.protocolWarnings).toHaveLength(1);
  });
});
