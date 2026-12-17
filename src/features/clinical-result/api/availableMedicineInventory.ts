import type {
  AvailableMedicineInventoryItem,
  HisAdapter,
  PharmacyOption,
} from '@/services/his';
import { getHisAdapter } from '@/services/his';
import { medicalDataService } from '@/services/medicalData';
import {
  readPersistentString,
  writePersistentString,
} from '@/services/persistentStore';

const CACHE_VERSION = 2;
const CACHE_PREFIX = 'AVAILABLE_MEDICINE_INVENTORY_V2';
const FRESH_TTL_MS = 10 * 60 * 1000;
const STALE_FALLBACK_TTL_MS = 30 * 60 * 1000;

interface InventoryCacheEntry {
  version: number;
  cachedAt: number;
  items: AvailableMedicineInventoryItem[];
}

export interface AvailableMedicineInventoryCatalogItem {
  productId: string;
  productName: string;
  spec?: string;
  unit?: string;
  manufacturer?: string;
  availableQuantity: number;
  storeIds: string[];
  storeNames: string[];
}

export interface FoldedMedicineCatalogEntry {
  catalogRef: string;
  productName: string;
  formulationSpec?: string;
  rawSpec?: string;
  items: AvailableMedicineInventoryCatalogItem[];
}

export interface AvailableMedicineInventoryContext {
  items: AvailableMedicineInventoryCatalogItem[];
  entries?: FoldedMedicineCatalogEntry[];
  byRef?: Record<string, FoldedMedicineCatalogEntry>;
  promptContext: string;
  pharmacyCount: number;
  staleStoreCount: number;
}

export interface MedicineRecommendationLike {
  type?: string;
  catalogRef?: string;
  ref?: string;
  name?: string;
  aliases?: string[];
  spec?: string;
}

/** 第一阶段临床结论产生的药物检索意图，不等同于最终处方。 */
export interface MedicineInventoryCandidateIntent {
  preferredGenericNames: string[];
  aliases?: string[];
}

export interface LoadAvailableMedicineInventoryOptions {
  adapter?: HisAdapter | null;
  pharmacies?: PharmacyOption[];
  forceRefresh?: boolean;
  now?: number;
}

export interface ResolveAvailableMedicineInventoryUnitPriceOptions {
  adapter: HisAdapter;
  storeId: string;
  productId: string;
  now?: number;
}

const memoryCache = new Map<string, InventoryCacheEntry>();
const inFlightRequests = new Map<string, Promise<{ items: AvailableMedicineInventoryItem[]; stale: boolean }>>();
let persistentWriteQueue: Promise<void> = Promise.resolve();

function buildCacheKey(adapter: HisAdapter, storeId: string): string {
  const scope = adapter.getContextScope();
  return [
    CACHE_PREFIX,
    adapter.vendor || 'unknown-vendor',
    encodeURIComponent(scope.orgCode || 'unknown-org'),
    encodeURIComponent(scope.tenantId || 'unknown-tenant'),
    encodeURIComponent(storeId),
  ].join(':');
}

function parseCacheEntry(raw: string | null): InventoryCacheEntry | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<InventoryCacheEntry>;
    if (
      parsed.version !== CACHE_VERSION
      || typeof parsed.cachedAt !== 'number'
      || !Array.isArray(parsed.items)
    ) {
      return null;
    }
    return {
      version: CACHE_VERSION,
      cachedAt: parsed.cachedAt,
      items: parsed.items as AvailableMedicineInventoryItem[],
    };
  } catch {
    return null;
  }
}

async function readCache(key: string): Promise<InventoryCacheEntry | null> {
  const memory = memoryCache.get(key);
  if (memory) return memory;

  try {
    const persisted = parseCacheEntry(await readPersistentString(key));
    if (persisted) memoryCache.set(key, persisted);
    return persisted;
  } catch (error) {
    console.warn('[AvailableMedicineInventory] Failed to read persistent cache', { key, error });
    return null;
  }
}

async function writeCache(key: string, entry: InventoryCacheEntry): Promise<void> {
  memoryCache.set(key, entry);
  persistentWriteQueue = persistentWriteQueue
    .catch(() => undefined)
    .then(async () => {
      try {
        await writePersistentString(key, JSON.stringify(entry));
      } catch (error) {
        console.warn('[AvailableMedicineInventory] Failed to persist cache', { key, error });
      }
    });
  await persistentWriteQueue;
}

async function loadStoreInventory(
  adapter: HisAdapter,
  storeId: string,
  forceRefresh: boolean,
  now: number,
): Promise<{ items: AvailableMedicineInventoryItem[]; stale: boolean }> {
  const cacheKey = buildCacheKey(adapter, storeId);
  const cached = await readCache(cacheKey);
  if (!forceRefresh && cached && now - cached.cachedAt < FRESH_TTL_MS) {
    return { items: cached.items, stale: false };
  }

  const existingRequest = inFlightRequests.get(cacheKey);
  if (existingRequest) return existingRequest;

  const request = (async () => {
    try {
      const items = await adapter.fetchAvailableMedicineInventory(storeId);
      await writeCache(cacheKey, {
        version: CACHE_VERSION,
        cachedAt: now,
        items,
      });
      return { items, stale: false };
    } catch (error) {
      if (
        cached
        && cached.items.length > 0
        && now - cached.cachedAt < STALE_FALLBACK_TTL_MS
      ) {
        console.warn('[AvailableMedicineInventory] Refresh failed; using stale non-empty cache', {
          storeId,
          cachedAt: cached.cachedAt,
          error,
        });
        return { items: cached.items, stale: true };
      }
      throw error;
    } finally {
      inFlightRequests.delete(cacheKey);
    }
  })();

  inFlightRequests.set(cacheKey, request);
  return request;
}

/**
 * 按当前药房和药品读取有效库存目录合并项中的销售单价。
 * 该值只来自 availableMedicineInventory，不回退到 medicineDetail。
 */
export async function resolveAvailableMedicineInventoryUnitPrice(
  options: ResolveAvailableMedicineInventoryUnitPriceOptions,
): Promise<number | null> {
  const storeId = options.storeId.trim();
  const productId = options.productId.trim();
  if (!storeId || !productId) return null;

  const result = await loadStoreInventory(
    options.adapter,
    storeId,
    false,
    options.now ?? Date.now(),
  );
  const item = result.items.find((candidate) => (
    candidate.storeId.trim() === storeId
    && candidate.productId.trim() === productId
    && candidate.availableQuantity > 0
  ));
  return typeof item?.unitPrice === 'number'
    && Number.isFinite(item.unitPrice)
    && item.unitPrice >= 0
    ? item.unitPrice
    : null;
}

export function mergeAvailableMedicineInventoryCatalog(
  items: AvailableMedicineInventoryItem[],
): AvailableMedicineInventoryCatalogItem[] {
  const merged = new Map<string, AvailableMedicineInventoryCatalogItem>();

  for (const item of items) {
    const productId = item.productId.trim();
    const productName = item.productName.trim();
    if (!productId || !productName || item.availableQuantity <= 0) continue;

    const existing = merged.get(productId);
    if (existing) {
      existing.availableQuantity += item.availableQuantity;
      if (!existing.storeIds.includes(item.storeId)) existing.storeIds.push(item.storeId);
      if (item.storeName && !existing.storeNames.includes(item.storeName)) {
        existing.storeNames.push(item.storeName);
      }
      continue;
    }

    merged.set(productId, {
      productId,
      productName,
      spec: item.spec?.trim() || undefined,
      unit: item.unit?.trim() || undefined,
      manufacturer: item.manufacturer?.trim() || undefined,
      availableQuantity: item.availableQuantity,
      storeIds: [item.storeId],
      storeNames: item.storeName ? [item.storeName] : [],
    });
  }

  return Array.from(merged.values())
    .sort((left, right) => (
      left.productName.localeCompare(right.productName, 'zh-CN')
      || (left.spec || '').localeCompare(right.spec || '', 'zh-CN')
      || left.productId.localeCompare(right.productId)
    ));
}

function cleanMedicineNameForPrompt(value: string): string {
  return value.replace(/^[\s☆★*·•⊙]+/u, '').trim();
}

function normalizeMedicinePromptIdentityPart(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/\s+/gu, '')
    .toLocaleLowerCase();
}

export function extractFormulationSpecForPrompt(spec?: string): string | undefined {
  const trimmed = (spec || '').trim();
  if (!trimmed) return undefined;
  const withoutPackagingMultiplier = trimmed
    .replace(/\s*[*×✕]\s*\d.*$/u, '')
    .trim();
  const withoutOuterContainer = withoutPackagingMultiplier
    .replace(/\/(?:盒|瓶|袋|板|支|罐|桶|听)\s*$/u, '')
    .trim();
  return withoutOuterContainer || undefined;
}

export function buildMedicineInventoryCatalogEntries(
  items: AvailableMedicineInventoryCatalogItem[],
): {
  entries: FoldedMedicineCatalogEntry[];
  byRef: Record<string, FoldedMedicineCatalogEntry>;
} {
  const groups = new Map<string, {
    productName: string;
    formulationSpec?: string;
    items: AvailableMedicineInventoryCatalogItem[];
  }>();

  for (const item of items) {
    const productName = cleanMedicineNameForPrompt(item.productName);
    if (!productName) continue;
    const formulationSpec = extractFormulationSpecForPrompt(item.spec);
    const identity = [
      normalizeMedicinePromptIdentityPart(productName),
      normalizeMedicinePromptIdentityPart(formulationSpec || ''),
    ].join('|');
    const existing = groups.get(identity);
    if (existing) {
      existing.items.push(item);
      continue;
    }
    groups.set(identity, {
      productName,
      formulationSpec,
      items: [item],
    });
  }

  const sortedGroups = Array.from(groups.values())
    .map((group) => ({
      ...group,
      items: [...group.items].sort((left, right) => (
        right.availableQuantity - left.availableQuantity
        || left.productId.localeCompare(right.productId)
      )),
    }))
    .sort((left, right) => (
      left.productName.localeCompare(right.productName, 'zh-CN')
      || (left.formulationSpec || '').localeCompare(right.formulationSpec || '', 'zh-CN')
      || (left.items[0]?.productId || '').localeCompare(right.items[0]?.productId || '')
    ));

  const entries: FoldedMedicineCatalogEntry[] = [];
  const byRef: Record<string, FoldedMedicineCatalogEntry> = {};
  sortedGroups.forEach((group, index) => {
    const catalogRef = `M${String(index + 1).padStart(3, '0')}`;
    const entry: FoldedMedicineCatalogEntry = {
      catalogRef,
      productName: group.productName,
      formulationSpec: group.formulationSpec,
      rawSpec: group.items[0]?.spec,
      items: group.items,
    };
    entries.push(entry);
    byRef[catalogRef] = entry;
  });

  return { entries, byRef };
}

function buildAvailableMedicineInventoryPromptLines(
  items: AvailableMedicineInventoryCatalogItem[],
): string[] {
  const { entries } = buildMedicineInventoryCatalogEntries(items);
  return entries.map((entry) => (
    `- ${entry.catalogRef}|${entry.productName}${entry.formulationSpec ? `|${entry.formulationSpec}` : ''}`
  ));
}

function normalizeMedicineLookupText(value: string): string {
  return cleanMedicineNameForPrompt(value)
    .replace(/[（(][^）)]*[）)]/gu, '')
    .replace(/\d+(?:\.\d+)?\s*(?:μg|ug|mg|g|ml|片|粒|支|盒|瓶|袋)/giu, '')
    .replace(/[\s,，、;；:：\-_/]/gu, '')
    .toLowerCase();
}

function normalizeMedicineGenericName(value: string): string {
  return cleanMedicineNameForPrompt(value)
    .replace(/[（(][^）)]*[）)]/gu, '')
    .replace(/\d+(?:\.\d+)?\s*(?:μg|ug|mg|g|ml)/giu, '')
    .replace(/(分散片|缓释片|肠溶片|咀嚼片|滴丸|颗粒|胶囊|片剂|片|丸|口服液|注射液|滴剂|喷雾剂|软膏|乳膏|栓|贴剂)$/u, '')
    .replace(/[\s,，、;；:：\-_/]/gu, '')
    .toLowerCase();
}

function intentNames(intent: MedicineInventoryCandidateIntent): string[] {
  return Array.from(new Set([
    ...(intent.preferredGenericNames || []),
    ...(intent.aliases || []),
  ].map(normalizeMedicineGenericName).filter(Boolean)));
}

function matchesInventoryIntent(
  item: AvailableMedicineInventoryCatalogItem,
  intent: MedicineInventoryCandidateIntent,
): boolean {
  const itemGenericName = normalizeMedicineGenericName(item.productName);
  return Boolean(itemGenericName) && intentNames(intent).includes(itemGenericName);
}

/** 只按规范通用名/别名精确匹配有效库存，未配置审核知识映射时不猜测临床等效药。 */
export function selectAvailableMedicineInventoryCandidates(
  items: AvailableMedicineInventoryCatalogItem[],
  intents: MedicineInventoryCandidateIntent[],
  limit = 16,
): AvailableMedicineInventoryCatalogItem[] {
  const matched = new Map<string, AvailableMedicineInventoryCatalogItem>();
  for (const intent of intents) {
    for (const item of items) {
      if (matchesInventoryIntent(item, intent)) {
        matched.set(item.productId, item);
      }
    }
  }
  return Array.from(matched.values())
    .sort((left, right) => left.productName.localeCompare(right.productName, 'zh-CN'))
    .slice(0, limit);
}

export function findUnmatchedMedicineInventoryIntentNames(
  items: AvailableMedicineInventoryCatalogItem[],
  intents: MedicineInventoryCandidateIntent[],
): string[] {
  return Array.from(new Set(intents.flatMap((intent) => (
    items.some((item) => matchesInventoryIntent(item, intent))
      ? []
      : intent.preferredGenericNames.map(cleanMedicineNameForPrompt).filter(Boolean)
  ))));
}

function extractMedicineStrengthMg(value: string | undefined): number | null {
  const matched = (value || '').match(/(\d+(?:\.\d+)?)\s*(g|mg|ug|μg|毫克|克|微克)/iu);
  if (!matched) return null;
  const amount = Number(matched[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = matched[2].toLowerCase();
  if (unit === 'g' || unit === '克') return amount * 1000;
  if (unit === 'mg' || unit === '毫克') return amount;
  return amount / 1000;
}

function findInventoryMedicine(
  recommendation: MedicineRecommendationLike,
  inventory: AvailableMedicineInventoryCatalogItem[],
): AvailableMedicineInventoryCatalogItem | null {
  const candidates = [recommendation.name || '', ...(recommendation.aliases || [])]
    .map(normalizeMedicineLookupText)
    .filter(Boolean);
  if (candidates.length === 0) return null;

  const nameMatches = inventory.filter((item) => {
    const inventoryName = normalizeMedicineLookupText(item.productName);
    return candidates.some((candidate) => (
      candidate === inventoryName
      || (
        candidate.length >= 4
        && inventoryName.length >= 4
        && (candidate.includes(inventoryName) || inventoryName.includes(candidate))
      )
    ));
  });
  if (nameMatches.length === 0) return null;

  const recommendationStrength = extractMedicineStrengthMg(recommendation.spec);
  if (recommendationStrength !== null) {
    const strengthMatches = nameMatches.filter((item) => {
      const inventoryStrength = extractMedicineStrengthMg(item.spec);
      return inventoryStrength !== null
        && Math.abs(inventoryStrength - recommendationStrength) < 0.01;
    });
    return strengthMatches
      .sort((left, right) => right.availableQuantity - left.availableQuantity)[0]
      || null;
  }

  return nameMatches.length === 1 ? nameMatches[0] : null;
}

function normalizeCatalogEntriesMap(
  entriesOrByRef?: FoldedMedicineCatalogEntry[] | Record<string, FoldedMedicineCatalogEntry>,
): Record<string, FoldedMedicineCatalogEntry> | null {
  if (!entriesOrByRef) return null;
  const map: Record<string, FoldedMedicineCatalogEntry> = {};
  if (Array.isArray(entriesOrByRef)) {
    for (const entry of entriesOrByRef) {
      map[entry.catalogRef.toUpperCase()] = entry;
    }
    return map;
  }
  for (const [key, entry] of Object.entries(entriesOrByRef)) {
    map[key.toUpperCase()] = entry;
  }
  return map;
}

export function alignMedicineRecommendationsToInventory<T>(
  recommendations: T[],
  inventory: AvailableMedicineInventoryCatalogItem[],
  entriesOrByRef?: FoldedMedicineCatalogEntry[] | Record<string, FoldedMedicineCatalogEntry>,
): T[] {
  let cachedByRef = normalizeCatalogEntriesMap(entriesOrByRef);
  const resolveByRef = (ref: string): FoldedMedicineCatalogEntry | undefined => {
    if (!cachedByRef) {
      cachedByRef = buildMedicineInventoryCatalogEntries(inventory).byRef;
    }
    return cachedByRef[ref.trim().toUpperCase()];
  };

  return recommendations.map((recommendation) => {
    if (!recommendation || typeof recommendation !== 'object') return recommendation;
    const record = recommendation as T & Record<string, unknown>;
    const type = typeof record.type === 'string' ? record.type : undefined;
    const rawCatalogRef = typeof record.catalogRef === 'string'
      ? record.catalogRef
      : typeof record.ref === 'string'
        ? record.ref
        : '';
    const catalogRef = rawCatalogRef.trim();
    const name = typeof record.name === 'string' ? record.name : '';
    const aliases = Array.isArray(record.aliases)
      ? record.aliases.filter((item): item is string => typeof item === 'string')
      : undefined;
    const spec = typeof record.spec === 'string' ? record.spec : undefined;
    if (type && type !== 'medicine') return recommendation;

    if (catalogRef) {
      const matchedEntry = resolveByRef(catalogRef);
      if (matchedEntry && matchedEntry.items.length > 0) {
        const matchedItem = findInventoryMedicine(
          { type, name: name || matchedEntry.productName, aliases, spec: spec || matchedEntry.rawSpec },
          matchedEntry.items,
        ) || matchedEntry.items[0];
        return {
          ...record,
          catalogRef: matchedEntry.catalogRef,
          name: matchedItem.productName,
          spec: matchedItem.spec || spec,
        } as T;
      }
    }

    if (!name.trim()) return recommendation;
    const matched = findInventoryMedicine({ type, name, aliases, spec }, inventory);
    if (!matched) {
      return {
        ...record,
        name: cleanMedicineNameForPrompt(name),
      } as T;
    }
    return {
      ...record,
      name: matched.productName,
      spec: matched.spec || spec,
    } as T;
  });
}

export function formatAvailableMedicineInventoryPrompt(
  items: AvailableMedicineInventoryCatalogItem[],
): string {
  const lines = buildAvailableMedicineInventoryPromptLines(items);

  return [
    '【当前可用发药药房有效库存目录】',
    ...(lines.length > 0 ? lines : ['- 当前未取得可用库存药品']),
    '药品推荐顺序必须是：①优先选择目录内同品同规格；②同品不可用时选择目录内临床等效药；③只有目录内既无同品也无合适等效药时，才返回规范通用名作为无库存参考。',
    '库存命中项请返回对应 catalogRef（如 M001）并保持目录中的药品名称和制剂规格一致；无库存参考不得写商品名，不填写 catalogRef，不得声称院内有库存。',
  ].join('\n');
}

export function formatAvailableMedicineInventoryCandidatesPrompt(
  items: AvailableMedicineInventoryCatalogItem[],
): string {
  const lines = buildAvailableMedicineInventoryPromptLines(items);
  return [
    '【与当前报告处置结论精确匹配的院内有效库存候选】',
    ...(lines.length > 0 ? lines : ['- 未命中院内有效库存候选']),
    '仅可从以上候选中选择院内库存药品，并返回对应 catalogRef（如 M001）；候选以外的药品不得声称院内有库存。',
  ].join('\n');
}

export async function loadAvailableMedicineInventoryContext(
  options: LoadAvailableMedicineInventoryOptions = {},
): Promise<AvailableMedicineInventoryContext> {
  const adapter = options.adapter === undefined ? getHisAdapter() : options.adapter;
  if (!adapter) {
    return {
      items: [],
      promptContext: formatAvailableMedicineInventoryPrompt([]),
      pharmacyCount: 0,
      staleStoreCount: 0,
    };
  }

  const pharmacies = options.pharmacies ?? await adapter.fetchAvailablePharmacies();
  const storeIds = Array.from(new Set(
    pharmacies
      .map((pharmacy) => pharmacy.idSto?.trim() || '')
      .filter(Boolean),
  ));
  if (storeIds.length === 0) {
    return {
      items: [],
      entries: [],
      byRef: {},
      promptContext: formatAvailableMedicineInventoryPrompt([]),
      pharmacyCount: 0,
      staleStoreCount: 0,
    };
  }

  const now = options.now ?? Date.now();
  const results = await Promise.allSettled(storeIds.map((storeId) => (
    loadStoreInventory(adapter, storeId, Boolean(options.forceRefresh), now)
  )));
  const loadedItems: AvailableMedicineInventoryItem[] = [];
  let staleStoreCount = 0;

  results.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      loadedItems.push(...result.value.items);
      if (result.value.stale) staleStoreCount += 1;
      return;
    }
    console.warn('[AvailableMedicineInventory] Failed to load store inventory', {
      storeId: storeIds[index],
      error: result.reason,
    });
  });

  const items = mergeAvailableMedicineInventoryCatalog(loadedItems);
  const { entries, byRef } = buildMedicineInventoryCatalogEntries(items);

  // 自动将当前拥有的真实库存有货产品同步给药品标准目录匹配服务
  medicalDataService.setActiveInStockProductIds(items.map((item) => item.productId));

  return {
    items,
    entries,
    byRef,
    promptContext: formatAvailableMedicineInventoryPrompt(items),
    pharmacyCount: storeIds.length,
    staleStoreCount,
  };
}
