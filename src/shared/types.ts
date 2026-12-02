/**
 * Shared TypeScript contracts across background service worker,
 * content scripts, storage engine, and side panel UI.
 */

export const SYNC_CHANNEL_NAME = 'cnki_hv_sync_v1';
export const KEEPALIVE_PORT_NAME = 'cnki_hv_keepalive';
export const STORAGE_KEY_CONFIG = 'cnki_hv_config';
export const STORAGE_KEY_STATE = 'cnki_hv_runtime_state';
export const WATCHDOG_ALARM_NAME = 'cnki_hv_crawl_watchdog';

/** Single reference entry inside a paper's bibliography */
export interface ReferenceItem {
  refIndex?: number;
  title: string;
  authors: string[];
  source: string;
  year: string;
  date?: string;
  type?: string;
  cnkiFilename?: string;
  cnkiProduct?: string;
  url?: string;
  citationCount?: string;
  rawText?: string;
}

export type PaperStatus = 'pending' | 'partial' | 'fetching' | 'done' | 'failed';
export type ConfirmableSlot = 'abstract' | 'keywords' | 'references';
export type DataSourceTag = 'cnki_checkbox' | 'cnki_detail' | 'external_import';
export type TargetMode = 'full' | 'tka_only';
export type CrawlerPhase = 'IDLE' | 'RUNNING' | 'PAUSED_USER' | 'PAUSED_CAPTCHA' | 'COOLDOWN';
export type ExportFormat = 'json' | 'graph-json' | 'txt';

/** Primary flat record stored in IndexedDB ('papers' object store) */
export interface PaperRecord {
  uid: string;
  normKey: string;

  // CNKI positioning & URL fallback identifiers
  cnkiFilename: string;
  cnkiDbname: string;
  cnkiDbcode: string;
  cnkiExportId: string;
  detailUrl: string;

  // Core bibliographic & TKA metadata
  itemType: string;
  title: string;
  englishTitle?: string;
  authors: string[];
  institutions?: string[];
  clcCode?: string;
  year: string;
  publishDate: string;
  source: string;
  volume: string;
  issue: string;
  pages: string;
  doi: string;
  issn: string;
  fund: string;
  abstract: string;
  keywords: string[];
  citationCount: string;
  downloadCount: string;

  /**
   * STRICT SEMANTICS:
   * - null: references NOT fetched yet -> requires detail visit in 'full' mode
   * - []:   confirmed 0 references (detail visited or explicit empty) -> do NOT refetch
   */
  references: ReferenceItem[] | null;
  referenceTotalCount?: number;

  /** Slots explicitly verified to be absent on CNKI detail page (so record completes cleanly) */
  confirmedEmptyFields?: ConfirmableSlot[];

  // Queue tracking & provenance
  status: PaperStatus;
  dataSources: DataSourceTag[];
  errorMsg?: string;
  retryCount: number;
  createdAt: number;
  updatedAt: number;
}

export type PartialPaperInput = Partial<
  Omit<PaperRecord, 'uid' | 'normKey' | 'status' | 'dataSources' | 'retryCount' | 'createdAt' | 'updatedAt'>
>;

export interface CrawlerConfig {
  minDelayMs: number;
  maxDelayMs: number;
  batchCooldownEvery: number;
  batchCooldownMs: number;
  targetMode: TargetMode;
  /** Conservative rate limits dedicated to PDF batch downloading */
  downloadMinDelayMs?: number;
  downloadMaxDelayMs?: number;
  downloadBatchCooldownEvery?: number;
  downloadBatchCooldownMs?: number;
}

export const DEFAULT_CRAWLER_CONFIG: CrawlerConfig = {
  minDelayMs: 1800,
  maxDelayMs: 3500,
  batchCooldownEvery: 25,
  batchCooldownMs: 15000,
  targetMode: 'full',
  downloadMinDelayMs: 4000,
  downloadMaxDelayMs: 8000,
  downloadBatchCooldownEvery: 15,
  downloadBatchCooldownMs: 25000,
};

export type ActiveJobKind = 'none' | 'crawl' | 'download';

export interface CrawlerRuntimeState {
  phase: CrawlerPhase;
  /** Which workflow owns the worker window ('crawl' or 'download') */
  activeJob?: ActiveJobKind;
  currentUid: string | null;
  currentTitle: string | null;
  processedInSession: number;
  /** Local calendar date YYYY-MM-DD for dailyFetchCount (informational only, never hard-blocks) */
  dailyFetchDate: string;
  /** Number of actual CNKI detail-page fetches performed on dailyFetchDate */
  dailyFetchCount: number;
  workerWindowId: number | null;
  workerTabId: number | null;
  statusMessage: string;
  nextFetchAt: number | null;
}

export const INITIAL_RUNTIME_STATE: CrawlerRuntimeState = {
  phase: 'IDLE',
  activeJob: 'none',
  currentUid: null,
  currentTitle: null,
  processedInSession: 0,
  dailyFetchDate: '',
  dailyFetchCount: 0,
  workerWindowId: null,
  workerTabId: null,
  statusMessage: '就绪',
  nextFetchAt: null,
};

export interface QueueStats {
  total: number;
  pending: number;
  partial: number;
  fetching: number;
  done: number;
  failed: number;
}

export interface CheckedRowSummary {
  title: string;
  detailUrl: string;
  cnkiExportId: string;
  cnkiFilename: string;
  cnkiDbname: string;
  cnkiDbcode: string;
  authors: string[];
  source: string;
  year: string;
  publishDate: string;
  citationCount: string;
  downloadCount: string;
  itemType?: string;
}

export interface KnownStatusQueryItem {
  rowId: string;
  cnkiFilename: string;
  title: string;
}

export interface KnownBadgeInfo {
  uid: string;
  status: PaperStatus;
  refCount: number | null;
}

export interface HarvestedDetailPayload {
  detailUrl: string;
  cnkiFilename: string;
  cnkiDbname: string;
  cnkiDbcode: string;
  cnkiExportId: string;
  itemType: string;
  title: string;
  authors: string[];
  year: string;
  publishDate: string;
  source: string;
  volume: string;
  issue: string;
  pages: string;
  doi: string;
  issn: string;
  fund: string;
  abstract: string;
  keywords: string[];
  citationCount: string;
  /** null means reference harvesting was intentionally skipped (already populated in DB) */
  references: ReferenceItem[] | null;
  referenceTotalCount?: number;
  confirmedEmptyFields?: ConfirmableSlot[];
}

export type HarvestOutcome =
  | { outcome: 'SUCCESS'; detail: HarvestedDetailPayload }
  | { outcome: 'CAPTCHA_REQUIRED'; currentUrl: string }
  | { outcome: 'EXPIRED_OR_INVALID_URL'; reason: string }
  | { outcome: 'PARSE_ERROR'; reason: string };

export type TitleSearchLookupOutcome =
  | { outcome: 'FOUND'; row: CheckedRowSummary }
  | { outcome: 'CAPTCHA_REQUIRED'; currentUrl: string }
  | { outcome: 'NOT_FOUND'; reason: string };

/** Minimal permanent title <-> CNKI locator entry shared across Main & PDF Download views */
export interface TitleIndexEntry {
  /** Primary key: 'cnki:<UPPERCASE_FILENAME>' or 'title:<cleanedTitle>' */
  key: string;
  title: string;
  cnkiFilename: string;
  cnkiDbcode: string;
  cnkiDbname: string;
  lastDetailUrl: string;
  updatedAt: number;
}

export interface TitleIndexBackupPayload {
  version: 1;
  exportedAt: string;
  count: number;
  entries: TitleIndexEntry[];
}

export interface TitleIndexImportSummary {
  totalParsed: number;
  inserted: number;
  updated: number;
}

export type DownloadTaskStatus = 'pending' | 'done' | 'not_found' | 'failed';

export interface DownloadTaskRecord {
  id: string;
  title: string;
  status: DownloadTaskStatus;
  cnkiFilename: string;
  cnkiDbcode: string;
  cnkiDbname: string;
  detailUrl: string;
  fromIndex: boolean;
  downloadedFile?: string;
  errorMsg?: string;
  createdAt: number;
  updatedAt: number;
}

export interface PdfDownloadLocatorMeta {
  title: string;
  cnkiFilename: string;
  cnkiDbcode: string;
  cnkiDbname: string;
  detailUrl: string;
}

export type PdfDownloadTriggerOutcome =
  | { outcome: 'CLICKED'; pdfUrl?: string; meta: PdfDownloadLocatorMeta }
  | { outcome: 'NO_PDF'; reason: string; meta: PdfDownloadLocatorMeta }
  | { outcome: 'CAPTCHA_REQUIRED'; currentUrl: string }
  | { outcome: 'EXPIRED_OR_INVALID_URL'; reason: string }
  | { outcome: 'PARSE_ERROR'; reason: string };

export type CrawlerCommandType =
  | 'START'
  | 'PAUSE'
  | 'RESUME'
  | 'RETRY_FAILED'
  | 'FOCUS_WORKER_WINDOW'
  | 'UPDATE_CONFIG'
  | 'RECOMPUTE_ALL_STATUS'
  | 'START_DOWNLOAD'
  | 'RESUME_DOWNLOAD'
  | 'RETRY_FAILED_DOWNLOADS';

export type ExtRequest =
  | { type: 'UPSERT_CHECKED_ITEMS'; items: CheckedRowSummary[] }
  | { type: 'UNCHECK_ITEM'; cnkiFilename: string; title: string }
  | { type: 'QUERY_KNOWN_STATUS'; queries: KnownStatusQueryItem[] }
  | { type: 'HARVEST_DETAIL'; uid: string; needReferences?: boolean }
  | { type: 'TRIGGER_PDF_DOWNLOAD'; taskId: string; targetTitle: string }
  | { type: 'FIND_TITLE_MATCH_IN_SEARCH'; targetTitle: string }
  | { type: 'CRAWLER_COMMAND'; command: CrawlerCommandType; configPatch?: Partial<CrawlerConfig> }
  | { type: 'GET_RUNTIME_SNAPSHOT' };

export interface SyncBroadcastEvent {
  type: 'DB_CHANGED' | 'STATE_CHANGED';
  timestamp: number;
}

export interface ImportAdapter {
  id: string;
  label: string;
  extensions: string[];
  canParse(sample: string, fileName: string): boolean;
  parse(content: string): PartialPaperInput[];
}

export interface ImportSummary {
  totalParsed: number;
  merged: number;
  inserted: number;
  skippedDone: number;
  ignoredUnmatched: number;
  adaptersUsed: string[];
  errors: string[];
}

export interface TopCitedReference {
  normKey: string;
  title: string;
  authors: string[];
  source: string;
  year: string;
  cnkiFilename?: string;
  url?: string;
  citedBySeedCount: number;
  citedByUids: string[];
}

export interface CitationGraphExport {
  exportedAt: string;
  seedCount: number;
  uniqueReferenceCount: number;
  edgeCount: number;
  nodes: Array<{
    id: string;
    kind: 'seed' | 'reference' | 'both';
    title: string;
    authors: string[];
    year: string;
    source: string;
    cnkiFilename?: string;
    inDegree: number;
  }>;
  edges: Array<{
    sourceUid: string;
    targetId: string;
    targetTitle: string;
    targetYear: string;
  }>;
  topCitedReferences: TopCitedReference[];
}

export interface ExportArtifact {
  filename: string;
  mimeType: string;
  content: string;
}
