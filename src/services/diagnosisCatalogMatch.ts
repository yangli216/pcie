export interface DiagnosisCatalogCandidate {
  id: string;
  code: string;
  name: string;
  keywords?: string[];
}

export type DiagnosisCatalogAssessmentStatus =
  | 'exact'
  | 'compatible'
  | 'ambiguous'
  | 'conflict'
  | 'unmatched';

export interface DiagnosisCatalogAssessment<T extends DiagnosisCatalogCandidate = DiagnosisCatalogCandidate> {
  status: DiagnosisCatalogAssessmentStatus;
  matchedItem: T | null;
  suggestedMatchItem: T | null;
  alternatives: T[];
  reason: string;
}

export interface AssessDiagnosisCatalogMatchInput<T extends DiagnosisCatalogCandidate> {
  queryName: string;
  icdCode?: string;
  catalog: readonly T[];
}

type ModifierGroup =
  | 'course'
  | 'laterality'
  | 'type'
  | 'etiology'
  | 'severity'
  | 'nature'
  | 'resp_tract'
  | 'gi_tract'
  | 'spine_segment'
  | 'limb_joint';

interface ModifierDefinition {
  group: ModifierGroup;
  value: string;
  patterns: RegExp[];
  stripPatterns?: RegExp[];
  conflictOnly?: boolean;
}

interface DiagnosisSemantics {
  normalizedName: string;
  coreName: string;
  modifiers: Partial<Record<ModifierGroup, string>>;
  characters: ReadonlySet<string>;
}

interface RankedCandidate<T extends DiagnosisCatalogCandidate> {
  item: T;
  semantics: DiagnosisSemantics;
  nameScore: number;
  icdScore: number;
  conflicts: ModifierGroup[];
  targetAddsModifiers: ModifierGroup[];
  sourceDropsModifiers: ModifierGroup[];
}

const CONFLICT_ONLY_GROUPS = new Set<ModifierGroup>([
  'resp_tract',
  'gi_tract',
  'spine_segment',
  'limb_joint',
]);

const MODIFIER_DEFINITIONS: ModifierDefinition[] = [
  {
    group: 'course',
    value: 'acute_on_chronic',
    patterns: [/慢性.*(?:急性发作|急性加重|急发)/u, /(?:急性发作|急性加重).*慢性/u],
    stripPatterns: [/慢性/gu, /急性发作/gu, /急性加重/gu, /急发/gu],
  },
  { group: 'course', value: 'subacute', patterns: [/亚急性/u] },
  { group: 'course', value: 'acute', patterns: [/急性/u] },
  { group: 'course', value: 'chronic', patterns: [/慢性/u] },
  { group: 'course', value: 'old', patterns: [/陈旧性/u] },
  {
    group: 'laterality',
    value: 'bilateral',
    patterns: [/双侧/u, /双眼/u, /双耳/u, /两侧/u, /双(?=肺|肾|上肢|下肢|膝|肩|髋|踝)/u],
    stripPatterns: [/双侧/gu, /双眼/gu, /双耳/gu, /两侧/gu, /双(?=肺|肾|上肢|下肢|膝|肩|髋|踝)/gu],
  },
  {
    group: 'laterality',
    value: 'unilateral',
    patterns: [/单侧/u, /单眼/u, /单耳/u, /单(?=肺|肾|上肢|下肢|膝|肩|髋|踝)/u],
    stripPatterns: [/单侧/gu, /单眼/gu, /单耳/gu, /单(?=肺|肾|上肢|下肢|膝|肩|髋|踝)/gu],
  },
  { group: 'laterality', value: 'left', patterns: [/左侧/u, /左眼/u, /左耳/u, /左/u] },
  { group: 'laterality', value: 'right', patterns: [/右侧/u, /右眼/u, /右耳/u, /右/u] },
  { group: 'type', value: 'type2', patterns: [/(?:2|Ⅱ|II)型/iu] },
  { group: 'type', value: 'type1', patterns: [/(?:1|Ⅰ|I)型/iu] },
  { group: 'etiology', value: 'primary', patterns: [/原发性/u] },
  { group: 'etiology', value: 'secondary', patterns: [/继发性/u] },
  { group: 'severity', value: 'mild', patterns: [/轻度/u, /轻型/u] },
  { group: 'severity', value: 'moderate', patterns: [/中度/u, /中型/u] },
  { group: 'severity', value: 'severe', patterns: [/重度/u, /重型/u, /危重/u] },
  { group: 'nature', value: 'benign', patterns: [/良性/u] },
  { group: 'nature', value: 'malignant', patterns: [/恶性/u] },
  { group: 'nature', value: 'open', patterns: [/开放性/u] },
  { group: 'nature', value: 'closed', patterns: [/闭合性/u] },
  { group: 'resp_tract', value: 'upper', patterns: [/上呼吸道/u], conflictOnly: true },
  { group: 'resp_tract', value: 'lower', patterns: [/下呼吸道/u], conflictOnly: true },
  { group: 'gi_tract', value: 'upper', patterns: [/上消化道/u], conflictOnly: true },
  { group: 'gi_tract', value: 'lower', patterns: [/下消化道/u], conflictOnly: true },
  { group: 'spine_segment', value: 'cervical', patterns: [/颈椎/u], conflictOnly: true },
  { group: 'spine_segment', value: 'thoracic', patterns: [/胸椎/u], conflictOnly: true },
  { group: 'spine_segment', value: 'lumbar', patterns: [/腰椎/u], conflictOnly: true },
  { group: 'spine_segment', value: 'sacral', patterns: [/骶椎/u], conflictOnly: true },
  {
    group: 'limb_joint',
    value: 'upper_limb',
    patterns: [/(?:上肢|肩关节|肩周|肘关节|腕关节)/u],
    conflictOnly: true,
  },
  {
    group: 'limb_joint',
    value: 'lower_limb',
    patterns: [/(?:下肢|髋关节|膝关节|踝关节)/u],
    conflictOnly: true,
  },
];

function normalizeName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s\-_/（）()，,。.;；:：·]+/gu, '');
}

function parseSemantics(name: string): DiagnosisSemantics {
  const normalizedName = normalizeName(name);
  const modifiers: Partial<Record<ModifierGroup, string>> = {};
  let coreName = normalizedName;

  for (const definition of MODIFIER_DEFINITIONS) {
    if (
      !modifiers[definition.group]
      && definition.patterns.some((pattern) => pattern.test(normalizedName))
    ) {
      modifiers[definition.group] = definition.value;
      if (!definition.conflictOnly) {
        const patternsToStrip = definition.stripPatterns || definition.patterns;
        for (const pattern of patternsToStrip) {
          coreName = coreName.replace(pattern, '');
        }
      }
    }
  }

  return {
    normalizedName,
    coreName,
    modifiers,
    characters: new Set(normalizedName.split('')),
  };
}

// Weak keys allow replaced catalogs to be collected; in-place name edits also invalidate.
const preparedNames = new WeakMap<DiagnosisCatalogCandidate, {
  name: string;
  normalizedName: string;
  semantics?: DiagnosisSemantics;
}>();
const nameCollator = new Intl.Collator('zh-CN');

function prepareName(item: DiagnosisCatalogCandidate) {
  let prepared = preparedNames.get(item);
  if (!prepared || prepared.name !== item.name) {
    prepared = { name: item.name, normalizedName: normalizeName(item.name) };
    preparedNames.set(item, prepared);
  }
  return prepared;
}

function compareModifiers(
  source: DiagnosisSemantics,
  target: DiagnosisSemantics,
): Pick<RankedCandidate<DiagnosisCatalogCandidate>, 'conflicts' | 'targetAddsModifiers' | 'sourceDropsModifiers'> {
  const conflicts: ModifierGroup[] = [];
  const targetAddsModifiers: ModifierGroup[] = [];
  const sourceDropsModifiers: ModifierGroup[] = [];
  const groups: ModifierGroup[] = [
    'course',
    'laterality',
    'type',
    'etiology',
    'severity',
    'nature',
    'resp_tract',
    'gi_tract',
    'spine_segment',
    'limb_joint',
  ];

  for (const group of groups) {
    const sourceValue = source.modifiers[group];
    const targetValue = target.modifiers[group];
    if (group === 'laterality' && sourceValue && targetValue && sourceValue !== targetValue) {
      const sourceIsOneSide = sourceValue === 'left' || sourceValue === 'right';
      const targetIsOneSide = targetValue === 'left' || targetValue === 'right';
      if (sourceValue === 'unilateral' && targetIsOneSide) {
        targetAddsModifiers.push(group);
        continue;
      }
      if (sourceIsOneSide && targetValue === 'unilateral') {
        sourceDropsModifiers.push(group);
        continue;
      }
    }
    if (sourceValue && targetValue && sourceValue !== targetValue) {
      conflicts.push(group);
    } else if (CONFLICT_ONLY_GROUPS.has(group)) {
      continue;
    } else if (!sourceValue && targetValue) {
      targetAddsModifiers.push(group);
    } else if (sourceValue && !targetValue) {
      sourceDropsModifiers.push(group);
    }
  }

  return { conflicts, targetAddsModifiers, sourceDropsModifiers };
}

function similarity(
  left: string,
  right: string,
  leftCharacters?: ReadonlySet<string>,
  rightCharacters?: ReadonlySet<string>,
): number {
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.includes(right) || right.includes(left)) {
    return Math.min(left.length, right.length) / Math.max(left.length, right.length);
  }

  const leftSet = leftCharacters || new Set(left.split(''));
  const rightSet = rightCharacters || new Set(right.split(''));
  let intersection = 0;
  for (const char of leftSet) {
    if (rightSet.has(char)) intersection += 1;
  }
  const union = leftSet.size + rightSet.size - intersection;
  return union ? intersection / union : 0;
}

function extractIcdCategory(value: string | undefined): string {
  return value?.trim().toUpperCase().match(/[A-Z][0-9]{2}/u)?.[0] || '';
}

function normalizeIcdCode(value: string | undefined): string {
  return value?.trim().toUpperCase() || '';
}

function getIcdScore(sourceCode: string | undefined, targetCode: string): number {
  const sourceCategory = extractIcdCategory(sourceCode);
  const targetCategory = extractIcdCategory(targetCode);
  if (!sourceCategory || !targetCategory) return 0;
  if (sourceCategory === targetCategory) return 0.08;
  return sourceCategory[0] === targetCategory[0] ? 0.03 : 0;
}

function buildRankedCandidate<T extends DiagnosisCatalogCandidate>(
  item: T,
  source: DiagnosisSemantics,
  icdCode: string | undefined,
): RankedCandidate<T> {
  const prepared = prepareName(item);
  const semantics = prepared.semantics ||= parseSemantics(item.name);
  const modifierComparison = compareModifiers(source, semantics);
  const keywordScore = Math.max(
    0,
    ...(item.keywords || []).map((keyword) => similarity(source.normalizedName, normalizeName(keyword), source.characters)),
  );
  return {
    item,
    semantics,
    nameScore: Math.max(
      similarity(source.normalizedName, semantics.normalizedName, source.characters, semantics.characters),
      keywordScore,
    ),
    icdScore: getIcdScore(icdCode, item.code),
    ...modifierComparison,
  };
}

function rankCandidates<T extends DiagnosisCatalogCandidate>(
  left: RankedCandidate<T>,
  right: RankedCandidate<T>,
): number {
  return (right.nameScore + right.icdScore) - (left.nameScore + left.icdScore)
    || nameCollator.compare(left.item.name, right.item.name);
}

// Stable insertion preserves the old sort's catalog-order tie break, with O(5) storage.
function retainBest<T extends DiagnosisCatalogCandidate>(
  best: RankedCandidate<T>[],
  candidate: RankedCandidate<T>,
): void {
  const index = best.findIndex((entry) => rankCandidates(candidate, entry) < 0);
  if (index >= 0) best.splice(index, 0, candidate);
  else if (best.length < 5) best.push(candidate);
  if (best.length > 5) best.pop();
}

export function assessDiagnosisCatalogMatch<T extends DiagnosisCatalogCandidate>(
  input: AssessDiagnosisCatalogMatchInput<T>,
): DiagnosisCatalogAssessment<T> {
  const queryName = input.queryName.trim();
  const queryIsCode = /^[a-z][0-9]{2}(?:\.[a-z0-9]+)?$/iu.test(queryName.trim());
  const normalizedIcdCode = normalizeIcdCode(queryIsCode ? queryName : input.icdCode);
  // Observation policy: a unique full ICD code is authoritative for the catalog
  // identity and name. Duplicate codes require selection, never first-row wins.
  if (normalizedIcdCode) {
    const codeMatches = input.catalog.filter((item) => normalizeIcdCode(item.code) === normalizedIcdCode);
    if (codeMatches.length === 1) {
      return {
        status: 'exact',
        matchedItem: codeMatches[0],
        suggestedMatchItem: null,
        alternatives: [],
        reason: 'ICD-10 编码精确命中标准库（唯一条目，采用目录名称）',
      };
    }
    if (codeMatches.length > 1) {
      return {
        status: 'ambiguous',
        matchedItem: null,
        suggestedMatchItem: null,
        alternatives: codeMatches.slice(0, 5),
        reason: '同一完整 ICD-10 编码对应多个标准诊断项，需医生选择',
      };
    }
    if (queryIsCode) {
      return {
        status: 'unmatched',
        matchedItem: null,
        suggestedMatchItem: null,
        alternatives: [],
        reason: '诊断编码未命中标准库',
      };
    }
  }

  if (!queryName) {
    return {
      status: 'unmatched',
      matchedItem: null,
      suggestedMatchItem: null,
      alternatives: [],
      reason: '诊断名称为空',
    };
  }

  // A missing full-code hit falls back to the existing name/semantic rules.
  const normalizedQuery = normalizeName(queryName);
  const source = parseSemantics(queryName);
  let exactName: T | undefined;
  for (const item of input.catalog) {
    if (prepareName(item).normalizedName !== normalizedQuery) continue;
    if (!exactName || nameCollator.compare(item.name, exactName.name) < 0) {
      exactName = item;
    }
  }
  if (exactName) {
    return {
      status: 'exact',
      matchedItem: exactName,
      suggestedMatchItem: null,
      alternatives: [],
      reason: '诊断名称精确命中标准库',
    };
  }

  const compatible: RankedCandidate<T>[] = [];
  const alternatives: RankedCandidate<T>[] = [];
  const related: RankedCandidate<T>[] = [];
  const nonConflictingRelated: RankedCandidate<T>[] = [];
  for (const item of input.catalog) {
    const candidate = buildRankedCandidate(item, source, input.icdCode);
    const sameCore = candidate.semantics.coreName === source.coreName;
    if (sameCore && candidate.conflicts.length === 0
      && candidate.targetAddsModifiers.length === 0 && candidate.sourceDropsModifiers.length > 0) {
      retainBest(compatible, candidate);
    } else if (candidate.conflicts.length === 0 && candidate.nameScore >= 0.5) {
      retainBest(alternatives, candidate);
    }
    if (candidate.nameScore >= 0.45 || sameCore) {
      retainBest(related, candidate);
      if (candidate.conflicts.length === 0) retainBest(nonConflictingRelated, candidate);
    }
  }
  if (compatible.length === 1) {
    return {
      status: 'compatible',
      matchedItem: null,
      suggestedMatchItem: compatible[0].item,
      alternatives: alternatives.map((candidate) => candidate.item),
      reason: '标准项省略了 AI 诊断中的临床修饰词，需医生确认',
    };
  }
  if (compatible.length > 1) {
    return {
      status: 'ambiguous',
      matchedItem: null,
      suggestedMatchItem: null,
      alternatives: compatible.slice(0, 5).map((candidate) => candidate.item),
      reason: '存在多个语义兼容的标准诊断项，需医生选择',
    };
  }

  if (nonConflictingRelated.length > 0) {
    return {
      status: 'ambiguous',
      matchedItem: null,
      suggestedMatchItem: null,
      alternatives: nonConflictingRelated.slice(0, 5).map((candidate) => candidate.item),
      reason: '相近标准项会改变临床修饰或核心疾病范围，不能自动匹配',
    };
  }
  if (related.some((candidate) => candidate.conflicts.length > 0)) {
    return {
      status: 'conflict',
      matchedItem: null,
      suggestedMatchItem: null,
      alternatives: related.slice(0, 5).map((candidate) => candidate.item),
      reason: '相近标准项与 AI 诊断存在临床修饰词冲突',
    };
  }

  return {
    status: 'unmatched',
    matchedItem: null,
    suggestedMatchItem: null,
    alternatives: [],
    reason: '未找到语义兼容的标准诊断项',
  };
}
