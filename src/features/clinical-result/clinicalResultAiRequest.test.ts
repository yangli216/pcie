import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  if (typeof globalThis.localStorage === 'undefined') {
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
      clear: () => undefined,
      length: 0,
      key: () => null,
    };
  }
});

import { PROMPTS } from '@/prompts';
import { buildClinicalResultTreatmentRequestSpec } from './clinicalResultAiRequest';

describe('buildClinicalResultTreatmentRequestSpec', () => {
  it('places static catalogs at the end of system and omits them from user with redacted patient names', () => {
    const inventoryPrompt = '【当前可用发药药房有效库存目录】\n- M001|阿莫西林胶囊|0.25g';
    const patientASpec = buildClinicalResultTreatmentRequestSpec(
      'medication',
      {
        patientName: '张三',
        gender: '男',
        age: '45岁',
        diagnosisName: '急性支气管炎',
        diagnosisCode: 'J20.900',
        chiefComplaint: '咳嗽3天',
        availableMedicineInventory: inventoryPrompt,
      },
      PROMPTS.consultation.treatmentRecommendation,
      { consultationId: 'visit-a' },
    );
    const patientBSpec = buildClinicalResultTreatmentRequestSpec(
      'medication',
      {
        patientName: '李四',
        gender: '女',
        age: '28岁',
        diagnosisName: '急性咽炎',
        diagnosisCode: 'J02.900',
        chiefComplaint: '咽痛2天',
        availableMedicineInventory: inventoryPrompt,
      },
      PROMPTS.consultation.treatmentRecommendation,
      { consultationId: 'visit-b' },
    );

    expect(patientASpec.messages[0]?.role).toBe('system');
    expect(patientASpec.messages[0]?.content).toContain(inventoryPrompt);
    expect(patientASpec.messages[0]?.content.endsWith(inventoryPrompt)).toBe(true);
    expect(patientASpec.messages[0]?.content).toBe(patientBSpec.messages[0]?.content);

    expect(patientASpec.messages[1]?.role).toBe('user');
    expect(patientASpec.messages[1]?.content).not.toContain(inventoryPrompt);
    expect(patientASpec.messages[1]?.content).not.toContain('张三');
    expect(patientASpec.messages[1]?.content).toContain('患者，男，45岁');
  });

  it('places auxiliary exam/lab catalog at the end of system for cache sharing across patients', () => {
    const auxCatalog = '【检查目录】\nE001|胸部正位片\n【检验目录】\nL001|血常规|组合';
    const specA = buildClinicalResultTreatmentRequestSpec(
      'exam',
      {
        patientName: '王五',
        gender: '男',
        age: '50岁',
        diagnosisName: '社区获得性肺炎',
        diagnosisCode: 'J15.900',
        chiefComplaint: '发热咳嗽',
        availableExamLabCatalog: auxCatalog,
        requestedTypes: ['exam', 'lab_test'],
      },
      PROMPTS.consultation.auxiliaryCatalogRecommendation,
    );

    expect(specA.messages[0]?.content).toContain(auxCatalog);
    expect(specA.messages[1]?.content).not.toContain(auxCatalog);
    expect(specA.messages[1]?.content).not.toContain('王五');
    expect(specA.messages[1]?.content).toContain('见 system 消息末尾');
  });
});
