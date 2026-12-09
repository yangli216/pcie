export type OutpatientEmrTemplateMode = 'dynamic' | 'fixed';

export function getOutpatientEmrTemplateMode(): OutpatientEmrTemplateMode {
  return import.meta.env.VITE_OUTPATIENT_EMR_TEMPLATE_MODE === 'fixed' ? 'fixed' : 'dynamic';
}
