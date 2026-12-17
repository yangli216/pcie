import { describe, expect, it } from 'vitest';
import {
  clearActiveOutboundPatientName,
  getActiveOutboundPatientName,
  redactPatientNameInMessages,
  redactPatientNameInText,
  redactPatientNameInUnknown,
  REDACTED_PATIENT_NAME,
  sanitizePatientObjectForAi,
  setActiveOutboundPatientName,
} from './patientNameRedaction';

describe('patientNameRedaction', () => {
  it('redacts explicit patient name labels and JSON fields while preserving staff names and clinical terms', () => {
    const raw = [
      '姓名：张三',
      '患者姓名: 李四',
      '病人姓名：王五',
      '患者：赵六，男，40岁',
      '患者：男，40岁',
      '患者：患儿',
      '医生姓名：张医生',
      '接诊医生：刘医生',
      '{"patientName":"孙七","naPi":"周八"}',
    ].join('\n');

    const redacted = redactPatientNameInText(raw);

    expect(redacted).toContain(`姓名：${REDACTED_PATIENT_NAME}`);
    expect(redacted).toContain(`患者姓名: ${REDACTED_PATIENT_NAME}`);
    expect(redacted).toContain(`病人姓名：${REDACTED_PATIENT_NAME}`);
    expect(redacted).toContain(`患者：${REDACTED_PATIENT_NAME}，男，40岁`);
    expect(redacted).toContain('患者：男，40岁');
    expect(redacted).toContain('患者：患儿');
    expect(redacted).toContain('医生姓名：张医生');
    expect(redacted).toContain('接诊医生：刘医生');
    expect(redacted).toContain(`"patientName":"${REDACTED_PATIENT_NAME}"`);
    expect(redacted).toContain(`"naPi":"${REDACTED_PATIENT_NAME}"`);
    expect(redacted).not.toMatch(/张三|李四|王五|赵六|孙七|周八/);
  });

  it('redacts free-text occurrences for patient names with length >= 2 and avoids single-character false positives', () => {
    expect(redactPatientNameInText('报告提示张海洋血压偏高，建议复查。', '张海洋'))
      .toBe(`报告提示${REDACTED_PATIENT_NAME}血压偏高，建议复查。`);

    expect(redactPatientNameInText('患者血压高，白细胞升高，咳黄痰。', '高'))
      .toBe('患者血压高，白细胞升高，咳黄痰。');

    expect(redactPatientNameInText('患者表现为发热，患儿精神尚可。', '患儿'))
      .toBe('患者表现为发热，患儿精神尚可。');
  });

  it('redacts messages immutably and sanitizes patient objects/records for AI', () => {
    const messages = [
      { role: 'system', content: '系统规则' },
      { role: 'user', content: '患者张海洋咳嗽3天' },
    ];
    const redactedMessages = redactPatientNameInMessages(messages, '张海洋');
    expect(redactedMessages[1].content).toBe(`患者${REDACTED_PATIENT_NAME}咳嗽3天`);
    expect(messages[1].content).toBe('患者张海洋咳嗽3天');

    const patient = { patientId: 'P1', patientName: '张海洋', gender: '男', demographics: { name: '张海洋' } };
    expect(sanitizePatientObjectForAi(patient)).toEqual({
      patientId: 'P1',
      patientName: REDACTED_PATIENT_NAME,
      gender: '男',
      demographics: { name: REDACTED_PATIENT_NAME },
    });
    expect(patient.patientName).toBe('张海洋');

    const recordContext = {
      recordText: '张海洋因咳嗽就诊',
      nested: { patientName: '张海洋', items: ['张海洋体温38℃'] },
    };
    expect(redactPatientNameInUnknown(recordContext, '张海洋')).toEqual({
      recordText: `${REDACTED_PATIENT_NAME}因咳嗽就诊`,
      nested: { patientName: REDACTED_PATIENT_NAME, items: [`${REDACTED_PATIENT_NAME}体温38℃`] },
    });
  });

  it('tracks active outbound patient name state cleanly', () => {
    clearActiveOutboundPatientName();
    expect(getActiveOutboundPatientName()).toBe('');
    setActiveOutboundPatientName('  张海洋  ');
    expect(getActiveOutboundPatientName()).toBe('张海洋');
    clearActiveOutboundPatientName();
    expect(getActiveOutboundPatientName()).toBe('');
  });
});
