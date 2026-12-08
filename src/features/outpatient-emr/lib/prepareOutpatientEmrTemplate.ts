import type { OutpatientEmrTemplateSource } from '../api/outpatientEmrTemplateDecodeService';
import type { persistOutpatientEmrTemplateSnapshot, resolveOutpatientEmrTemplateSnapshot } from '../api/outpatientEmrTemplateSnapshotService';
import { OutpatientEmrError, type parseOutpatientEmrTemplate, type restoreOutpatientEmrTemplateFromSnapshot } from './outpatientEmrTemplate';
import type { hashOutpatientEmrTemplate } from './outpatientEmrWriteback';
import type { OutpatientEmrAnalysisRequest, OutpatientEmrTemplateField, OutpatientEmrTemplateParseResult, OutpatientFieldPolicy } from '../types';

import { isAdministrativeTemplateSlot } from './outpatientEmrPromptGenerator';

interface PreparationDependencies {
  hashTemplate: typeof hashOutpatientEmrTemplate;
  resolveTemplateSnapshot: typeof resolveOutpatientEmrTemplateSnapshot;
  restoreTemplateFromSnapshot: typeof restoreOutpatientEmrTemplateFromSnapshot;
  parseTemplate: typeof parseOutpatientEmrTemplate;
  persistTemplateSnapshot: typeof persistOutpatientEmrTemplateSnapshot;
}

export interface PreparedOutpatientEmrTemplate {
  template: OutpatientEmrTemplateParseResult;
  source: OutpatientEmrTemplateSource;
  templateHash: string;
}

function withPolicy(
  template: OutpatientEmrTemplateParseResult, policy: OutpatientFieldPolicy,
  snapshotId: string, sourceChanged: boolean,
): OutpatientEmrTemplateParseResult {
  const byId = new Map(policy.fields.map(rule => [rule.fieldId, rule]));
  const fields = template.fields.map(field => {
    let generationRule = byId.get(field.id);
    const fallback = generationRule?.unmentionedDefault;
    if (sourceChanged && generationRule && fallback && (field.dictionaryItems.length
      ? !field.dictionaryItems.some(item => item.text === fallback)
      : Boolean(field.baselineValue))) {
      generationRule = { ...generationRule, unmentionedDefault: null };
    }
    const visible = policy.fieldVisibility?.[field.id] !== false;
    const protectedSlot = isAdministrativeTemplateSlot(field.id, field.name,
      [field.articleId, field.articleTemplateId, field.articleName, field.articleDefinitionName]);
    const aiSuitable = policy.templateState === 'enabled' && !protectedSlot && !field.readonly && generationRule?.aiSuitable === true;
    if (!generationRule) {
      const policyDisposition = policy.templateState === 'enabled' ? 'unresolved' as const : 'inactive' as const;
      return { ...field, aiSuitable, visible, policyDisposition };
    }
    return { ...field, aiSuitable, visible, generationRule };
  });
  const targets = new Set(template.targetFields.map(field => field.id));
  return { ...template, fields, targetFields: fields.filter(field => targets.has(field.id)), fieldPolicy: policy, snapshotId };
}

/** Keep the current renderer's values, dictionary and permissions when the registered ID is reused. */
function applyRegisteredMappings(current: OutpatientEmrTemplateField[], registered: OutpatientEmrTemplateField[]) {
  const byId = new Map(registered.map(field => [field.id, field]));
  return current.flatMap(field => {
    const baseline = byId.get(field.id);
    if (!baseline || baseline.type !== field.type || baseline.articleId !== field.articleId
      || baseline.articleTemplateId !== field.articleTemplateId) return [];
    return [{
      ...field,
      readonly: field.readonly || baseline.readonly,
      recordField: baseline.recordField,
      mappingSource: baseline.mappingSource,
      projectionMode: baseline.projectionMode,
    }];
  });
}

/** Both outpatient entry points resolve approved mappings, or register a new local parse, before generation. */
export async function prepareOutpatientEmrTemplate(
  request: OutpatientEmrAnalysisRequest, source: OutpatientEmrTemplateSource,
  deps: PreparationDependencies, isCurrent: () => boolean, onHashed?: (hash: string) => void,
): Promise<PreparedOutpatientEmrTemplate | undefined> {
  const templateHash = await deps.hashTemplate(source.templateHtml, source.templateDefinition);
  if (!isCurrent()) return;
  onHashed?.(templateHash);
  let resolution: Awaited<ReturnType<typeof resolveOutpatientEmrTemplateSnapshot>>;
  try {
    resolution = await deps.resolveTemplateSnapshot({ templateId: request.templateId, templateHash });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new OutpatientEmrError('TEMPLATE_SNAPSHOT_FAILED', `历史模板解析查询失败，尚未启动模型分析：${message}`);
  }
  if (!isCurrent()) return;
  function restore(registered: { templateHash: string; fields: OutpatientEmrTemplateField[] }, parsed?: OutpatientEmrTemplateParseResult) {
    if (!registered.fields.length) {
      throw new OutpatientEmrError('NO_SUPPORTED_TEMPLATE_FIELDS', '该门诊模板已没有已登记字段，请核对后台字段配置。');
    }
    let fields = registered.fields;
    if (registered.templateHash !== templateHash) {
      const current = parsed ?? deps.parseTemplate(source.templateHtml, source.templateDefinition, request.targetFieldIds);
      fields = applyRegisteredMappings(current.fields, fields);
    }
    return deps.restoreTemplateFromSnapshot(source.templateHtml, fields, request.targetFieldIds, source.templateDefinition);
  }
  if (resolution.cacheHit) {
    if (!resolution.id || !resolution.parseResult || !resolution.fieldPolicy) {
      throw new OutpatientEmrError('TEMPLATE_SNAPSHOT_FAILED', '历史模板解析命中但缺少完整字段快照，尚未启动模型分析。');
    }
    const template = restore({ templateHash: resolution.templateHash, fields: resolution.parseResult.fields });
    return { source, template: withPolicy(template, resolution.fieldPolicy, resolution.id, resolution.templateHash !== templateHash), templateHash };
  }
  const template = deps.parseTemplate(source.templateHtml, source.templateDefinition, request.targetFieldIds);
  if (!isCurrent()) return;
  let receipt: Awaited<ReturnType<typeof persistOutpatientEmrTemplateSnapshot>>;
  try {
    receipt = await deps.persistTemplateSnapshot({ request, template, templateHash });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new OutpatientEmrError('TEMPLATE_SNAPSHOT_FAILED', `新模板解析登记失败，尚未启动模型分析：${message}`);
  }
  if (!isCurrent()) return;
  const registered = restore({ templateHash: receipt.templateHash, fields: receipt.parseResult.fields }, template);
  return { source, templateHash, template: withPolicy(registered, receipt.fieldPolicy, receipt.id, receipt.templateHash !== templateHash) };
}
