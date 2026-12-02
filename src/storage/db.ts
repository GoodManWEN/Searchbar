import {
  deleteDB,
  openDB,
  type DBSchema,
  type IDBPDatabase,
  type IDBPObjectStore,
} from 'idb';
import {
  buildUid,
  cleanTitleDisplay,
  matchNormalizedTitle,
  needsFetch,
  normalizeForTitleMatch,
  normalizeTitle,
  recomputeRecordStatus,
} from '../shared/normalize';
import {
  SYNC_CHANNEL_NAME,
  type CheckedRowSummary,
  type ConfirmableSlot,
  type DataSourceTag,
  type DownloadTaskRecord,
  type DownloadTaskStatus,
  type ExportArtifact,
  type HarvestedDetailPayload,
  type KnownBadgeInfo,
  type KnownStatusQueryItem,
  type PaperRecord,
  type PaperStatus,
  type PartialPaperInput,
  type QueueStats,
  type ReferenceItem,
  type SyncBroadcastEvent,
  type TargetMode,
  type TitleIndexBackupPayload,
  type TitleIndexEntry,
  type TitleIndexImportSummary,
} from '../shared/types';

interface HarvesterDBSchema extends DBSchema {
  papers: {
    key: string;
    value: PaperRecord;
    indexes: {
      by_filename: string;
      by_doi: string;
      by_normKey: string;
      by_status: PaperStatus;
      by_updatedAt: number;
    };
  };
  title_index: {
    key: string;
    value: TitleIndexEntry;
  };
  download_tasks: {
    key: string;
    value: DownloadTaskRecord;
    indexes: {
      by_status: DownloadTaskStatus;
    };
  };
}

const DB_VERSION = 2;
const STORE_NAME = 'papers' as const;
const TITLE_INDEX_STORE = 'title_index' as const;
const DOWNLOAD_TASKS_STORE = 'download_tasks' as const;

const SOURCE_PRIORITY: Record<DataSourceTag, number> = {
  cnki_checkbox: 1,
  external_import: 2,
  cnki_detail: 3,
};

let currentDbName = 'cnki_harvester_db';
let dbPromise: Promise<IDBPDatabase<HarvesterDBSchema>> | null = null;
let lastMonotonicTs = 0;

function nowMs(): number {
  const now = Date.now();
  lastMonotonicTs = now > lastMonotonicTs ? now : lastMonotonicTs + 1;
  return lastMonotonicTs;
}

function getDb(): Promise<IDBPDatabase<HarvesterDBSchema>> {
  if (!dbPromise) {
    const dbName = currentDbName;
    dbPromise = openDB<HarvesterDBSchema>(dbName, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'uid' });
          store.createIndex('by_filename', 'cnkiFilename', { unique: false });
          store.createIndex('by_doi', 'doi', { unique: false });
          store.createIndex('by_normKey', 'normKey', { unique: false });
          store.createIndex('by_status', 'status', { unique: false });
          store.createIndex('by_updatedAt', 'updatedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(TITLE_INDEX_STORE)) {
          db.createObjectStore(TITLE_INDEX_STORE, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(DOWNLOAD_TASKS_STORE)) {
          const dlStore = db.createObjectStore(DOWNLOAD_TASKS_STORE, {
            keyPath: 'id',
          });
          dlStore.createIndex('by_status', 'status', { unique: false });
        }
      },
    });
  }
  return dbPromise;
}

export function setDatabaseNameForTest(name: string): void {
  if (dbPromise) {
    const prev = dbPromise;
    dbPromise = null;
    void prev.then((db) => db.close()).catch(() => {});
  }
  currentDbName = name;
}

export async function resetDatabaseForTest(): Promise<void> {
  if (dbPromise) {
    const db = await dbPromise;
    db.close();
    dbPromise = null;
  }
  await deleteDB(currentDbName);
}

export function emitSyncEvent(type: 'DB_CHANGED' | 'STATE_CHANGED'): void {
  if (typeof BroadcastChannel === 'undefined') {
    return;
  }
  try {
    const ch = new BroadcastChannel(SYNC_CHANNEL_NAME);
    const event: SyncBroadcastEvent = { type, timestamp: Date.now() };
    ch.postMessage(event);
    ch.close();
  } catch {
    // Ignore broadcast failures in restricted contexts
  }
}

function normalizeDoi(raw: string | undefined): string {
  if (!raw) return '';
  return raw
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi\s*:\s*/i, '')
    .trim()
    .toLowerCase();
}

function cleanStringArray(arr: string[] | undefined): string[] {
  if (!arr || arr.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of arr) {
    const trimmed = item.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function getMaxSourcePriority(sources: DataSourceTag[]): number {
  let max = 0;
  for (const src of sources) {
    const p = SOURCE_PRIORITY[src] ?? 0;
    if (p > max) max = p;
  }
  return max;
}

function mergeString(
  existingVal: string,
  incomingVal: string | undefined,
  canOverwrite: boolean,
): string {
  const next = (incomingVal ?? '').trim();
  if (!next) return existingVal;
  if (!existingVal.trim() || canOverwrite) return next;
  return existingVal;
}

function mergeStringArray(
  existingArr: string[],
  incomingArr: string[] | undefined,
  canOverwrite: boolean,
): string[] {
  const next = cleanStringArray(incomingArr);
  if (next.length === 0) return existingArr;
  if (existingArr.length === 0 || canOverwrite) return next;
  return existingArr;
}

function mergeDetailUrl(
  existingUrl: string,
  incomingUrl: string | undefined,
  canOverwrite: boolean,
): string {
  const existing = existingUrl.trim();
  const next = (incomingUrl ?? '').trim();
  if (!next) return existing;
  if (!existing) return next;
  // Never let a static non-/kcms URL clobber a live CNKI /kcms detail URL
  const existingIsKcms = /\/kcms\d*\//i.test(existing);
  const nextIsKcms = /\/kcms\d*\//i.test(next);
  if (existingIsKcms && !nextIsKcms) {
    return existing;
  }
  return canOverwrite || (!existingIsKcms && nextIsKcms) ? next : existing;
}

function mergeReferences(
  existingRefs: ReferenceItem[] | null,
  incomingRefs: ReferenceItem[] | null | undefined,
  incomingSource: DataSourceTag,
  canOverwrite: boolean,
): ReferenceItem[] | null {
  if (incomingRefs === undefined || incomingRefs === null) {
    return existingRefs;
  }
  if (incomingSource === 'cnki_detail') {
    return [...incomingRefs];
  }
  if (incomingSource === 'external_import') {
    // Database exports (CSSCI / RIS / JSON) with non-empty references always upgrade/overwrite
    if (incomingRefs.length > 0) {
      return [...incomingRefs];
    }
    if (existingRefs === null || existingRefs.length === 0) {
      return [];
    }
    return existingRefs;
  }
  if (existingRefs === null) {
    return [...incomingRefs];
  }
  if (existingRefs.length > incomingRefs.length) {
    return existingRefs;
  }
  if (incomingRefs.length > existingRefs.length || canOverwrite) {
    return [...incomingRefs];
  }
  return existingRefs;
}

function mergeDataSources(
  existing: DataSourceTag[],
  incoming: DataSourceTag,
): DataSourceTag[] {
  if (existing.includes(incoming)) {
    return [...existing];
  }
  return [...existing, incoming];
}

function mergeConfirmedEmptyFields(
  existing: ConfirmableSlot[] | undefined,
  incoming: ConfirmableSlot[] | undefined,
  recordState: {
    abstract: string;
    keywords: string[];
    references: ReferenceItem[] | null;
  },
): ConfirmableSlot[] | undefined {
  const set = new Set<ConfirmableSlot>([
    ...(existing ?? []),
    ...(incoming ?? []),
  ]);
  if (recordState.abstract.trim()) set.delete('abstract');
  if (recordState.keywords.length > 0) set.delete('keywords');
  if (recordState.references !== null && recordState.references.length > 0) {
    set.delete('references');
  }
  return set.size > 0 ? Array.from(set) : undefined;
}

function createRecordFromInput(
  input: PartialPaperInput,
  source: DataSourceTag,
  timestamp: number,
): PaperRecord {
  const title = cleanTitleDisplay(input.title ?? '');
  const normKey = normalizeTitle(title);
  const cnkiFilename = (input.cnkiFilename ?? '').trim();
  const uid = buildUid(cnkiFilename, normKey);

  const abstract = (input.abstract ?? '').trim();
  const keywords = cleanStringArray(input.keywords);
  const references =
    input.references === undefined || input.references === null
      ? null
      : [...input.references];

  const rec: PaperRecord = {
    uid,
    normKey,
    cnkiFilename,
    cnkiDbname: (input.cnkiDbname ?? '').trim(),
    cnkiDbcode: (input.cnkiDbcode ?? '').trim(),
    cnkiExportId: (input.cnkiExportId ?? '').trim(),
    detailUrl: (input.detailUrl ?? '').trim(),
    itemType: (input.itemType ?? '').trim(),
    title,
    authors: cleanStringArray(input.authors),
    year: (input.year ?? '').trim(),
    publishDate: (input.publishDate ?? '').trim(),
    source: (input.source ?? '').trim(),
    volume: (input.volume ?? '').trim(),
    issue: (input.issue ?? '').trim(),
    pages: (input.pages ?? '').trim(),
    doi: normalizeDoi(input.doi),
    issn: (input.issn ?? '').trim(),
    fund: (input.fund ?? '').trim(),
    abstract,
    keywords,
    citationCount: (input.citationCount ?? '').trim(),
    downloadCount: (input.downloadCount ?? '').trim(),
    references,
    status: 'pending',
    dataSources: [source],
    retryCount: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  if (input.englishTitle?.trim()) {
    rec.englishTitle = input.englishTitle.trim();
  }
  const inst = cleanStringArray(input.institutions);
  if (inst.length > 0) {
    rec.institutions = inst;
  }
  if (input.clcCode?.trim()) {
    rec.clcCode = input.clcCode.trim();
  }
  if (input.referenceTotalCount !== undefined) {
    rec.referenceTotalCount = input.referenceTotalCount;
  }
  const confirmed = mergeConfirmedEmptyFields(undefined, input.confirmedEmptyFields, {
    abstract,
    keywords,
    references,
  });
  if (confirmed) {
    rec.confirmedEmptyFields = confirmed;
  }
  return rec;
}

function mergeIntoExisting(
  existing: PaperRecord,
  input: PartialPaperInput,
  incomingSource: DataSourceTag,
  timestamp: number,
): PaperRecord {
  const existingMaxPriority = getMaxSourcePriority(existing.dataSources);
  const incomingPriority = SOURCE_PRIORITY[incomingSource];
  // External database imports (CSSCI / CNKI custom / RIS / JSON) can overwrite
  // completed ('done'), failed ('failed'), or scraped ('cnki_detail' / 'cnki_checkbox')
  // records with higher-quality non-empty fields, then re-evaluate status.
  const canOverwrite =
    incomingSource === 'cnki_detail' ||
    incomingPriority > existingMaxPriority ||
    (incomingSource === 'external_import' &&
      (existing.status === 'done' ||
        existing.status === 'failed' ||
        existing.dataSources.includes('cnki_detail')));

  const cleanedTitle = input.title ? cleanTitleDisplay(input.title) : '';
  const mergedTitle = mergeString(existing.title, cleanedTitle, canOverwrite);
  const mergedNormKey = normalizeTitle(mergedTitle) || existing.normKey;
  const mergedFilename = mergeString(
    existing.cnkiFilename,
    input.cnkiFilename,
    canOverwrite,
  );
  const mergedDoi = mergeString(
    existing.doi,
    normalizeDoi(input.doi),
    canOverwrite,
  );
  const mergedRefs = mergeReferences(
    existing.references,
    input.references,
    incomingSource,
    canOverwrite,
  );

  // Upgrade primary key seamlessly from norm:... to cnki:... when cnkiFilename arrives
  const upgradedUid =
    existing.uid.startsWith('norm:') && mergedFilename
      ? buildUid(mergedFilename, mergedNormKey)
      : existing.uid;

  const mergedAbstract = mergeString(existing.abstract, input.abstract, canOverwrite);
  const mergedKeywords = mergeStringArray(existing.keywords, input.keywords, canOverwrite);
  const mergedEnglishTitle = mergeString(
    existing.englishTitle ?? '',
    input.englishTitle,
    canOverwrite,
  );
  const mergedInstitutions = mergeStringArray(
    existing.institutions ?? [],
    input.institutions,
    canOverwrite,
  );
  const mergedClcCode = mergeString(
    existing.clcCode ?? '',
    input.clcCode,
    canOverwrite,
  );

  const merged: PaperRecord = {
    ...existing,
    uid: upgradedUid,
    normKey: mergedNormKey,
    cnkiFilename: mergedFilename,
    cnkiDbname: mergeString(existing.cnkiDbname, input.cnkiDbname, canOverwrite),
    cnkiDbcode: mergeString(existing.cnkiDbcode, input.cnkiDbcode, canOverwrite),
    cnkiExportId: mergeString(
      existing.cnkiExportId,
      input.cnkiExportId,
      canOverwrite,
    ),
    detailUrl: mergeDetailUrl(existing.detailUrl, input.detailUrl, canOverwrite),
    itemType: mergeString(existing.itemType, input.itemType, canOverwrite),
    title: mergedTitle,
    authors: mergeStringArray(existing.authors, input.authors, canOverwrite),
    year: mergeString(existing.year, input.year, canOverwrite),
    publishDate: mergeString(
      existing.publishDate,
      input.publishDate,
      canOverwrite,
    ),
    source: mergeString(existing.source, input.source, canOverwrite),
    volume: mergeString(existing.volume, input.volume, canOverwrite),
    issue: mergeString(existing.issue, input.issue, canOverwrite),
    pages: mergeString(existing.pages, input.pages, canOverwrite),
    doi: mergedDoi,
    issn: mergeString(existing.issn, input.issn, canOverwrite),
    fund: mergeString(existing.fund, input.fund, canOverwrite),
    abstract: mergedAbstract,
    keywords: mergedKeywords,
    citationCount: mergeString(
      existing.citationCount,
      input.citationCount,
      canOverwrite,
    ),
    downloadCount: mergeString(
      existing.downloadCount,
      input.downloadCount,
      canOverwrite,
    ),
    references: mergedRefs,
    dataSources: mergeDataSources(existing.dataSources, incomingSource),
    updatedAt: timestamp,
  };

  if (mergedEnglishTitle) {
    merged.englishTitle = mergedEnglishTitle;
  }
  if (mergedInstitutions.length > 0) {
    merged.institutions = mergedInstitutions;
  }
  if (mergedClcCode) {
    merged.clcCode = mergedClcCode;
  }

  const mergedConfirmed = mergeConfirmedEmptyFields(
    existing.confirmedEmptyFields,
    input.confirmedEmptyFields,
    {
      abstract: mergedAbstract,
      keywords: mergedKeywords,
      references: mergedRefs,
    },
  );
  if (mergedConfirmed) {
    merged.confirmedEmptyFields = mergedConfirmed;
  } else {
    delete merged.confirmedEmptyFields;
  }

  if (input.referenceTotalCount !== undefined) {
    if (
      existing.referenceTotalCount === undefined ||
      incomingSource === 'cnki_detail' ||
      (mergedRefs !== null && mergedRefs !== existing.references)
    ) {
      merged.referenceTotalCount = input.referenceTotalCount;
    }
  } else if (
    incomingSource === 'external_import' &&
    mergedRefs !== null &&
    mergedRefs !== existing.references
  ) {
    merged.referenceTotalCount = mergedRefs.length;
  }

  // If an external import updated a previously failed record, clear error state
  // so recomputeRecordStatus can promote it cleanly to 'done' or 'partial'
  if (incomingSource === 'external_import' && existing.status === 'failed') {
    merged.status = 'pending';
    delete merged.errorMsg;
  }

  return merged;
}

type PaperStore<Mode extends IDBTransactionMode> = IDBPObjectStore<
  HarvesterDBSchema,
  ['papers'],
  'papers',
  Mode
>;

async function findExistingInStore<Mode extends IDBTransactionMode>(
  store: PaperStore<Mode>,
  cnkiFilename: string,
  doi: string,
  normKey: string,
  rawTitle?: string,
): Promise<PaperRecord | undefined> {
  const cleanFn = cnkiFilename.trim();
  if (cleanFn) {
    const byCanonicalUid = await store.get(buildUid(cleanFn, ''));
    if (byCanonicalUid) return byCanonicalUid;
    const byFnIndex = await store.index('by_filename').get(cleanFn);
    if (byFnIndex) return byFnIndex;
  }

  const cleanDoi = normalizeDoi(doi);
  if (cleanDoi) {
    const byDoi = await store.index('by_doi').get(cleanDoi);
    if (byDoi) return byDoi;
  }

  if (normKey) {
    const byNorm = await store.index('by_normKey').get(normKey);
    if (byNorm) return byNorm;
  }

  // Fuzzy title match fallback using Myers(1999) edit distance + edit-script shape discrimination
  const targetMatchKey = normalizeForTitleMatch(rawTitle || normKey);
  if (targetMatchKey) {
    const allRecords = await store.getAll();
    for (const rec of allRecords) {
      const recMatchKey = normalizeForTitleMatch(rec.title);
      if (recMatchKey && matchNormalizedTitle(targetMatchKey, recMatchKey)) {
        return rec;
      }
    }
  }

  return undefined;
}

function computeStatsFromList(records: PaperRecord[]): QueueStats {
  const stats: QueueStats = {
    total: records.length,
    pending: 0,
    partial: 0,
    fetching: 0,
    done: 0,
    failed: 0,
  };
  for (const rec of records) {
    stats[rec.status] += 1;
  }
  return stats;
}

async function upsertPaperInStore(
  store: PaperStore<'readwrite'>,
  input: PartialPaperInput,
  source: DataSourceTag,
  mode: TargetMode,
): Promise<{ record: PaperRecord; isNew: boolean } | null> {
  const cleanFn = (input.cnkiFilename ?? '').trim();
  const cleanDoi = normalizeDoi(input.doi);
  const normKey = normalizeTitle(input.title ?? '');
  if (!cleanFn && !cleanDoi && !normKey) {
    return null;
  }

  const timestamp = nowMs();
  const existing = await findExistingInStore(
    store,
    cleanFn,
    cleanDoi,
    normKey,
    input.title,
  );

  if (!existing) {
    const created = createRecordFromInput(input, source, timestamp);
    const finalized = recomputeRecordStatus(created, mode);
    await store.put(finalized);
    return { record: finalized, isNew: true };
  }

  const merged = mergeIntoExisting(existing, input, source, timestamp);
  const finalized = recomputeRecordStatus(merged, mode);

  if (finalized.uid !== existing.uid) {
    await store.delete(existing.uid);
  }
  await store.put(finalized);
  return { record: finalized, isNew: false };
}

export async function upsertCheckedSummaries(
  items: CheckedRowSummary[],
  mode: TargetMode,
): Promise<QueueStats> {
  const db = await getDb();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  let changed = false;

  for (const item of items) {
    const input: PartialPaperInput = {
      title: item.title,
      detailUrl: item.detailUrl,
      cnkiExportId: item.cnkiExportId,
      cnkiFilename: item.cnkiFilename,
      cnkiDbname: item.cnkiDbname,
      cnkiDbcode: item.cnkiDbcode,
      authors: item.authors,
      source: item.source,
      year: item.year,
      publishDate: item.publishDate,
      citationCount: item.citationCount,
      downloadCount: item.downloadCount,
      itemType: item.itemType,
    };
    const res = await upsertPaperInStore(tx.store, input, 'cnki_checkbox', mode);
    if (res) {
      changed = true;
    }
  }

  const all = await tx.store.getAll();
  await tx.done;

  // Automatically persist title <-> CNKI locator into permanent shared title_index
  const indexInputs = items
    .filter((item) => item.title.trim() && (item.cnkiFilename.trim() || item.detailUrl.trim()))
    .map((item) => ({
      title: item.title,
      cnkiFilename: item.cnkiFilename,
      cnkiDbcode: item.cnkiDbcode,
      cnkiDbname: item.cnkiDbname,
      lastDetailUrl: item.detailUrl,
    }));
  if (indexInputs.length > 0) {
    await upsertTitleIndexEntries(indexInputs, false);
  }

  if (changed) {
    emitSyncEvent('DB_CHANGED');
  }
  return computeStatsFromList(all);
}

/**
 * IRON LAW: Only delete when matched record has status === 'pending'
 * AND dataSources consists exclusively of ['cnki_checkbox'].
 */
export async function removePendingIfPureCheckbox(
  cnkiFilename: string,
  title: string,
): Promise<boolean> {
  const db = await getDb();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const normKey = normalizeTitle(title);
  const existing = await findExistingInStore(
    tx.store,
    cnkiFilename,
    '',
    normKey,
    title,
  );

  if (!existing) {
    await tx.done;
    return false;
  }

  const isPureCheckbox =
    existing.dataSources.length === 1 &&
    existing.dataSources[0] === 'cnki_checkbox';

  if (existing.status === 'pending' && isPureCheckbox) {
    await tx.store.delete(existing.uid);
    await tx.done;
    emitSyncEvent('DB_CHANGED');
    return true;
  }

  await tx.done;
  return false;
}

export async function queryKnownStatuses(
  queries: KnownStatusQueryItem[],
): Promise<Record<string, KnownBadgeInfo>> {
  const db = await getDb();
  const tx = db.transaction(STORE_NAME, 'readonly');
  const result: Record<string, KnownBadgeInfo> = {};

  for (const query of queries) {
    const normKey = normalizeTitle(query.title);
    const existing = await findExistingInStore(
      tx.store,
      query.cnkiFilename,
      '',
      normKey,
      query.title,
    );
    if (existing) {
      result[query.rowId] = {
        uid: existing.uid,
        status: existing.status,
        refCount: existing.references === null ? null : existing.references.length,
      };
    }
  }

  await tx.done;
  return result;
}

export interface MergeImportOptions {
  /** When true, only update records already in IndexedDB and discard unmatched inputs */
  updateExistingOnly?: boolean;
}

export async function mergeImportedPapers(
  inputs: PartialPaperInput[],
  mode: TargetMode,
  options?: MergeImportOptions,
): Promise<{
  merged: number;
  inserted: number;
  skippedDone: number;
  ignoredUnmatched: number;
}> {
  const db = await getDb();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const updateExistingOnly = options?.updateExistingOnly ?? false;

  let merged = 0;
  let inserted = 0;
  let skippedDone = 0;
  let ignoredUnmatched = 0;

  for (const input of inputs) {
    if (updateExistingOnly) {
      const cleanFn = (input.cnkiFilename ?? '').trim();
      const cleanDoi = normalizeDoi(input.doi);
      const normKey = normalizeTitle(input.title ?? '');
      if (!cleanFn && !cleanDoi && !normKey) {
        continue;
      }
      const existing = await findExistingInStore(
        tx.store,
        cleanFn,
        cleanDoi,
        normKey,
        input.title,
      );
      if (!existing) {
        ignoredUnmatched += 1;
        continue;
      }
    }

    const res = await upsertPaperInStore(
      tx.store,
      input,
      'external_import',
      mode,
    );
    if (!res) continue;

    if (res.isNew) {
      inserted += 1;
    } else {
      merged += 1;
    }
    if (res.record.status === 'done') {
      skippedDone += 1;
    }
  }

  await tx.done;
  if (inserted > 0 || merged > 0) {
    emitSyncEvent('DB_CHANGED');
  }
  return { merged, inserted, skippedDone, ignoredUnmatched };
}

/**
 * Priority queue selector:
 * 1. Retried-from-error papers FIRST (retryCount > 0, so re-fetching starts from errors)
 * 2. 'partial' records SECOND (already have imported slots, closest to completion)
 * 3. 'pending' records THIRD (untouched checkbox entries)
 * Within each tier, preserves chronological creation order (createdAt ascending).
 */
export async function getNextPendingPaper(
  mode: TargetMode,
): Promise<PaperRecord | null> {
  const db = await getDb();
  const [partials, pendings] = await Promise.all([
    db.getAllFromIndex(STORE_NAME, 'by_status', 'partial'),
    db.getAllFromIndex(STORE_NAME, 'by_status', 'pending'),
  ]);

  const byCreatedAsc = (a: PaperRecord, b: PaperRecord) =>
    a.createdAt - b.createdAt || a.uid.localeCompare(b.uid);

  const eligible = [...partials, ...pendings].filter((rec) =>
    needsFetch(rec, mode),
  );

  // Tier 1: Retried errors (partial retried first, then pending retried)
  const retried = eligible
    .filter((rec) => rec.retryCount > 0)
    .sort((a, b) => {
      const aRank = a.status === 'partial' ? 0 : 1;
      const bRank = b.status === 'partial' ? 0 : 1;
      return aRank - bRank || byCreatedAsc(a, b);
    });
  if (retried.length > 0) {
    return retried[0];
  }

  // Tier 2: Partial records
  const regularPartials = eligible
    .filter((rec) => rec.status === 'partial')
    .sort(byCreatedAsc);
  if (regularPartials.length > 0) {
    return regularPartials[0];
  }

  // Tier 3: Untouched pending records
  const regularPendings = eligible
    .filter((rec) => rec.status === 'pending')
    .sort(byCreatedAsc);
  return regularPendings[0] ?? null;
}

export async function markPaperFetching(uid: string): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const existing = await tx.store.get(uid);
  if (existing) {
    const updated: PaperRecord = {
      ...existing,
      status: 'fetching',
      updatedAt: nowMs(),
    };
    delete updated.errorMsg;
    await tx.store.put(updated);
    await tx.done;
    emitSyncEvent('DB_CHANGED');
    return;
  }
  await tx.done;
}

export async function applyHarvestSuccess(
  uid: string,
  detail: HarvestedDetailPayload,
  mode: TargetMode,
): Promise<PaperRecord> {
  const db = await getDb();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const timestamp = nowMs();

  const confirmedFromDetail: ConfirmableSlot[] = [
    ...(detail.confirmedEmptyFields ?? []),
  ];
  if (!detail.abstract.trim()) {
    confirmedFromDetail.push('abstract');
  }
  if (detail.keywords.length === 0) {
    confirmedFromDetail.push('keywords');
  }
  if (detail.references !== null && detail.references.length === 0) {
    confirmedFromDetail.push('references');
  }

  const incoming: PartialPaperInput = {
    detailUrl: detail.detailUrl,
    cnkiFilename: detail.cnkiFilename,
    cnkiDbname: detail.cnkiDbname,
    cnkiDbcode: detail.cnkiDbcode,
    cnkiExportId: detail.cnkiExportId,
    itemType: detail.itemType,
    title: detail.title,
    authors: detail.authors,
    year: detail.year,
    publishDate: detail.publishDate,
    source: detail.source,
    volume: detail.volume,
    issue: detail.issue,
    pages: detail.pages,
    doi: detail.doi,
    issn: detail.issn,
    fund: detail.fund,
    abstract: detail.abstract,
    keywords: detail.keywords,
    citationCount: detail.citationCount,
    references: detail.references === null ? null : [...detail.references],
    referenceTotalCount: detail.referenceTotalCount,
    confirmedEmptyFields: confirmedFromDetail,
  };

  let existing = await tx.store.get(uid);
  if (!existing) {
    existing = await findExistingInStore(
      tx.store,
      detail.cnkiFilename,
      detail.doi,
      normalizeTitle(detail.title),
      detail.title,
    );
  }

  let merged: PaperRecord;
  if (existing) {
    merged = mergeIntoExisting(existing, incoming, 'cnki_detail', timestamp);
    if (merged.uid !== existing.uid) {
      // If a record already exists at the upgraded cnki:... key, fold its data first
      const collision = await tx.store.get(merged.uid);
      if (collision) {
        const folded = mergeIntoExisting(
          collision,
          {
            title: existing.title,
            authors: existing.authors,
            year: existing.year,
            publishDate: existing.publishDate,
            source: existing.source,
            volume: existing.volume,
            issue: existing.issue,
            pages: existing.pages,
            doi: existing.doi,
            issn: existing.issn,
            fund: existing.fund,
            abstract: existing.abstract,
            keywords: existing.keywords,
            citationCount: existing.citationCount,
            downloadCount: existing.downloadCount,
            references: existing.references,
            referenceTotalCount: existing.referenceTotalCount,
          },
          'external_import',
          timestamp,
        );
        merged = mergeIntoExisting(folded, incoming, 'cnki_detail', timestamp);
        for (const ds of existing.dataSources) {
          if (!merged.dataSources.includes(ds)) {
            merged.dataSources.push(ds);
          }
        }
      }
      await tx.store.delete(existing.uid);
    }
  } else {
    merged = createRecordFromInput(incoming, 'cnki_detail', timestamp);
  }

  merged.status = 'pending';
  delete merged.errorMsg;
  const finalized = recomputeRecordStatus(merged, mode);

  await tx.store.put(finalized);
  await tx.done;

  // Automatically persist verified detail locator into permanent shared title_index
  if (finalized.title && (finalized.cnkiFilename || finalized.detailUrl)) {
    await upsertTitleIndexEntries(
      [
        {
          title: finalized.title,
          cnkiFilename: finalized.cnkiFilename,
          cnkiDbcode: finalized.cnkiDbcode,
          cnkiDbname: finalized.cnkiDbname,
          lastDetailUrl: finalized.detailUrl,
        },
      ],
      false,
    );
  }

  emitSyncEvent('DB_CHANGED');
  return finalized;
}

export async function applyHarvestFailure(
  uid: string,
  errorMsg: string,
): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const existing = await tx.store.get(uid);
  if (existing) {
    const updated: PaperRecord = {
      ...existing,
      status: 'failed',
      retryCount: existing.retryCount + 1,
      errorMsg,
      updatedAt: nowMs(),
    };
    await tx.store.put(updated);
    await tx.done;
    emitSyncEvent('DB_CHANGED');
    return;
  }
  await tx.done;
}

export async function listAllPapers(): Promise<PaperRecord[]> {
  const db = await getDb();
  const all = await db.getAll(STORE_NAME);
  return all.sort(
    (a, b) => a.createdAt - b.createdAt || a.uid.localeCompare(b.uid),
  );
}

export async function getQueueStats(): Promise<QueueStats> {
  const db = await getDb();
  const all = await db.getAll(STORE_NAME);
  return computeStatsFromList(all);
}

export async function recomputeAllStatuses(
  mode: TargetMode,
): Promise<QueueStats> {
  const db = await getDb();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const all = await tx.store.getAll();
  const finalizedList: PaperRecord[] = [];
  let changed = false;

  for (const rec of all) {
    const next = recomputeRecordStatus(rec, mode);
    if (next.status !== rec.status || next.errorMsg !== rec.errorMsg) {
      next.updatedAt = nowMs();
      await tx.store.put(next);
      changed = true;
    }
    finalizedList.push(next);
  }

  await tx.done;
  if (changed) {
    emitSyncEvent('DB_CHANGED');
  }
  return computeStatsFromList(finalizedList);
}

export async function retryFailedPapers(mode: TargetMode): Promise<number> {
  const db = await getDb();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const failed = await tx.store.index('by_status').getAll('failed');
  let count = 0;

  for (const rec of failed) {
    const resetRec: PaperRecord = {
      ...rec,
      status: 'pending',
      updatedAt: nowMs(),
    };
    delete resetRec.errorMsg;
    const finalized = recomputeRecordStatus(resetRec, mode);
    await tx.store.put(finalized);
    count += 1;
  }

  await tx.done;
  if (count > 0) {
    emitSyncEvent('DB_CHANGED');
  }
  return count;
}


export async function deletePaper(uid: string): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  await tx.store.delete(uid);
  await tx.done;
  emitSyncEvent('DB_CHANGED');
}

export async function clearPapers(scope: 'done' | 'all'): Promise<number> {
  const db = await getDb();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  let count = 0;

  if (scope === 'all') {
    count = await tx.store.count();
    await tx.store.clear();
  } else {
    const doneKeys = await tx.store.index('by_status').getAllKeys('done');
    count = doneKeys.length;
    for (const key of doneKeys) {
      await tx.store.delete(key);
    }
  }

  await tx.done;
  if (count > 0) {
    emitSyncEvent('DB_CHANGED');
  }
  return count;
}


export async function resetStuckFetchingToPending(
  mode: TargetMode = 'full',
): Promise<number> {
  const db = await getDb();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const stuck = await tx.store.index('by_status').getAll('fetching');
  let count = 0;

  for (const rec of stuck) {
    const resetBase: PaperRecord = {
      ...rec,
      status: 'pending',
      updatedAt: nowMs(),
    };
    const updated = recomputeRecordStatus(resetBase, mode);
    await tx.store.put(updated);
    count += 1;
  }

  await tx.done;
  if (count > 0) {
    emitSyncEvent('DB_CHANGED');
  }
  return count;
}

// ============================================================================
// Shared Permanent Title <-> CNKI Locator Index (`title_index`)
// Never cleared by main-page or download-page queue clears.
// No matchKey is persisted — normalizeForTitleMatch is computed on the fly.
// ============================================================================

export interface TitleIndexUpsertInput {
  title: string;
  cnkiFilename?: string;
  cnkiDbcode?: string;
  cnkiDbname?: string;
  lastDetailUrl?: string;
  updatedAt?: number;
}

function buildTitleIndexKey(cnkiFilename: string, title: string): string {
  const fn = cnkiFilename.trim();
  if (fn) {
    return `cnki:${fn.toUpperCase()}`;
  }
  return `title:${cleanTitleDisplay(title)}`;
}

function findEntryInMemory(
  entries: TitleIndexEntry[],
  cnkiFilename: string,
  title: string,
): TitleIndexEntry | undefined {
  const cleanFn = cnkiFilename.trim().toUpperCase();
  if (cleanFn) {
    const byFn = entries.find(
      (e) =>
        e.key === `cnki:${cleanFn}` ||
        e.cnkiFilename.trim().toUpperCase() === cleanFn,
    );
    if (byFn) return byFn;
  }

  const targetMatchKey = normalizeForTitleMatch(title);
  if (!targetMatchKey) return undefined;

  // Pass 1: exact normalized match
  for (const e of entries) {
    if (normalizeForTitleMatch(e.title) === targetMatchKey) {
      return e;
    }
  }
  // Pass 2: fuzzy Myers edit-distance + edit-script shape match
  for (const e of entries) {
    const recKey = normalizeForTitleMatch(e.title);
    if (recKey && matchNormalizedTitle(targetMatchKey, recKey)) {
      return e;
    }
  }
  return undefined;
}

/**
 * Incrementally upsert title <-> CNKI locator mappings into permanent `title_index`.
 * Supports incremental overwrite merging across local usage & teammate JSON imports.
 */
export async function upsertTitleIndexEntries(
  inputs: TitleIndexUpsertInput[],
  emitEvent = true,
): Promise<TitleIndexImportSummary> {
  if (inputs.length === 0) {
    return { totalParsed: 0, inserted: 0, updated: 0 };
  }

  const db = await getDb();
  const tx = db.transaction(TITLE_INDEX_STORE, 'readwrite');
  const currentEntries = await tx.store.getAll();

  let totalParsed = 0;
  let inserted = 0;
  let updated = 0;

  for (const raw of inputs) {
    const title = cleanTitleDisplay(raw.title ?? '');
    const cnkiFilename = (raw.cnkiFilename ?? '').trim();
    const cnkiDbname = (raw.cnkiDbname ?? '').trim();
    const cnkiDbcode = (
      raw.cnkiDbcode?.trim() ||
      (cnkiDbname ? cnkiDbname.slice(0, 4) : '')
    ).toUpperCase();
    const lastDetailUrl = (raw.lastDetailUrl ?? '').trim();

    if (!title || (!cnkiFilename && !lastDetailUrl)) {
      continue;
    }
    totalParsed += 1;

    const ts =
      typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0
        ? raw.updatedAt
        : nowMs();

    const existing = findEntryInMemory(currentEntries, cnkiFilename, title);

    if (!existing) {
      const entry: TitleIndexEntry = {
        key: buildTitleIndexKey(cnkiFilename, title),
        title,
        cnkiFilename,
        cnkiDbcode,
        cnkiDbname,
        lastDetailUrl,
        updatedAt: ts,
      };
      await tx.store.put(entry);
      currentEntries.push(entry);
      inserted += 1;
      continue;
    }

    const mergedFilename = cnkiFilename || existing.cnkiFilename;
    const mergedDbname = cnkiDbname || existing.cnkiDbname;
    const mergedDbcode =
      cnkiDbcode ||
      existing.cnkiDbcode ||
      (mergedDbname ? mergedDbname.slice(0, 4).toUpperCase() : '');
    const mergedUrl = mergeDetailUrl(
      existing.lastDetailUrl,
      lastDetailUrl,
      ts >= existing.updatedAt,
    );
    const mergedTitle = title.length >= existing.title.length ? title : existing.title;
    const nextKey = buildTitleIndexKey(mergedFilename, mergedTitle);

    const nextEntry: TitleIndexEntry = {
      key: nextKey,
      title: mergedTitle,
      cnkiFilename: mergedFilename,
      cnkiDbcode: mergedDbcode,
      cnkiDbname: mergedDbname,
      lastDetailUrl: mergedUrl,
      updatedAt: Math.max(existing.updatedAt, ts),
    };

    if (nextEntry.key !== existing.key) {
      await tx.store.delete(existing.key);
    }
    await tx.store.put(nextEntry);

    const idx = currentEntries.indexOf(existing);
    if (idx >= 0) {
      currentEntries[idx] = nextEntry;
    }
    updated += 1;
  }

  await tx.done;

  if (emitEvent && (inserted > 0 || updated > 0)) {
    emitSyncEvent('DB_CHANGED');
  }
  return { totalParsed, inserted, updated };
}

export async function lookupTitleIndex(
  title: string,
): Promise<TitleIndexEntry | null> {
  const clean = cleanTitleDisplay(title);
  if (!clean) return null;
  const db = await getDb();
  const entries = await db.getAll(TITLE_INDEX_STORE);
  return findEntryInMemory(entries, '', clean) ?? null;
}

export async function listAllTitleIndex(): Promise<TitleIndexEntry[]> {
  const db = await getDb();
  const entries = await db.getAll(TITLE_INDEX_STORE);
  return entries.sort((a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key));
}

export async function getTitleIndexCount(): Promise<number> {
  const db = await getDb();
  return db.count(TITLE_INDEX_STORE);
}

export async function exportTitleIndexBackup(): Promise<ExportArtifact> {
  const entries = await listAllTitleIndex();
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;

  const payload: TitleIndexBackupPayload = {
    version: 1,
    exportedAt: now.toISOString(),
    count: entries.length,
    entries,
  };

  return {
    filename: `cnki-title-index-${stamp}.json`,
    mimeType: 'application/json;charset=utf-8',
    content: JSON.stringify(payload, null, 2),
  };
}

/**
 * Incrementally import & merge a title-index backup JSON (also accepts main-page PaperRecord[] JSON).
 * Backfills matching pending download tasks automatically!
 */
export async function importTitleIndexBackupText(
  content: string,
): Promise<TitleIndexImportSummary> {
  const cleaned = content.replace(/^\uFEFF/, '').trim();
  if (!cleaned) {
    return { totalParsed: 0, inserted: 0, updated: 0 };
  }

  const parsed = JSON.parse(cleaned) as unknown;
  let rawList: unknown[] = [];

  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.entries)) {
      rawList = obj.entries;
    } else if (Array.isArray(obj.papers)) {
      rawList = obj.papers;
    }
  }

  const inputs: TitleIndexUpsertInput[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const title = typeof rec.title === 'string' ? rec.title : '';
    const cnkiFilename = typeof rec.cnkiFilename === 'string' ? rec.cnkiFilename : '';
    const cnkiDbcode = typeof rec.cnkiDbcode === 'string' ? rec.cnkiDbcode : '';
    const cnkiDbname = typeof rec.cnkiDbname === 'string' ? rec.cnkiDbname : '';
    const lastDetailUrl =
      typeof rec.lastDetailUrl === 'string'
        ? rec.lastDetailUrl
        : typeof rec.detailUrl === 'string'
          ? rec.detailUrl
          : '';
    const updatedAt = typeof rec.updatedAt === 'number' ? rec.updatedAt : undefined;

    if (title.trim() && (cnkiFilename.trim() || lastDetailUrl.trim())) {
      inputs.push({
        title,
        cnkiFilename,
        cnkiDbcode,
        cnkiDbname,
        lastDetailUrl,
        updatedAt,
      });
    }
  }

  const summary = await upsertTitleIndexEntries(inputs, false);

  // Backfill any pending download tasks that now match the newly merged index
  if (summary.inserted > 0 || summary.updated > 0) {
    const db = await getDb();
    const indexEntries = await db.getAll(TITLE_INDEX_STORE);
    const tx = db.transaction(DOWNLOAD_TASKS_STORE, 'readwrite');
    const tasks = await tx.store.getAll();
    for (const task of tasks) {
      if (task.status !== 'pending' || (task.cnkiFilename && task.cnkiDbcode)) {
        continue;
      }
      const hit = findEntryInMemory(indexEntries, task.cnkiFilename, task.title);
      if (hit) {
        await tx.store.put({
          ...task,
          cnkiFilename: hit.cnkiFilename || task.cnkiFilename,
          cnkiDbcode: hit.cnkiDbcode || task.cnkiDbcode,
          cnkiDbname: hit.cnkiDbname || task.cnkiDbname,
          detailUrl: mergeDetailUrl(task.detailUrl, hit.lastDetailUrl, true),
          fromIndex: true,
          updatedAt: nowMs(),
        });
      }
    }
    await tx.done;
    emitSyncEvent('DB_CHANGED');
  }

  return summary;
}

// ============================================================================
// PDF Batch Download Queue (`download_tasks`)
// ============================================================================

export async function enqueueDownloadTitles(
  titles: string[],
): Promise<{ added: number; skippedDuplicates: number; matchedIndex: number }> {
  const db = await getDb();
  const [existingTasks, indexEntries] = await Promise.all([
    db.getAll(DOWNLOAD_TASKS_STORE),
    db.getAll(TITLE_INDEX_STORE),
  ]);

  const tx = db.transaction(DOWNLOAD_TASKS_STORE, 'readwrite');
  const existingMatchKeys = existingTasks.map((t) => normalizeForTitleMatch(t.title));

  let added = 0;
  let skippedDuplicates = 0;
  let matchedIndex = 0;

  for (const rawTitle of titles) {
    const title = cleanTitleDisplay(rawTitle);
    const matchKey = normalizeForTitleMatch(title);
    if (!title || !matchKey) continue;

    const alreadyQueued = existingMatchKeys.some(
      (k) => k === matchKey || matchNormalizedTitle(k, matchKey),
    );
    if (alreadyQueued) {
      skippedDuplicates += 1;
      continue;
    }

    const hit = findEntryInMemory(indexEntries, '', title);
    if (hit) {
      matchedIndex += 1;
    }

    const ts = nowMs();
    const record: DownloadTaskRecord = {
      id: `dl_${ts}_${Math.random().toString(36).slice(2, 7)}`,
      title,
      status: 'pending',
      cnkiFilename: hit?.cnkiFilename ?? '',
      cnkiDbcode: hit?.cnkiDbcode ?? '',
      cnkiDbname: hit?.cnkiDbname ?? '',
      detailUrl: hit?.lastDetailUrl ?? '',
      fromIndex: Boolean(hit),
      createdAt: ts,
      updatedAt: ts,
    };

    await tx.store.put(record);
    existingMatchKeys.push(matchKey);
    added += 1;
  }

  await tx.done;
  if (added > 0) {
    emitSyncEvent('DB_CHANGED');
  }
  return { added, skippedDuplicates, matchedIndex };
}

export async function listDownloadTasks(): Promise<DownloadTaskRecord[]> {
  const db = await getDb();
  const all = await db.getAll(DOWNLOAD_TASKS_STORE);
  return all.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

export async function getNextPendingDownloadTask(): Promise<DownloadTaskRecord | null> {
  const db = await getDb();
  const pendings = await db.getAllFromIndex(
    DOWNLOAD_TASKS_STORE,
    'by_status',
    'pending',
  );
  pendings.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  return pendings[0] ?? null;
}

export async function updateDownloadTaskResult(
  id: string,
  patch: Partial<
    Pick<
      DownloadTaskRecord,
      | 'status'
      | 'cnkiFilename'
      | 'cnkiDbcode'
      | 'cnkiDbname'
      | 'detailUrl'
      | 'fromIndex'
      | 'downloadedFile'
      | 'errorMsg'
    >
  >,
): Promise<DownloadTaskRecord | null> {
  const db = await getDb();
  const tx = db.transaction(DOWNLOAD_TASKS_STORE, 'readwrite');
  const existing = await tx.store.get(id);
  if (!existing) {
    await tx.done;
    return null;
  }

  const updated: DownloadTaskRecord = {
    ...existing,
    ...patch,
    updatedAt: nowMs(),
  };
  if (patch.status === 'done') {
    delete updated.errorMsg;
  }

  await tx.store.put(updated);
  await tx.done;
  emitSyncEvent('DB_CHANGED');
  return updated;
}

export async function retryFailedDownloadTasks(): Promise<number> {
  const db = await getDb();
  const tx = db.transaction(DOWNLOAD_TASKS_STORE, 'readwrite');
  const failed = await tx.store.index('by_status').getAll('failed');
  let count = 0;

  for (const task of failed) {
    const next: DownloadTaskRecord = {
      ...task,
      status: 'pending',
      updatedAt: nowMs(),
    };
    delete next.errorMsg;
    await tx.store.put(next);
    count += 1;
  }

  await tx.done;
  if (count > 0) {
    emitSyncEvent('DB_CHANGED');
  }
  return count;
}

export async function deleteDownloadTask(id: string): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(DOWNLOAD_TASKS_STORE, 'readwrite');
  await tx.store.delete(id);
  await tx.done;
  emitSyncEvent('DB_CHANGED');
}

/**
 * Clears ONLY the download queue (`download_tasks`).
 * NEVER touches the shared permanent `title_index` or main-page `papers`.
 */
export async function clearDownloadTasks(): Promise<number> {
  const db = await getDb();
  const tx = db.transaction(DOWNLOAD_TASKS_STORE, 'readwrite');
  const count = await tx.store.count();
  await tx.store.clear();
  await tx.done;
  if (count > 0) {
    emitSyncEvent('DB_CHANGED');
  }
  return count;
}
