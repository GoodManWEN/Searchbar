import {
  DEFAULT_CRAWLER_CONFIG,
  INITIAL_RUNTIME_STATE,
  KEEPALIVE_PORT_NAME,
  STORAGE_KEY_CONFIG,
  STORAGE_KEY_STATE,
  WATCHDOG_ALARM_NAME,
  type ActiveJobKind,
  type CheckedRowSummary,
  type CrawlerConfig,
  type CrawlerRuntimeState,
  type DownloadTaskRecord,
  type ExtRequest,
  type HarvestedDetailPayload,
  type HarvestOutcome,
  type KnownBadgeInfo,
  type KnownStatusQueryItem,
  type PaperRecord,
  type PdfDownloadTriggerOutcome,
  type QueueStats,
  type TargetMode,
  type TitleIndexEntry,
  type TitleIndexImportSummary,
  type TitleSearchLookupOutcome,
} from '../shared/types';
import {
  applyHarvestFailure,
  applyHarvestSuccess,
  emitSyncEvent,
  getNextPendingDownloadTask,
  getNextPendingPaper,
  getQueueStats,
  lookupTitleIndex,
  markPaperFetching,
  queryKnownStatuses,
  recomputeAllStatuses,
  removePendingIfPureCheckbox,
  resetStuckFetchingToPending,
  retryFailedDownloadTasks,
  retryFailedPapers,
  updateDownloadTaskResult,
  upsertCheckedSummaries,
  upsertTitleIndexEntries,
  type TitleIndexUpsertInput,
} from '../storage/db';

const DEFAULT_TAB_LOAD_TIMEOUT_MS = 25_000;
const DEFAULT_MESSAGE_RETRY_DELAY_MS = 500;
const DEFAULT_MESSAGE_RETRY_ATTEMPTS = 3;
const DEFAULT_WATCHDOG_DELAY_MINUTES = 0.5;
const WORKER_WINDOW_WIDTH = 1000;
const WORKER_WINDOW_HEIGHT = 780;

const CAPTCHA_PAUSE_MESSAGE =
  '触发知网安全验证，请在弹出窗口完成滑块/弹窗验证后继续';
const CAPTCHA_NOTIFICATION_ID = 'cnki_hv_captcha_alert';
const NOT_FOUND_ERROR_MESSAGE = '知网未检索到同名文献';

export interface ChromeTabLike {
  id?: number;
  windowId?: number;
  url?: string;
  status?: string;
}

export interface ChromeWindowLike {
  id?: number;
  tabs?: ChromeTabLike[];
}

export interface ChromeTabChangeInfoLike {
  status?: string;
  url?: string;
}

export interface ChromePortLike {
  name: string;
  postMessage(message: unknown): void;
  onMessage: {
    addListener(callback: (message: unknown) => void): void;
  };
  onDisconnect: {
    addListener(callback: () => void): void;
  };
}

export interface ChromeEventLike<T extends (...args: never[]) => unknown> {
  addListener(callback: T): void;
  removeListener?(callback: T): void;
}

export interface ChromeSidePanelLike {
  setPanelBehavior?(behavior: { openPanelOnActionClick?: boolean }): Promise<void>;
}

export interface ChromeNotificationsLike {
  create(
    notificationId: string,
    options: {
      type: 'basic';
      iconUrl: string;
      title: string;
      message: string;
      priority?: number;
      requireInteraction?: boolean;
    },
  ): Promise<string | void> | void;
  clear(notificationId: string): Promise<boolean | void> | void;
  onClicked?: ChromeEventLike<(notificationId: string) => void>;
}

export interface ChromeDownloadItemLike {
  id: number;
  url?: string;
  finalUrl?: string;
  filename?: string;
  mime?: string;
  state?: string;
}

export interface ChromeDownloadDeltaLike {
  id: number;
  state?: { previous?: string; current?: string };
  filename?: { previous?: string; current?: string };
  error?: { previous?: string; current?: string };
}

export interface ChromeDownloadsLike {
  onCreated: ChromeEventLike<(item: ChromeDownloadItemLike) => void>;
  onChanged: ChromeEventLike<(delta: ChromeDownloadDeltaLike) => void>;
}

export interface ChromeApi {
  storage: {
    local: {
      get(keys: string | string[]): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
    };
  };
  windows: {
    create(createData: {
      url?: string;
      type?: 'normal' | 'popup' | 'panel';
      width?: number;
      height?: number;
      focused?: boolean;
    }): Promise<ChromeWindowLike | undefined>;
    update(windowId: number, updateInfo: { focused?: boolean }): Promise<unknown>;
    onRemoved: ChromeEventLike<(windowId: number) => void>;
  };
  tabs: {
    get(tabId: number): Promise<ChromeTabLike>;
    update(
      tabId: number,
      updateProperties: { url?: string; active?: boolean },
    ): Promise<ChromeTabLike | undefined>;
    sendMessage(tabId: number, message: unknown): Promise<unknown>;
    onUpdated: {
      addListener(
        callback: (
          tabId: number,
          changeInfo: ChromeTabChangeInfoLike,
          tab: ChromeTabLike,
        ) => void,
      ): void;
      removeListener(
        callback: (
          tabId: number,
          changeInfo: ChromeTabChangeInfoLike,
          tab: ChromeTabLike,
        ) => void,
      ): void;
    };
    onRemoved: ChromeEventLike<
      (tabId: number, removeInfo?: { windowId?: number; isWindowClosing?: boolean }) => void
    >;
  };
  alarms: {
    create(
      name: string,
      alarmInfo: { delayInMinutes?: number; periodInMinutes?: number; when?: number },
    ): Promise<void> | void;
    clear(name: string): Promise<boolean> | void;
    onAlarm: ChromeEventLike<(alarm: { name: string }) => void>;
  };
  runtime: {
    getURL?(path: string): string;
    onMessage: ChromeEventLike<
      (
        message: unknown,
        sender: unknown,
        sendResponse: (response?: unknown) => void,
      ) => boolean | void
    >;
    onConnect: ChromeEventLike<(port: ChromePortLike) => void>;
    onInstalled?: ChromeEventLike<() => void>;
    onStartup?: ChromeEventLike<() => void>;
  };
  sidePanel?: ChromeSidePanelLike;
  notifications?: ChromeNotificationsLike;
  downloads?: ChromeDownloadsLike;
}

export interface HarvesterDbDeps {
  emitSyncEvent: (type: 'DB_CHANGED' | 'STATE_CHANGED') => void;
  upsertCheckedSummaries: (
    items: CheckedRowSummary[],
    mode: TargetMode,
  ) => Promise<QueueStats>;
  removePendingIfPureCheckbox: (
    cnkiFilename: string,
    title: string,
  ) => Promise<boolean>;
  queryKnownStatuses: (
    queries: KnownStatusQueryItem[],
  ) => Promise<Record<string, KnownBadgeInfo>>;
  getNextPendingPaper: (mode: TargetMode) => Promise<PaperRecord | null>;
  markPaperFetching: (uid: string) => Promise<void>;
  applyHarvestSuccess: (
    uid: string,
    detail: HarvestedDetailPayload,
    mode: TargetMode,
  ) => Promise<PaperRecord>;
  applyHarvestFailure: (uid: string, errorMsg: string) => Promise<void>;
  getQueueStats: () => Promise<QueueStats>;
  recomputeAllStatuses: (mode: TargetMode) => Promise<QueueStats>;
  retryFailedPapers: (mode: TargetMode) => Promise<number>;
  resetStuckFetchingToPending: (mode?: TargetMode) => Promise<number>;
  lookupTitleIndex: (title: string) => Promise<TitleIndexEntry | null>;
  upsertTitleIndexEntries: (
    inputs: TitleIndexUpsertInput[],
    emitEvent?: boolean,
  ) => Promise<TitleIndexImportSummary>;
  getNextPendingDownloadTask: () => Promise<DownloadTaskRecord | null>;
  updateDownloadTaskResult: (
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
  ) => Promise<DownloadTaskRecord | null>;
  retryFailedDownloadTasks: () => Promise<number>;
}

export interface CoordinatorDeps {
  chrome: ChromeApi;
  db?: Partial<HarvesterDbDeps>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  now?: () => number;
  tabLoadTimeoutMs?: number;
  downloadStartTimeoutMs?: number;
  downloadCompleteTimeoutMs?: number;
  messageRetryDelayMs?: number;
  messageRetryAttempts?: number;
  watchdogDelayMinutes?: number;
}

export interface RuntimeSnapshot {
  config: CrawlerConfig;
  state: CrawlerRuntimeState;
  stats: QueueStats;
}

const DEFAULT_DB_DEPS: HarvesterDbDeps = {
  emitSyncEvent,
  upsertCheckedSummaries,
  removePendingIfPureCheckbox,
  queryKnownStatuses,
  getNextPendingPaper,
  markPaperFetching,
  applyHarvestSuccess,
  applyHarvestFailure,
  getQueueStats,
  recomputeAllStatuses,
  retryFailedPapers,
  resetStuckFetchingToPending,
  lookupTitleIndex,
  upsertTitleIndexEntries,
  getNextPendingDownloadTask,
  updateDownloadTaskResult,
  retryFailedDownloadTasks,
};

function createAbortError(message = 'Operation aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function isCaptchaUrl(url: string | undefined): boolean {
  if (!url) return false;
  const lower = url.toLowerCase();
  return lower.includes('/verify/') || lower.includes('captcha');
}

export function isCnkiVerifyClearedUrl(url: string | undefined): boolean {
  if (!url) return false;
  const lower = url.toLowerCase();
  return (
    lower.includes('cnki.net') &&
    !lower.includes('/verify/') &&
    !lower.includes('captcha')
  );
}

export function buildKcmsPermanentUrl(
  cnkiDbcode: string,
  cnkiDbname: string,
  cnkiFilename: string,
): string {
  return `https://kns.cnki.net/KCMS/detail/detail.aspx?dbcode=${encodeURIComponent(
    cnkiDbcode,
  )}&dbname=${encodeURIComponent(cnkiDbname)}&filename=${encodeURIComponent(
    cnkiFilename,
  )}`;
}

export function buildCnkiTitleSearchUrl(title: string): string {
  return `https://kns.cnki.net/kns8s/search?kw=${encodeURIComponent(
    title,
  )}&korder=TI&uniplatform=NZKPT`;
}

function normalizeConfig(
  base: CrawlerConfig,
  patch?: Partial<CrawlerConfig>,
): CrawlerConfig {
  const merged = { ...base, ...(patch ?? {}) };
  const minDelayMs =
    typeof merged.minDelayMs === 'number' && Number.isFinite(merged.minDelayMs)
      ? Math.max(0, Math.floor(merged.minDelayMs))
      : DEFAULT_CRAWLER_CONFIG.minDelayMs;
  const rawMax =
    typeof merged.maxDelayMs === 'number' && Number.isFinite(merged.maxDelayMs)
      ? Math.max(0, Math.floor(merged.maxDelayMs))
      : DEFAULT_CRAWLER_CONFIG.maxDelayMs;
  const maxDelayMs = Math.max(minDelayMs, rawMax);
  const batchCooldownEvery =
    typeof merged.batchCooldownEvery === 'number' &&
    Number.isFinite(merged.batchCooldownEvery)
      ? Math.max(0, Math.floor(merged.batchCooldownEvery))
      : DEFAULT_CRAWLER_CONFIG.batchCooldownEvery;
  const batchCooldownMs =
    typeof merged.batchCooldownMs === 'number' &&
    Number.isFinite(merged.batchCooldownMs)
      ? Math.max(0, Math.floor(merged.batchCooldownMs))
      : DEFAULT_CRAWLER_CONFIG.batchCooldownMs;
  const targetMode: TargetMode =
    merged.targetMode === 'tka_only' || merged.targetMode === 'full'
      ? merged.targetMode
      : DEFAULT_CRAWLER_CONFIG.targetMode;

  const downloadMinDelayMs =
    typeof merged.downloadMinDelayMs === 'number' &&
    Number.isFinite(merged.downloadMinDelayMs)
      ? Math.max(0, Math.floor(merged.downloadMinDelayMs))
      : (DEFAULT_CRAWLER_CONFIG.downloadMinDelayMs ?? 4000);
  const rawDlMax =
    typeof merged.downloadMaxDelayMs === 'number' &&
    Number.isFinite(merged.downloadMaxDelayMs)
      ? Math.max(0, Math.floor(merged.downloadMaxDelayMs))
      : (DEFAULT_CRAWLER_CONFIG.downloadMaxDelayMs ?? 8000);
  const downloadMaxDelayMs = Math.max(downloadMinDelayMs, rawDlMax);
  const downloadBatchCooldownEvery =
    typeof merged.downloadBatchCooldownEvery === 'number' &&
    Number.isFinite(merged.downloadBatchCooldownEvery)
      ? Math.max(0, Math.floor(merged.downloadBatchCooldownEvery))
      : (DEFAULT_CRAWLER_CONFIG.downloadBatchCooldownEvery ?? 15);
  const downloadBatchCooldownMs =
    typeof merged.downloadBatchCooldownMs === 'number' &&
    Number.isFinite(merged.downloadBatchCooldownMs)
      ? Math.max(0, Math.floor(merged.downloadBatchCooldownMs))
      : (DEFAULT_CRAWLER_CONFIG.downloadBatchCooldownMs ?? 25000);

  return {
    minDelayMs,
    maxDelayMs,
    batchCooldownEvery,
    batchCooldownMs,
    targetMode,
    downloadMinDelayMs,
    downloadMaxDelayMs,
    downloadBatchCooldownEvery,
    downloadBatchCooldownMs,
  };
}

export function getLocalDateString(timestampMs: number): string {
  const d = new Date(timestampMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function normalizeState(raw: unknown): CrawlerRuntimeState {
  if (!raw || typeof raw !== 'object') {
    return { ...INITIAL_RUNTIME_STATE };
  }
  const obj = raw as Partial<CrawlerRuntimeState>;
  const validPhases = new Set<CrawlerRuntimeState['phase']>([
    'IDLE',
    'RUNNING',
    'PAUSED_USER',
    'PAUSED_CAPTCHA',
    'COOLDOWN',
  ]);
  const phase =
    obj.phase && validPhases.has(obj.phase) ? obj.phase : INITIAL_RUNTIME_STATE.phase;

  const activeJob: ActiveJobKind =
    obj.activeJob === 'crawl' || obj.activeJob === 'download' || obj.activeJob === 'none'
      ? obj.activeJob
      : 'none';

  return {
    phase,
    activeJob,
    currentUid: typeof obj.currentUid === 'string' ? obj.currentUid : null,
    currentTitle: typeof obj.currentTitle === 'string' ? obj.currentTitle : null,
    processedInSession:
      typeof obj.processedInSession === 'number' &&
      Number.isFinite(obj.processedInSession)
        ? Math.max(0, Math.floor(obj.processedInSession))
        : 0,
    dailyFetchDate:
      typeof obj.dailyFetchDate === 'string' ? obj.dailyFetchDate : '',
    dailyFetchCount:
      typeof obj.dailyFetchCount === 'number' &&
      Number.isFinite(obj.dailyFetchCount)
        ? Math.max(0, Math.floor(obj.dailyFetchCount))
        : 0,
    workerWindowId:
      typeof obj.workerWindowId === 'number' && Number.isFinite(obj.workerWindowId)
        ? obj.workerWindowId
        : null,
    workerTabId:
      typeof obj.workerTabId === 'number' && Number.isFinite(obj.workerTabId)
        ? obj.workerTabId
        : null,
    statusMessage:
      typeof obj.statusMessage === 'string'
        ? obj.statusMessage
        : INITIAL_RUNTIME_STATE.statusMessage,
    nextFetchAt:
      typeof obj.nextFetchAt === 'number' && Number.isFinite(obj.nextFetchAt)
        ? obj.nextFetchAt
        : null,
  };
}

function isSwHandledRequest(message: unknown): message is ExtRequest {
  if (!message || typeof message !== 'object') return false;
  const type = (message as { type?: unknown }).type;
  return (
    type === 'UPSERT_CHECKED_ITEMS' ||
    type === 'UNCHECK_ITEM' ||
    type === 'QUERY_KNOWN_STATUS' ||
    type === 'CRAWLER_COMMAND' ||
    type === 'GET_RUNTIME_SNAPSHOT'
  );
}

function isHarvestOutcome(value: unknown): value is HarvestOutcome {
  if (!value || typeof value !== 'object') return false;
  const outcome = (value as { outcome?: unknown }).outcome;
  return (
    outcome === 'SUCCESS' ||
    outcome === 'CAPTCHA_REQUIRED' ||
    outcome === 'EXPIRED_OR_INVALID_URL' ||
    outcome === 'PARSE_ERROR'
  );
}

function isTitleLookupOutcome(value: unknown): value is TitleSearchLookupOutcome {
  if (!value || typeof value !== 'object') return false;
  const outcome = (value as { outcome?: unknown }).outcome;
  return (
    outcome === 'FOUND' ||
    outcome === 'CAPTCHA_REQUIRED' ||
    outcome === 'NOT_FOUND'
  );
}

function isPdfTriggerOutcome(value: unknown): value is PdfDownloadTriggerOutcome {
  if (!value || typeof value !== 'object') return false;
  const outcome = (value as { outcome?: unknown }).outcome;
  return (
    outcome === 'CLICKED' ||
    outcome === 'NO_PDF' ||
    outcome === 'CAPTCHA_REQUIRED' ||
    outcome === 'EXPIRED_OR_INVALID_URL' ||
    outcome === 'PARSE_ERROR'
  );
}

export class HarvesterCoordinator {
  private readonly chrome: ChromeApi;
  private readonly db: HarvesterDbDeps;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly randomFn: () => number;
  private readonly nowFn: () => number;
  private readonly tabLoadTimeoutMs: number;
  private readonly downloadStartTimeoutMs: number;
  private readonly downloadCompleteTimeoutMs: number;
  private readonly messageRetryDelayMs: number;
  private readonly messageRetryAttempts: number;
  private readonly watchdogDelayMinutes: number;

  private config: CrawlerConfig = { ...DEFAULT_CRAWLER_CONFIG };
  private state: CrawlerRuntimeState = { ...INITIAL_RUNTIME_STATE };

  private initPromise: Promise<void> | null = null;
  private isLoopRunning = false;
  private isStarting = false;
  private loopGeneration = 0;
  private loopPromise: Promise<void> | null = null;
  private activeAbortController: AbortController | null = null;
  private readonly keepalivePorts = new Set<ChromePortLike>();

  private listenersAttached = false;
  private boundOnMessage:
    | ((
        message: unknown,
        sender: unknown,
        sendResponse: (response?: unknown) => void,
      ) => boolean | void)
    | null = null;
  private boundOnConnect: ((port: ChromePortLike) => void) | null = null;
  private boundOnAlarm: ((alarm: { name: string }) => void) | null = null;
  private boundOnTabUpdated:
    | ((
        tabId: number,
        changeInfo: ChromeTabChangeInfoLike,
        tab: ChromeTabLike,
      ) => void)
    | null = null;
  private boundOnTabRemoved: ((tabId: number) => void) | null = null;
  private boundOnWindowRemoved: ((windowId: number) => void) | null = null;
  private boundOnLifecycleBoot: (() => void) | null = null;
  private boundOnNotificationClicked: ((notificationId: string) => void) | null =
    null;

  constructor(deps: CoordinatorDeps) {
    this.chrome = deps.chrome;
    this.db = { ...DEFAULT_DB_DEPS, ...(deps.db ?? {}) };
    this.sleepFn = deps.sleep ?? defaultSleep;
    this.randomFn = deps.random ?? Math.random;
    this.nowFn = deps.now ?? Date.now;
    this.tabLoadTimeoutMs = deps.tabLoadTimeoutMs ?? DEFAULT_TAB_LOAD_TIMEOUT_MS;
    this.downloadStartTimeoutMs = deps.downloadStartTimeoutMs ?? 14_000;
    this.downloadCompleteTimeoutMs = deps.downloadCompleteTimeoutMs ?? 60_000;
    this.messageRetryDelayMs =
      deps.messageRetryDelayMs ?? DEFAULT_MESSAGE_RETRY_DELAY_MS;
    this.messageRetryAttempts =
      deps.messageRetryAttempts ?? DEFAULT_MESSAGE_RETRY_ATTEMPTS;
    this.watchdogDelayMinutes =
      deps.watchdogDelayMinutes ?? DEFAULT_WATCHDOG_DELAY_MINUTES;
  }

  public init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.performInit();
    }
    return this.initPromise;
  }

  private async performInit(): Promise<void> {
    try {
      await this.chrome.sidePanel?.setPanelBehavior?.({
        openPanelOnActionClick: true,
      });
    } catch {
      // Ignore sidePanel setup errors in environments without sidePanel API
    }

    await this.reloadFromStorage();
    await this.db.resetStuckFetchingToPending();
  }

  private syncDailyDateRollover(): void {
    const today = getLocalDateString(this.nowFn());
    if (this.state.dailyFetchDate !== today) {
      this.state = {
        ...this.state,
        dailyFetchDate: today,
        dailyFetchCount: 0,
      };
    }
  }

  private incrementDailyFetchCount(): {
    dailyFetchDate: string;
    dailyFetchCount: number;
  } {
    const today = getLocalDateString(this.nowFn());
    const base =
      this.state.dailyFetchDate === today ? this.state.dailyFetchCount : 0;
    return {
      dailyFetchDate: today,
      dailyFetchCount: base + 1,
    };
  }

  private async reloadFromStorage(): Promise<void> {
    try {
      const stored = await this.chrome.storage.local.get([
        STORAGE_KEY_CONFIG,
        STORAGE_KEY_STATE,
      ]);
      const storedConfig = stored[STORAGE_KEY_CONFIG] as
        | Partial<CrawlerConfig>
        | undefined;
      if (storedConfig && typeof storedConfig === 'object') {
        this.config = normalizeConfig(DEFAULT_CRAWLER_CONFIG, storedConfig);
      }
      if (stored[STORAGE_KEY_STATE] !== undefined) {
        this.state = normalizeState(stored[STORAGE_KEY_STATE]);
      }
      this.syncDailyDateRollover();
    } catch {
      // Fall back to in-memory defaults if storage read fails
    }
  }

  private async persistConfig(): Promise<void> {
    await this.chrome.storage.local.set({
      [STORAGE_KEY_CONFIG]: { ...this.config },
    });
  }

  private async persistState(emitEvent = true): Promise<void> {
    await this.chrome.storage.local.set({
      [STORAGE_KEY_STATE]: { ...this.state },
    });
    if (emitEvent) {
      this.db.emitSyncEvent('STATE_CHANGED');
    }
  }

  private async scheduleWatchdog(): Promise<void> {
    try {
      await this.chrome.alarms.create(WATCHDOG_ALARM_NAME, {
        delayInMinutes: this.watchdogDelayMinutes,
      });
    } catch {
      // Ignore alarm scheduling failures
    }
  }

  private async clearWatchdog(): Promise<void> {
    try {
      await this.chrome.alarms.clear(WATCHDOG_ALARM_NAME);
    } catch {
      // Ignore alarm clearing failures
    }
  }

  public attachListeners(): void {
    if (this.listenersAttached) {
      return;
    }
    this.listenersAttached = true;

    this.boundOnMessage = (message, _sender, sendResponse) => {
      if (!isSwHandledRequest(message)) {
        return false;
      }
      this.handleMessage(message)
        .then((res) => sendResponse(res))
        .catch((err) => {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      return true;
    };

    this.boundOnConnect = (port) => {
      this.handleConnect(port);
    };

    this.boundOnAlarm = (alarm) => {
      void this.handleAlarm(alarm).catch(() => {});
    };

    this.boundOnTabUpdated = (tabId, changeInfo, tab) => {
      void this.handleTabUpdated(tabId, changeInfo, tab).catch(() => {});
    };

    this.boundOnTabRemoved = (tabId) => {
      void this.handleTabRemoved(tabId).catch(() => {});
    };

    this.boundOnWindowRemoved = (windowId) => {
      void this.handleWindowRemoved(windowId).catch(() => {});
    };

    this.boundOnLifecycleBoot = () => {
      void this.init().catch(() => {});
    };

    this.boundOnNotificationClicked = (notificationId: string) => {
      if (notificationId !== CAPTCHA_NOTIFICATION_ID) {
        return;
      }
      void this.clearCaptchaNotification();
      void this.focusWorkerWindow().catch(() => {});
    };

    this.chrome.runtime.onMessage.addListener(this.boundOnMessage);
    this.chrome.runtime.onConnect.addListener(this.boundOnConnect);
    this.chrome.alarms.onAlarm.addListener(this.boundOnAlarm);
    this.chrome.tabs.onUpdated.addListener(this.boundOnTabUpdated);
    this.chrome.tabs.onRemoved.addListener(this.boundOnTabRemoved);
    this.chrome.windows.onRemoved.addListener(this.boundOnWindowRemoved);
    this.chrome.runtime.onInstalled?.addListener(this.boundOnLifecycleBoot);
    this.chrome.runtime.onStartup?.addListener(this.boundOnLifecycleBoot);
    this.chrome.notifications?.onClicked?.addListener(
      this.boundOnNotificationClicked,
    );
  }

  public dispose(): void {
    this.loopGeneration += 1;
    this.isLoopRunning = false;
    this.isStarting = false;
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
    this.keepalivePorts.clear();

    if (!this.listenersAttached) {
      return;
    }
    this.listenersAttached = false;

    if (this.boundOnMessage) {
      this.chrome.runtime.onMessage.removeListener?.(this.boundOnMessage);
    }
    if (this.boundOnConnect) {
      this.chrome.runtime.onConnect.removeListener?.(this.boundOnConnect);
    }
    if (this.boundOnAlarm) {
      this.chrome.alarms.onAlarm.removeListener?.(this.boundOnAlarm);
    }
    if (this.boundOnTabUpdated) {
      this.chrome.tabs.onUpdated.removeListener(this.boundOnTabUpdated);
    }
    if (this.boundOnTabRemoved) {
      this.chrome.tabs.onRemoved.removeListener?.(this.boundOnTabRemoved);
    }
    if (this.boundOnWindowRemoved) {
      this.chrome.windows.onRemoved.removeListener?.(this.boundOnWindowRemoved);
    }
    if (this.boundOnLifecycleBoot) {
      this.chrome.runtime.onInstalled?.removeListener?.(this.boundOnLifecycleBoot);
      this.chrome.runtime.onStartup?.removeListener?.(this.boundOnLifecycleBoot);
    }
    if (this.boundOnNotificationClicked) {
      this.chrome.notifications?.onClicked?.removeListener?.(
        this.boundOnNotificationClicked,
      );
    }

    this.boundOnMessage = null;
    this.boundOnConnect = null;
    this.boundOnAlarm = null;
    this.boundOnTabUpdated = null;
    this.boundOnTabRemoved = null;
    this.boundOnWindowRemoved = null;
    this.boundOnLifecycleBoot = null;
    this.boundOnNotificationClicked = null;
  }

  public getConfig(): CrawlerConfig {
    return { ...this.config };
  }

  public getState(): CrawlerRuntimeState {
    this.syncDailyDateRollover();
    return { ...this.state };
  }

  public isRunning(): boolean {
    return this.isLoopRunning;
  }

  public async waitForLoopIdle(): Promise<void> {
    while (this.loopPromise) {
      await this.loopPromise;
    }
  }

  public async getSnapshot(): Promise<RuntimeSnapshot> {
    await this.init();
    this.syncDailyDateRollover();
    const stats = await this.db.getQueueStats();
    return {
      config: { ...this.config },
      state: { ...this.state },
      stats,
    };
  }

  public handleConnect(port: ChromePortLike): void {
    if (port.name !== KEEPALIVE_PORT_NAME) {
      return;
    }
    this.keepalivePorts.add(port);
    port.onMessage.addListener(() => {
      try {
        port.postMessage({ type: 'PONG', timestamp: this.nowFn() });
      } catch {
        this.keepalivePorts.delete(port);
      }
    });
    port.onDisconnect.addListener(() => {
      this.keepalivePorts.delete(port);
    });
  }

  public async handleAlarm(alarm: { name: string }): Promise<void> {
    if (alarm.name !== WATCHDOG_ALARM_NAME) {
      return;
    }
    await this.init();
    if (this.isLoopRunning || this.isStarting) {
      return;
    }
    this.isStarting = true;
    try {
      await this.reloadFromStorage();
      if (this.state.phase === 'RUNNING' || this.state.phase === 'COOLDOWN') {
        if (this.state.activeJob === 'download') {
          const nextTask = await this.db.getNextPendingDownloadTask();
          if (!nextTask) {
            this.state = {
              ...this.state,
              phase: 'IDLE',
              activeJob: 'none',
              currentUid: null,
              currentTitle: null,
              nextFetchAt: null,
              statusMessage: 'PDF 下载完成',
            };
            await this.persistState();
            await this.clearWatchdog();
            return;
          }
          this.state = {
            ...this.state,
            phase: 'RUNNING',
            activeJob: 'download',
            nextFetchAt: null,
            statusMessage: '已从后台休眠恢复 PDF 下载',
          };
          await this.persistState();
          this.launchDownloadLoop();
          return;
        }

        await this.db.resetStuckFetchingToPending(this.config.targetMode);
        const next = await this.db.getNextPendingPaper(this.config.targetMode);
        if (!next) {
          this.state = {
            ...this.state,
            phase: 'IDLE',
            currentUid: null,
            currentTitle: null,
            nextFetchAt: null,
            statusMessage: '采集完成',
          };
          await this.persistState();
          await this.clearWatchdog();
          return;
        }
        this.state = {
          ...this.state,
          phase: 'RUNNING',
          nextFetchAt: null,
          statusMessage: '已从后台休眠恢复采集',
        };
        await this.persistState();
        this.launchLoop();
      }
    } finally {
      this.isStarting = false;
    }
  }

  public async handleTabUpdated(
    tabId: number,
    changeInfo: ChromeTabChangeInfoLike,
    tab: ChromeTabLike,
  ): Promise<void> {
    await this.init();
    if (this.state.phase !== 'PAUSED_CAPTCHA') {
      return;
    }
    if (this.state.workerTabId === null || tabId !== this.state.workerTabId) {
      return;
    }
    if (changeInfo.status !== 'complete') {
      return;
    }
    const currentUrl = tab?.url ?? changeInfo.url ?? '';
    if (isCnkiVerifyClearedUrl(currentUrl)) {
      await this.resume();
    }
  }

  public async handleTabRemoved(tabId: number): Promise<void> {
    await this.init();
    if (this.state.workerTabId === null || tabId !== this.state.workerTabId) {
      return;
    }
    await this.handleWorkerSurfaceClosed('采集标签页已关闭，已暂停');
  }

  public async handleWindowRemoved(windowId: number): Promise<void> {
    await this.init();
    if (
      this.state.workerWindowId === null ||
      windowId !== this.state.workerWindowId
    ) {
      return;
    }
    await this.handleWorkerSurfaceClosed('采集窗口已关闭，已暂停');
  }

  private async handleWorkerSurfaceClosed(message: string): Promise<void> {
    const wasActive =
      this.isLoopRunning ||
      this.state.phase === 'RUNNING' ||
      this.state.phase === 'COOLDOWN' ||
      this.state.phase === 'PAUSED_CAPTCHA';

    this.state = {
      ...this.state,
      workerWindowId: null,
      workerTabId: null,
    };

    if (wasActive) {
      this.loopGeneration += 1;
      this.isLoopRunning = false;
      this.state = {
        ...this.state,
        phase: 'PAUSED_USER',
        currentUid: null,
        currentTitle: null,
        nextFetchAt: null,
        statusMessage: message,
      };
      this.activeAbortController?.abort();
      this.activeAbortController = null;
      await this.clearWatchdog();
      await this.db.resetStuckFetchingToPending(this.config.targetMode);
    }

    await this.persistState();
  }

  public async handleMessage(req: ExtRequest): Promise<unknown> {
    await this.init();

    switch (req.type) {
      case 'UPSERT_CHECKED_ITEMS':
        return this.db.upsertCheckedSummaries(req.items, this.config.targetMode);

      case 'UNCHECK_ITEM': {
        const ok = await this.db.removePendingIfPureCheckbox(
          req.cnkiFilename,
          req.title,
        );
        return { ok };
      }

      case 'QUERY_KNOWN_STATUS':
        return this.db.queryKnownStatuses(req.queries);

      case 'GET_RUNTIME_SNAPSHOT':
        return this.getSnapshot();

      case 'CRAWLER_COMMAND':
        return this.handleCrawlerCommand(req.command, req.configPatch);

      default:
        return { ok: false, error: 'Unsupported request in service worker' };
    }
  }

  private async handleCrawlerCommand(
    command: Extract<ExtRequest, { type: 'CRAWLER_COMMAND' }>['command'],
    configPatch?: Partial<CrawlerConfig>,
  ): Promise<Record<string, unknown>> {
    switch (command) {
      case 'START': {
        await this.start();
        const stats = await this.db.getQueueStats();
        return {
          ok: true,
          config: { ...this.config },
          state: { ...this.state },
          stats,
        };
      }

      case 'RESUME': {
        await this.resume();
        const stats = await this.db.getQueueStats();
        return {
          ok: true,
          config: { ...this.config },
          state: { ...this.state },
          stats,
        };
      }

      case 'PAUSE': {
        await this.pause('用户已暂停');
        const stats = await this.db.getQueueStats();
        return {
          ok: true,
          config: { ...this.config },
          state: { ...this.state },
          stats,
        };
      }

      case 'RETRY_FAILED': {
        const retried = await this.db.retryFailedPapers(this.config.targetMode);
        this.db.emitSyncEvent('DB_CHANGED');
        const stats = await this.db.getQueueStats();
        return {
          ok: true,
          retried,
          config: { ...this.config },
          state: { ...this.state },
          stats,
        };
      }

      case 'FOCUS_WORKER_WINDOW': {
        const focused = await this.focusWorkerWindow();
        const stats = await this.db.getQueueStats();
        return {
          ok: focused,
          config: { ...this.config },
          state: { ...this.state },
          stats,
        };
      }

      case 'UPDATE_CONFIG': {
        const prevMode = this.config.targetMode;
        this.config = normalizeConfig(this.config, configPatch);
        await this.persistConfig();
        let stats: QueueStats;
        if (this.config.targetMode !== prevMode) {
          stats = await this.db.recomputeAllStatuses(this.config.targetMode);
          this.db.emitSyncEvent('DB_CHANGED');
        } else {
          stats = await this.db.getQueueStats();
        }
        this.db.emitSyncEvent('STATE_CHANGED');
        return {
          ok: true,
          config: { ...this.config },
          state: { ...this.state },
          stats,
        };
      }

      case 'RECOMPUTE_ALL_STATUS': {
        const stats = await this.db.recomputeAllStatuses(this.config.targetMode);
        this.db.emitSyncEvent('DB_CHANGED');
        return {
          ok: true,
          config: { ...this.config },
          state: { ...this.state },
          stats,
        };
      }

      case 'START_DOWNLOAD': {
        await this.startDownload();
        const stats = await this.db.getQueueStats();
        return {
          ok: true,
          config: { ...this.config },
          state: { ...this.state },
          stats,
        };
      }

      case 'RESUME_DOWNLOAD': {
        await this.resumeDownload();
        const stats = await this.db.getQueueStats();
        return {
          ok: true,
          config: { ...this.config },
          state: { ...this.state },
          stats,
        };
      }

      case 'RETRY_FAILED_DOWNLOADS': {
        const retried = await this.db.retryFailedDownloadTasks();
        this.db.emitSyncEvent('DB_CHANGED');
        const stats = await this.db.getQueueStats();
        return {
          ok: true,
          retried,
          config: { ...this.config },
          state: { ...this.state },
          stats,
        };
      }
    }
  }

  public async start(): Promise<void> {
    await this.init();
    if (this.isLoopRunning || this.isStarting) {
      return;
    }

    this.isStarting = true;
    try {
      await this.db.resetStuckFetchingToPending(this.config.targetMode);
      const next = await this.db.getNextPendingPaper(this.config.targetMode);
      if (!next) {
        this.state = {
          ...this.state,
          phase: 'IDLE',
          currentUid: null,
          currentTitle: null,
          nextFetchAt: null,
          statusMessage: '暂无待采集文献',
        };
        await this.persistState();
        await this.clearWatchdog();
        return;
      }

      const processedInSession =
        this.state.phase === 'IDLE' ? 0 : this.state.processedInSession;

      this.state = {
        ...this.state,
        phase: 'RUNNING',
        activeJob: 'crawl',
        processedInSession,
        nextFetchAt: null,
        statusMessage: '开始采集',
      };
      await this.persistState();
      this.launchLoop();
    } finally {
      this.isStarting = false;
    }
  }

  private async notifyCaptchaRequired(paperTitle?: string): Promise<void> {
    if (!this.chrome.notifications) {
      return;
    }
    try {
      const iconUrl =
        this.chrome.runtime.getURL?.('icons/icon-128.png') ??
        'icons/icon-128.png';
      const actionVerb =
        this.state.activeJob === 'download' ? '下载 PDF' : '采集';
      const detailText = paperTitle
        ? `正在${actionVerb}《${paperTitle.slice(0, 26)}》时触发知网验证，请完成滑块/弹窗验证后继续。点击此通知可直接前置验证窗口。`
        : `${actionVerb}已暂停：请完成知网滑块/弹窗验证后继续。点击此通知可直接前置验证窗口。`;
      await this.chrome.notifications.create(CAPTCHA_NOTIFICATION_ID, {
        type: 'basic',
        iconUrl,
        title: '知网文献采集器 — 需要安全验证',
        message: detailText,
        priority: 2,
        requireInteraction: true,
      });
    } catch {
      // Ignore notification permission/OS errors gracefully
    }
  }

  private async clearCaptchaNotification(): Promise<void> {
    if (!this.chrome.notifications) {
      return;
    }
    try {
      await this.chrome.notifications.clear(CAPTCHA_NOTIFICATION_ID);
    } catch {
      // Ignore notification clear errors
    }
  }

  public async resume(): Promise<void> {
    await this.init();
    if (this.state.activeJob === 'download') {
      await this.resumeDownload();
      return;
    }
    await this.clearCaptchaNotification();
    if (this.isLoopRunning || this.isStarting) {
      return;
    }

    this.isStarting = true;
    try {
      await this.db.resetStuckFetchingToPending(this.config.targetMode);
      const next = await this.db.getNextPendingPaper(this.config.targetMode);
      if (!next) {
        this.state = {
          ...this.state,
          phase: 'IDLE',
          activeJob: 'none',
          currentUid: null,
          currentTitle: null,
          nextFetchAt: null,
          statusMessage: '采集完成',
        };
        await this.persistState();
        await this.clearWatchdog();
        return;
      }

      const processedInSession =
        this.state.phase === 'IDLE' ? 0 : this.state.processedInSession;

      this.state = {
        ...this.state,
        phase: 'RUNNING',
        activeJob: 'crawl',
        processedInSession,
        nextFetchAt: null,
        statusMessage: '继续采集',
      };
      await this.persistState();
      this.launchLoop();
    } finally {
      this.isStarting = false;
    }
  }

  public async startDownload(): Promise<void> {
    await this.init();
    if (this.isLoopRunning || this.isStarting) {
      return;
    }

    this.isStarting = true;
    try {
      const next = await this.db.getNextPendingDownloadTask();
      if (!next) {
        this.state = {
          ...this.state,
          phase: 'IDLE',
          activeJob: 'none',
          currentUid: null,
          currentTitle: null,
          nextFetchAt: null,
          statusMessage: '暂无待下载文献',
        };
        await this.persistState();
        await this.clearWatchdog();
        return;
      }

      const processedInSession =
        this.state.phase === 'IDLE' || this.state.activeJob !== 'download'
          ? 0
          : this.state.processedInSession;

      this.state = {
        ...this.state,
        phase: 'RUNNING',
        activeJob: 'download',
        processedInSession,
        nextFetchAt: null,
        statusMessage: '开始批量下载 PDF',
      };
      await this.persistState();
      this.launchDownloadLoop();
    } finally {
      this.isStarting = false;
    }
  }

  public async resumeDownload(): Promise<void> {
    await this.init();
    await this.clearCaptchaNotification();
    if (this.isLoopRunning || this.isStarting) {
      return;
    }

    this.isStarting = true;
    try {
      const next = await this.db.getNextPendingDownloadTask();
      if (!next) {
        this.state = {
          ...this.state,
          phase: 'IDLE',
          activeJob: 'none',
          currentUid: null,
          currentTitle: null,
          nextFetchAt: null,
          statusMessage: 'PDF 下载完成',
        };
        await this.persistState();
        await this.clearWatchdog();
        return;
      }

      this.state = {
        ...this.state,
        phase: 'RUNNING',
        activeJob: 'download',
        nextFetchAt: null,
        statusMessage: '继续下载 PDF',
      };
      await this.persistState();
      this.launchDownloadLoop();
    } finally {
      this.isStarting = false;
    }
  }

  public async pause(reason = '用户已暂停'): Promise<void> {
    await this.init();
    await this.clearCaptchaNotification();
    this.loopGeneration += 1;
    this.isLoopRunning = false;
    this.state = {
      ...this.state,
      phase: 'PAUSED_USER',
      currentUid: null,
      currentTitle: null,
      nextFetchAt: null,
      statusMessage: reason,
    };
    this.activeAbortController?.abort();
    this.activeAbortController = null;
    await this.clearWatchdog();
    await this.db.resetStuckFetchingToPending();
    await this.persistState();
  }

  public async focusWorkerWindow(): Promise<boolean> {
    if (this.state.workerWindowId === null) {
      return false;
    }
    try {
      await this.chrome.windows.update(this.state.workerWindowId, {
        focused: true,
      });
      return true;
    } catch {
      this.state = {
        ...this.state,
        workerWindowId: null,
        workerTabId: null,
      };
      await this.persistState();
      return false;
    }
  }

  private async ensureWorkerTabAlive(): Promise<{
    windowId: number;
    tabId: number;
  }> {
    if (this.state.workerTabId !== null) {
      try {
        const existingTab = await this.chrome.tabs.get(this.state.workerTabId);
        if (existingTab && typeof existingTab.id === 'number') {
          const windowId =
            typeof existingTab.windowId === 'number'
              ? existingTab.windowId
              : this.state.workerWindowId ?? -1;
          if (
            this.state.workerWindowId !== windowId ||
            this.state.workerTabId !== existingTab.id
          ) {
            this.state = {
              ...this.state,
              workerWindowId: windowId,
              workerTabId: existingTab.id,
            };
            await this.persistState(false);
          }
          return { windowId, tabId: existingTab.id };
        }
      } catch {
        // Tab was closed externally; fall through to create a new worker window
      }
    }

    const win = await this.chrome.windows.create({
      url: 'about:blank',
      type: 'normal',
      width: WORKER_WINDOW_WIDTH,
      height: WORKER_WINDOW_HEIGHT,
      focused: false,
    });

    const windowId = win?.id;
    const tabId = win?.tabs?.[0]?.id;
    if (typeof windowId !== 'number' || typeof tabId !== 'number') {
      throw new Error('无法创建后台采集窗口');
    }

    this.state = {
      ...this.state,
      workerWindowId: windowId,
      workerTabId: tabId,
    };
    await this.persistState();
    return { windowId, tabId };
  }

  public async ensureWorkerTab(
    initialUrl: string,
  ): Promise<{ windowId: number; tabId: number }> {
    const { windowId, tabId } = await this.ensureWorkerTabAlive();
    if (initialUrl && initialUrl !== 'about:blank') {
      await this.chrome.tabs.update(tabId, { url: initialUrl });
    }
    return { windowId, tabId };
  }

  private waitForTabComplete(
    tabId: number,
    targetUrl: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): { promise: Promise<string>; cancel: () => void } {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onUpdatedRef:
      | ((
          updatedTabId: number,
          changeInfo: ChromeTabChangeInfoLike,
          tab: ChromeTabLike,
        ) => void)
      | null = null;
    let onRemovedRef: ((removedTabId: number) => void) | null = null;
    let onAbortRef: (() => void) | null = null;
    let rejectFn: ((err: Error) => void) | null = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (onUpdatedRef) {
        this.chrome.tabs.onUpdated.removeListener(onUpdatedRef);
        onUpdatedRef = null;
      }
      if (onRemovedRef) {
        this.chrome.tabs.onRemoved.removeListener?.(onRemovedRef);
        onRemovedRef = null;
      }
      if (onAbortRef) {
        signal.removeEventListener('abort', onAbortRef);
        onAbortRef = null;
      }
    };

    const promise = new Promise<string>((resolve, reject) => {
      rejectFn = reject;
      if (signal.aborted) {
        settled = true;
        reject(createAbortError());
        return;
      }

      onUpdatedRef = (updatedTabId, changeInfo, tab) => {
        if (settled) return;
        if (updatedTabId !== tabId) return;
        if (changeInfo.status !== 'complete') return;

        const currentUrl = tab?.url ?? changeInfo.url ?? '';
        if (
          targetUrl !== 'about:blank' &&
          (currentUrl === 'about:blank' || currentUrl === 'chrome://newtab/')
        ) {
          return;
        }

        settled = true;
        cleanup();
        resolve(currentUrl);
      };

      onRemovedRef = (removedTabId) => {
        if (settled) return;
        if (removedTabId !== tabId) return;
        settled = true;
        cleanup();
        reject(createAbortError('Worker tab closed during navigation'));
      };

      onAbortRef = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(createAbortError());
      };

      this.chrome.tabs.onUpdated.addListener(onUpdatedRef);
      this.chrome.tabs.onRemoved.addListener(onRemovedRef);
      signal.addEventListener('abort', onAbortRef, { once: true });

      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new Error(`页面加载超时 (${Math.round(timeoutMs / 1000)}s)`),
        );
      }, timeoutMs);
    });

    const cancel = () => {
      if (settled) return;
      settled = true;
      cleanup();
      promise.catch(() => {});
      rejectFn?.(createAbortError());
    };

    return { promise, cancel };
  }

  private async navigateAndWait(
    url: string,
    signal: AbortSignal,
  ): Promise<{ windowId: number; tabId: number; finalUrl: string }> {
    if (signal.aborted) {
      throw createAbortError();
    }

    const { windowId, tabId } = await this.ensureWorkerTabAlive();
    if (signal.aborted) {
      throw createAbortError();
    }

    const waiter = this.waitForTabComplete(
      tabId,
      url,
      this.tabLoadTimeoutMs,
      signal,
    );

    try {
      await this.chrome.tabs.update(tabId, { url });
    } catch (err) {
      waiter.cancel();
      throw err;
    }

    const finalUrl = await waiter.promise;
    return { windowId, tabId, finalUrl };
  }

  private async sendMessageWithRetry<T>(
    tabId: number,
    message: ExtRequest,
    signal: AbortSignal,
  ): Promise<T | { outcome: 'CAPTCHA_REQUIRED'; currentUrl: string }> {
    let lastError: unknown = null;
    const maxAttempts = 1 + Math.max(0, this.messageRetryAttempts);

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (signal.aborted) {
        throw createAbortError();
      }

      try {
        const res = await this.chrome.tabs.sendMessage(tabId, message);
        if (res !== undefined && res !== null) {
          return res as T;
        }
        lastError = new Error('Content script returned empty response');
      } catch (err) {
        lastError = err;
      }

      if (signal.aborted) {
        throw createAbortError();
      }

      try {
        const currentTab = await this.chrome.tabs.get(tabId);
        if (isCaptchaUrl(currentTab.url)) {
          return {
            outcome: 'CAPTCHA_REQUIRED',
            currentUrl: currentTab.url ?? '',
          };
        }
      } catch {
        // Tab might have been closed
        if (signal.aborted) {
          throw createAbortError();
        }
      }

      if (attempt < maxAttempts - 1) {
        await this.sleepFn(this.messageRetryDelayMs, signal);
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error(String(lastError ?? 'Content script message failed'));
  }

  private async attemptDetailHarvestAtUrl(
    url: string,
    uid: string,
    needReferences: boolean,
    signal: AbortSignal,
  ): Promise<HarvestOutcome> {
    const { tabId, finalUrl } = await this.navigateAndWait(url, signal);
    if (isCaptchaUrl(finalUrl)) {
      return { outcome: 'CAPTCHA_REQUIRED', currentUrl: finalUrl };
    }

    const raw = await this.sendMessageWithRetry<HarvestOutcome>(
      tabId,
      { type: 'HARVEST_DETAIL', uid, needReferences },
      signal,
    );

    if (!isHarvestOutcome(raw)) {
      return { outcome: 'PARSE_ERROR', reason: '详情页采集脚本返回异常格式' };
    }
    return raw;
  }

  public async harvestSinglePaper(
    paper: PaperRecord,
    signal: AbortSignal,
  ): Promise<HarvestOutcome> {
    const detailUrl = paper.detailUrl.trim();
    const cnkiFilename = paper.cnkiFilename.trim();
    const cnkiDbcode = paper.cnkiDbcode.trim();
    const cnkiDbname = paper.cnkiDbname.trim();
    const needReferences =
      this.config.targetMode === 'full' && paper.references === null;

    // Level 1: Direct detailUrl
    if (detailUrl) {
      const level1 = await this.attemptDetailHarvestAtUrl(
        detailUrl,
        paper.uid,
        needReferences,
        signal,
      );
      if (level1.outcome !== 'EXPIRED_OR_INVALID_URL') {
        return level1;
      }
    }

    // Level 2: Permanent KCMS detail URL (auto-heals expired v= signature)
    if (cnkiFilename && cnkiDbcode) {
      const level2Url = buildKcmsPermanentUrl(
        cnkiDbcode,
        cnkiDbname,
        cnkiFilename,
      );
      const level2 = await this.attemptDetailHarvestAtUrl(
        level2Url,
        paper.uid,
        needReferences,
        signal,
      );
      if (level2.outcome !== 'EXPIRED_OR_INVALID_URL') {
        return level2;
      }
    }

    // Level 3: Title-based CNKI search fallback for external imports / dead links
    const title = paper.title.trim();
    if (!title) {
      return {
        outcome: 'PARSE_ERROR',
        reason: '文献缺少题名，无法执行知网检索回退',
      };
    }

    const searchUrl = buildCnkiTitleSearchUrl(title);
    const { tabId, finalUrl } = await this.navigateAndWait(searchUrl, signal);
    if (isCaptchaUrl(finalUrl)) {
      return { outcome: 'CAPTCHA_REQUIRED', currentUrl: finalUrl };
    }

    const lookupRaw = await this.sendMessageWithRetry<TitleSearchLookupOutcome>(
      tabId,
      { type: 'FIND_TITLE_MATCH_IN_SEARCH', targetTitle: title },
      signal,
    );

    if (!isTitleLookupOutcome(lookupRaw)) {
      return {
        outcome: 'PARSE_ERROR',
        reason: '知网检索页未返回有效匹配结果',
      };
    }

    if (lookupRaw.outcome === 'CAPTCHA_REQUIRED') {
      return {
        outcome: 'CAPTCHA_REQUIRED',
        currentUrl: lookupRaw.currentUrl,
      };
    }

    if (lookupRaw.outcome === 'NOT_FOUND') {
      return {
        outcome: 'PARSE_ERROR',
        reason: NOT_FOUND_ERROR_MESSAGE,
      };
    }

    const foundRow = lookupRaw.row;
    const foundDetailUrl = foundRow.detailUrl.trim();
    if (foundDetailUrl) {
      return this.attemptDetailHarvestAtUrl(
        foundDetailUrl,
        paper.uid,
        needReferences,
        signal,
      );
    }

    if (foundRow.cnkiFilename.trim() && foundRow.cnkiDbcode.trim()) {
      const fallbackUrl = buildKcmsPermanentUrl(
        foundRow.cnkiDbcode.trim(),
        foundRow.cnkiDbname.trim(),
        foundRow.cnkiFilename.trim(),
      );
      return this.attemptDetailHarvestAtUrl(
        fallbackUrl,
        paper.uid,
        needReferences,
        signal,
      );
    }

    return {
      outcome: 'PARSE_ERROR',
      reason: NOT_FOUND_ERROR_MESSAGE,
    };
  }

  private randomInt(min: number, max: number): number {
    const low = Math.max(0, Math.floor(Math.min(min, max)));
    const high = Math.max(low, Math.floor(Math.max(min, max)));
    if (high === low) return low;
    const r = Math.min(0.999999999999, Math.max(0, this.randomFn()));
    return low + Math.floor(r * (high - low + 1));
  }

  private launchLoop(): void {
    if (this.isLoopRunning) {
      return;
    }
    this.isLoopRunning = true;
    const gen = ++this.loopGeneration;
    const controller = new AbortController();
    this.activeAbortController = controller;

    const myPromise = this.runLoop(controller, gen).finally(() => {
      if (this.loopPromise === myPromise) {
        this.loopPromise = null;
      }
    });
    this.loopPromise = myPromise;
  }

  private async runLoop(
    controller: AbortController,
    gen: number,
  ): Promise<void> {
    const { signal } = controller;
    let shouldFocusForCaptcha = false;
    let captchaPaperTitle: string | undefined;

    const isStale = () => signal.aborted || this.loopGeneration !== gen;

    try {
      while (!isStale()) {
        if (this.state.phase !== 'RUNNING' && this.state.phase !== 'COOLDOWN') {
          break;
        }

        const paper = await this.db.getNextPendingPaper(this.config.targetMode);
        if (isStale()) {
          break;
        }

        if (!paper) {
          this.state = {
            ...this.state,
            phase: 'IDLE',
            currentUid: null,
            currentTitle: null,
            nextFetchAt: null,
            statusMessage: '采集完成',
          };
          await this.persistState();
          await this.clearWatchdog();
          break;
        }

        this.state = {
          ...this.state,
          phase: 'RUNNING',
          currentUid: paper.uid,
          currentTitle: paper.title,
          nextFetchAt: null,
          statusMessage: `正在采集: ${paper.title}`,
        };
        await this.persistState();
        if (isStale()) {
          break;
        }
        await this.scheduleWatchdog();

        // Fetching does NOT mutate paper.status in IndexedDB;
        // active progress is tracked via runtimeState.currentUid so a 'partial'
        // paper stays in '部分完成' and only transitions when data completeness changes.
        let outcome: HarvestOutcome;
        try {
          outcome = await this.harvestSinglePaper(paper, signal);
        } catch (err) {
          if (isAbortError(err) || isStale()) {
            if (this.loopGeneration === gen) {
              await this.db.resetStuckFetchingToPending(this.config.targetMode);
            }
            break;
          }

          // Check if the worker tab was closed or landed on CAPTCHA before marking failed
          if (this.state.workerTabId !== null) {
            try {
              const tab = await this.chrome.tabs.get(this.state.workerTabId);
              if (isStale()) {
                break;
              }
              if (isCaptchaUrl(tab.url)) {
                outcome = {
                  outcome: 'CAPTCHA_REQUIRED',
                  currentUrl: tab.url ?? '',
                };
              } else {
                outcome = {
                  outcome: 'PARSE_ERROR',
                  reason: err instanceof Error ? err.message : String(err),
                };
              }
            } catch {
              if (!isStale()) {
                await this.handleWorkerSurfaceClosed('采集标签页已关闭，已暂停');
              }
              break;
            }
          } else {
            outcome = {
              outcome: 'PARSE_ERROR',
              reason: err instanceof Error ? err.message : String(err),
            };
          }
        }

        if (isStale()) {
          if (this.loopGeneration === gen) {
            await this.db.resetStuckFetchingToPending(this.config.targetMode);
          }
          break;
        }

        if (outcome.outcome === 'CAPTCHA_REQUIRED') {
          // NEVER mark failed and NEVER skip current paper!
          await this.db.resetStuckFetchingToPending(this.config.targetMode);
          if (isStale()) {
            break;
          }
          this.state = {
            ...this.state,
            phase: 'PAUSED_CAPTCHA',
            currentUid: null,
            currentTitle: null,
            nextFetchAt: null,
            statusMessage: CAPTCHA_PAUSE_MESSAGE,
          };
          await this.persistState();
          await this.clearWatchdog();
          shouldFocusForCaptcha = true;
          captchaPaperTitle = paper.title;
          break;
        }

        if (outcome.outcome === 'SUCCESS') {
          await this.db.applyHarvestSuccess(
            paper.uid,
            outcome.detail,
            this.config.targetMode,
          );
        } else {
          await this.db.applyHarvestFailure(paper.uid, outcome.reason);
        }

        if (isStale()) {
          break;
        }

        const nextDaily = this.incrementDailyFetchCount();
        this.state = {
          ...this.state,
          processedInSession: this.state.processedInSession + 1,
          dailyFetchDate: nextDaily.dailyFetchDate,
          dailyFetchCount: nextDaily.dailyFetchCount,
        };

        const nextPaper = await this.db.getNextPendingPaper(
          this.config.targetMode,
        );
        if (isStale()) {
          break;
        }

        if (!nextPaper) {
          this.state = {
            ...this.state,
            phase: 'IDLE',
            currentUid: null,
            currentTitle: null,
            nextFetchAt: null,
            statusMessage: '采集完成',
          };
          await this.persistState();
          await this.clearWatchdog();
          break;
        }

        const isBatchCooldown =
          this.config.batchCooldownEvery > 0 &&
          this.state.processedInSession % this.config.batchCooldownEvery === 0;

        const delayMs = isBatchCooldown
          ? this.config.batchCooldownMs
          : this.randomInt(this.config.minDelayMs, this.config.maxDelayMs);

        this.state = {
          ...this.state,
          phase: 'COOLDOWN',
          currentUid: null,
          currentTitle: null,
          nextFetchAt: this.nowFn() + delayMs,
          statusMessage: isBatchCooldown
            ? `批次小憩中（${Math.round(delayMs / 1000)} 秒）`
            : `等待限速间隔（${(delayMs / 1000).toFixed(1)} 秒）`,
        };
        await this.persistState();
        await this.scheduleWatchdog();

        try {
          await this.sleepFn(delayMs, signal);
        } catch (err) {
          if (isAbortError(err) || isStale()) {
            break;
          }
          throw err;
        }
      }
    } finally {
      if (this.loopGeneration === gen) {
        if (this.activeAbortController === controller) {
          this.activeAbortController = null;
        }
        this.isLoopRunning = false;
      }
    }

    if (shouldFocusForCaptcha && this.loopGeneration === gen) {
      await this.notifyCaptchaRequired(captchaPaperTitle);
      await this.focusWorkerWindow();
    }
  }

  // ==========================================================================
  // PDF Batch Downloader Loop & chrome.downloads Confirmation
  // ==========================================================================

  private createPdfDownloadWaiter(
    workerTabId: number,
    signal: AbortSignal,
  ): {
    promise: Promise<
      | { status: 'completed'; filename: string }
      | { status: 'captcha'; captchaWindowId?: number }
      | { status: 'failed'; reason: string }
    >;
    cancel: () => void;
  } {
    let settled = false;
    let trackedDownloadId: number | null = null;
    let trackedFilename = '';
    let startTimer: ReturnType<typeof setTimeout> | null = null;
    let completeTimer: ReturnType<typeof setTimeout> | null = null;
    let onCreatedRef: ((item: ChromeDownloadItemLike) => void) | null = null;
    let onChangedRef: ((delta: ChromeDownloadDeltaLike) => void) | null = null;
    let onTabUpdatedRef:
      | ((
          tabId: number,
          changeInfo: ChromeTabChangeInfoLike,
          tab: ChromeTabLike,
        ) => void)
      | null = null;
    let onAbortRef: (() => void) | null = null;
    let resolveFn:
      | ((
          res:
            | { status: 'completed'; filename: string }
            | { status: 'captcha'; captchaWindowId?: number }
            | { status: 'failed'; reason: string },
        ) => void)
      | null = null;

    const cleanup = () => {
      if (startTimer !== null) {
        clearTimeout(startTimer);
        startTimer = null;
      }
      if (completeTimer !== null) {
        clearTimeout(completeTimer);
        completeTimer = null;
      }
      if (onCreatedRef) {
        this.chrome.downloads?.onCreated.removeListener?.(onCreatedRef);
        onCreatedRef = null;
      }
      if (onChangedRef) {
        this.chrome.downloads?.onChanged.removeListener?.(onChangedRef);
        onChangedRef = null;
      }
      if (onTabUpdatedRef) {
        this.chrome.tabs.onUpdated.removeListener(onTabUpdatedRef);
        onTabUpdatedRef = null;
      }
      if (onAbortRef) {
        signal.removeEventListener('abort', onAbortRef);
        onAbortRef = null;
      }
    };

    const finish = (
      res:
        | { status: 'completed'; filename: string }
        | { status: 'captcha'; captchaWindowId?: number }
        | { status: 'failed'; reason: string },
    ) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveFn?.(res);
    };

    const promise = new Promise<
      | { status: 'completed'; filename: string }
      | { status: 'captcha'; captchaWindowId?: number }
      | { status: 'failed'; reason: string }
    >((resolve) => {
      resolveFn = resolve;

      if (!this.chrome.downloads) {
        finish({
          status: 'failed',
          reason: '未获得 Chrome downloads 权限，无法确认 PDF 下载状态',
        });
        return;
      }

      onCreatedRef = (item: ChromeDownloadItemLike) => {
        if (settled || trackedDownloadId !== null) return;
        const fname = (item.filename || '').toLowerCase();
        const mime = (item.mime || '').toLowerCase();
        const url = (item.finalUrl || item.url || '').toLowerCase();
        // Reject CAJ files explicitly
        if (fname.endsWith('.caj') || fname.endsWith('.nh') || fname.endsWith('.kdh')) {
          return;
        }
        const looksLikePdfOrCnki =
          fname.endsWith('.pdf') ||
          mime.includes('pdf') ||
          url.includes('cnki.net') ||
          url.includes('download');
        if (!looksLikePdfOrCnki) return;

        trackedDownloadId = item.id;
        trackedFilename = item.filename || '';
        if (startTimer !== null) {
          clearTimeout(startTimer);
          startTimer = null;
        }

        if (item.state === 'complete') {
          finish({ status: 'completed', filename: trackedFilename });
          return;
        }

        completeTimer = setTimeout(() => {
          finish({ status: 'failed', reason: 'PDF 文件写入超时' });
        }, this.downloadCompleteTimeoutMs);
      };

      onChangedRef = (delta: ChromeDownloadDeltaLike) => {
        if (settled || trackedDownloadId === null || delta.id !== trackedDownloadId) {
          return;
        }
        if (delta.filename?.current) {
          trackedFilename = delta.filename.current;
        }
        if (delta.state?.current === 'complete') {
          finish({ status: 'completed', filename: trackedFilename });
        } else if (delta.state?.current === 'interrupted') {
          finish({
            status: 'failed',
            reason: `PDF 下载中断${delta.error?.current ? ` (${delta.error.current})` : ''}`,
          });
        }
      };

      // Catch CNKI target="_blank" download popup redirecting to /verify/ or captcha!
      onTabUpdatedRef = (tabId, changeInfo, tab) => {
        if (settled || trackedDownloadId !== null) return;
        const url = tab?.url ?? changeInfo.url ?? '';
        if (isCaptchaUrl(url)) {
          const capWin =
            tabId === workerTabId
              ? (this.state.workerWindowId ?? tab?.windowId)
              : (tab?.windowId ?? this.state.workerWindowId ?? undefined);
          finish({ status: 'captcha', captchaWindowId: capWin });
        }
      };

      onAbortRef = () => {
        finish({ status: 'failed', reason: '任务已中止' });
      };

      this.chrome.downloads.onCreated.addListener(onCreatedRef);
      this.chrome.downloads.onChanged.addListener(onChangedRef);
      this.chrome.tabs.onUpdated.addListener(onTabUpdatedRef);
      signal.addEventListener('abort', onAbortRef, { once: true });

      startTimer = setTimeout(() => {
        if (trackedDownloadId === null) {
          finish({
            status: 'failed',
            reason: '点击 PDF 下载后未检测到文件下载（可能无全文权限或被知网拦截）',
          });
        }
      }, this.downloadStartTimeoutMs);
    });

    return {
      promise,
      cancel: () => {
        if (settled) return;
        settled = true;
        cleanup();
      },
    };
  }

  private async attemptPdfDownloadAtUrl(
    url: string,
    task: DownloadTaskRecord,
    signal: AbortSignal,
  ): Promise<
    | { outcome: 'DONE'; downloadedFile: string; meta?: { cnkiFilename: string; cnkiDbcode: string; cnkiDbname: string; detailUrl: string } }
    | { outcome: 'CAPTCHA_REQUIRED'; captchaWindowId?: number }
    | { outcome: 'EXPIRED_OR_INVALID_URL'; reason: string }
    | { outcome: 'FAILED'; reason: string }
  > {
    const { tabId, finalUrl } = await this.navigateAndWait(url, signal);
    if (isCaptchaUrl(finalUrl)) {
      return { outcome: 'CAPTCHA_REQUIRED' };
    }

    const dlWaiter = this.createPdfDownloadWaiter(tabId, signal);
    let raw: unknown;
    try {
      raw = await this.sendMessageWithRetry<PdfDownloadTriggerOutcome>(
        tabId,
        { type: 'TRIGGER_PDF_DOWNLOAD', taskId: task.id, targetTitle: task.title },
        signal,
      );
    } catch (err) {
      dlWaiter.cancel();
      throw err;
    }

    if (!isPdfTriggerOutcome(raw)) {
      dlWaiter.cancel();
      return { outcome: 'FAILED', reason: '详情页下载脚本返回异常格式' };
    }

    if (raw.outcome === 'CAPTCHA_REQUIRED') {
      dlWaiter.cancel();
      return { outcome: 'CAPTCHA_REQUIRED' };
    }

    if (raw.outcome === 'EXPIRED_OR_INVALID_URL') {
      dlWaiter.cancel();
      return { outcome: 'EXPIRED_OR_INVALID_URL', reason: raw.reason };
    }

    if (raw.outcome === 'PARSE_ERROR') {
      dlWaiter.cancel();
      return { outcome: 'FAILED', reason: raw.reason };
    }

    // Backfill permanent title_index whenever detail page resolves locator triple
    if (raw.meta && (raw.meta.cnkiFilename || raw.meta.detailUrl)) {
      await this.db.upsertTitleIndexEntries(
        [
          {
            title: raw.meta.title || task.title,
            cnkiFilename: raw.meta.cnkiFilename,
            cnkiDbcode: raw.meta.cnkiDbcode,
            cnkiDbname: raw.meta.cnkiDbname,
            lastDetailUrl: raw.meta.detailUrl,
          },
        ],
        false,
      );
    }

    if (raw.outcome === 'NO_PDF') {
      dlWaiter.cancel();
      return { outcome: 'FAILED', reason: raw.reason };
    }

    // PDF button was clicked -> wait for chrome.downloads confirmation or CAPTCHA tab
    const dlResult = await dlWaiter.promise;
    if (dlResult.status === 'completed') {
      return {
        outcome: 'DONE',
        downloadedFile: dlResult.filename,
        meta: raw.meta,
      };
    }
    if (dlResult.status === 'captcha') {
      return {
        outcome: 'CAPTCHA_REQUIRED',
        captchaWindowId: dlResult.captchaWindowId,
      };
    }
    return { outcome: 'FAILED', reason: dlResult.reason };
  }

  public async executeSingleDownloadTask(
    task: DownloadTaskRecord,
    signal: AbortSignal,
  ): Promise<
    | { outcome: 'DONE'; downloadedFile: string; cnkiFilename: string; cnkiDbcode: string; cnkiDbname: string; detailUrl: string; fromIndex: boolean }
    | { outcome: 'CAPTCHA_REQUIRED'; captchaWindowId?: number }
    | { outcome: 'NOT_FOUND'; reason: string }
    | { outcome: 'FAILED'; reason: string }
  > {
    let detailUrl = task.detailUrl.trim();
    let cnkiFilename = task.cnkiFilename.trim();
    let cnkiDbcode = task.cnkiDbcode.trim();
    let cnkiDbname = task.cnkiDbname.trim();
    let fromIndex = task.fromIndex;

    // 0. Always consult permanent shared title_index if task doesn't have a locator yet
    if (!detailUrl && !cnkiFilename) {
      const hit = await this.db.lookupTitleIndex(task.title);
      if (hit) {
        detailUrl = hit.lastDetailUrl.trim();
        cnkiFilename = hit.cnkiFilename.trim();
        cnkiDbcode = hit.cnkiDbcode.trim();
        cnkiDbname = hit.cnkiDbname.trim();
        fromIndex = true;
      }
    }

    // Level 1: Direct cached detailUrl
    if (detailUrl) {
      const res1 = await this.attemptPdfDownloadAtUrl(detailUrl, task, signal);
      if (res1.outcome === 'DONE') {
        return {
          outcome: 'DONE',
          downloadedFile: res1.downloadedFile,
          cnkiFilename: res1.meta?.cnkiFilename || cnkiFilename,
          cnkiDbcode: res1.meta?.cnkiDbcode || cnkiDbcode,
          cnkiDbname: res1.meta?.cnkiDbname || cnkiDbname,
          detailUrl: res1.meta?.detailUrl || detailUrl,
          fromIndex,
        };
      }
      if (res1.outcome !== 'EXPIRED_OR_INVALID_URL') {
        return res1;
      }
    }

    // Level 2: Permanent KCMS triple URL (auto-heals expired v= signature)
    if (cnkiFilename && cnkiDbcode) {
      const permUrl = buildKcmsPermanentUrl(cnkiDbcode, cnkiDbname, cnkiFilename);
      const res2 = await this.attemptPdfDownloadAtUrl(permUrl, task, signal);
      if (res2.outcome === 'DONE') {
        return {
          outcome: 'DONE',
          downloadedFile: res2.downloadedFile,
          cnkiFilename: res2.meta?.cnkiFilename || cnkiFilename,
          cnkiDbcode: res2.meta?.cnkiDbcode || cnkiDbcode,
          cnkiDbname: res2.meta?.cnkiDbname || cnkiDbname,
          detailUrl: res2.meta?.detailUrl || permUrl,
          fromIndex,
        };
      }
      if (res2.outcome !== 'EXPIRED_OR_INVALID_URL') {
        return res2;
      }
    }

    // Level 3: Search CNKI by title + verify match with Myers fuzzy title matcher
    const searchUrl = buildCnkiTitleSearchUrl(task.title);
    const { tabId, finalUrl } = await this.navigateAndWait(searchUrl, signal);
    if (isCaptchaUrl(finalUrl)) {
      return { outcome: 'CAPTCHA_REQUIRED' };
    }

    const lookupRaw = await this.sendMessageWithRetry<TitleSearchLookupOutcome>(
      tabId,
      { type: 'FIND_TITLE_MATCH_IN_SEARCH', targetTitle: task.title },
      signal,
    );

    if (!isTitleLookupOutcome(lookupRaw)) {
      return { outcome: 'FAILED', reason: '知网检索页未返回有效匹配结果' };
    }
    if (lookupRaw.outcome === 'CAPTCHA_REQUIRED') {
      return { outcome: 'CAPTCHA_REQUIRED' };
    }
    if (lookupRaw.outcome === 'NOT_FOUND') {
      return { outcome: 'NOT_FOUND', reason: NOT_FOUND_ERROR_MESSAGE };
    }

    const row = lookupRaw.row;
    const foundDetailUrl = row.detailUrl.trim();
    const foundFn = row.cnkiFilename.trim();
    const foundDbcode = row.cnkiDbcode.trim();
    const foundDbname = row.cnkiDbname.trim();

    // Immediately persist newly discovered title <-> locator into permanent shared title_index!
    await this.db.upsertTitleIndexEntries(
      [
        {
          title: row.title || task.title,
          cnkiFilename: foundFn,
          cnkiDbcode: foundDbcode,
          cnkiDbname: foundDbname,
          lastDetailUrl: foundDetailUrl,
        },
      ],
      false,
    );

    const targetUrl =
      foundDetailUrl ||
      (foundFn && foundDbcode
        ? buildKcmsPermanentUrl(foundDbcode, foundDbname, foundFn)
        : '');

    if (!targetUrl) {
      return { outcome: 'NOT_FOUND', reason: NOT_FOUND_ERROR_MESSAGE };
    }

    const res3 = await this.attemptPdfDownloadAtUrl(targetUrl, task, signal);
    if (res3.outcome === 'DONE') {
      return {
        outcome: 'DONE',
        downloadedFile: res3.downloadedFile,
        cnkiFilename: res3.meta?.cnkiFilename || foundFn,
        cnkiDbcode: res3.meta?.cnkiDbcode || foundDbcode,
        cnkiDbname: res3.meta?.cnkiDbname || foundDbname,
        detailUrl: res3.meta?.detailUrl || targetUrl,
        fromIndex: false,
      };
    }
    if (res3.outcome === 'EXPIRED_OR_INVALID_URL') {
      return { outcome: 'FAILED', reason: res3.reason };
    }
    return res3;
  }

  private launchDownloadLoop(): void {
    if (this.isLoopRunning) {
      return;
    }
    this.isLoopRunning = true;
    const gen = ++this.loopGeneration;
    const controller = new AbortController();
    this.activeAbortController = controller;

    const myPromise = this.runDownloadLoop(controller, gen).finally(() => {
      if (this.loopPromise === myPromise) {
        this.loopPromise = null;
      }
    });
    this.loopPromise = myPromise;
  }

  private async runDownloadLoop(
    controller: AbortController,
    gen: number,
  ): Promise<void> {
    const { signal } = controller;
    let shouldFocusForCaptcha = false;
    let captchaTitle: string | undefined;
    let captchaWindowId: number | undefined;

    const isStale = () => signal.aborted || this.loopGeneration !== gen;

    try {
      while (!isStale()) {
        if (this.state.phase !== 'RUNNING' && this.state.phase !== 'COOLDOWN') {
          break;
        }

        const task = await this.db.getNextPendingDownloadTask();
        if (isStale()) {
          break;
        }

        if (!task) {
          this.state = {
            ...this.state,
            phase: 'IDLE',
            activeJob: 'none',
            currentUid: null,
            currentTitle: null,
            nextFetchAt: null,
            statusMessage: 'PDF 下载完成',
          };
          await this.persistState();
          await this.clearWatchdog();
          break;
        }

        this.state = {
          ...this.state,
          phase: 'RUNNING',
          activeJob: 'download',
          currentUid: task.id,
          currentTitle: task.title,
          nextFetchAt: null,
          statusMessage: `正在下载 PDF: ${task.title}`,
        };
        await this.persistState();
        if (isStale()) {
          break;
        }
        await this.scheduleWatchdog();

        let res: Awaited<ReturnType<HarvesterCoordinator['executeSingleDownloadTask']>>;
        try {
          res = await this.executeSingleDownloadTask(task, signal);
        } catch (err) {
          if (isAbortError(err) || isStale()) {
            break;
          }
          if (this.state.workerTabId !== null) {
            try {
              const tab = await this.chrome.tabs.get(this.state.workerTabId);
              if (isStale()) break;
              if (isCaptchaUrl(tab.url)) {
                res = { outcome: 'CAPTCHA_REQUIRED' };
              } else {
                res = {
                  outcome: 'FAILED',
                  reason: err instanceof Error ? err.message : String(err),
                };
              }
            } catch {
              if (!isStale()) {
                await this.handleWorkerSurfaceClosed('下载标签页已关闭，已暂停');
              }
              break;
            }
          } else {
            res = {
              outcome: 'FAILED',
              reason: err instanceof Error ? err.message : String(err),
            };
          }
        }

        if (isStale()) {
          break;
        }

        if (res.outcome === 'CAPTCHA_REQUIRED') {
          this.state = {
            ...this.state,
            phase: 'PAUSED_CAPTCHA',
            activeJob: 'download',
            currentUid: null,
            currentTitle: null,
            nextFetchAt: null,
            statusMessage: CAPTCHA_PAUSE_MESSAGE,
          };
          await this.persistState();
          await this.clearWatchdog();
          shouldFocusForCaptcha = true;
          captchaTitle = task.title;
          captchaWindowId = res.captchaWindowId;
          break;
        }

        if (res.outcome === 'DONE') {
          await this.db.updateDownloadTaskResult(task.id, {
            status: 'done',
            downloadedFile: res.downloadedFile,
            cnkiFilename: res.cnkiFilename,
            cnkiDbcode: res.cnkiDbcode,
            cnkiDbname: res.cnkiDbname,
            detailUrl: res.detailUrl,
            fromIndex: res.fromIndex,
          });
        } else if (res.outcome === 'NOT_FOUND') {
          await this.db.updateDownloadTaskResult(task.id, {
            status: 'not_found',
            errorMsg: res.reason,
          });
        } else {
          await this.db.updateDownloadTaskResult(task.id, {
            status: 'failed',
            errorMsg: res.reason,
          });
        }

        if (isStale()) {
          break;
        }

        const nextDaily = this.incrementDailyFetchCount();
        this.state = {
          ...this.state,
          processedInSession: this.state.processedInSession + 1,
          dailyFetchDate: nextDaily.dailyFetchDate,
          dailyFetchCount: nextDaily.dailyFetchCount,
        };

        const nextTask = await this.db.getNextPendingDownloadTask();
        if (isStale()) {
          break;
        }

        if (!nextTask) {
          this.state = {
            ...this.state,
            phase: 'IDLE',
            activeJob: 'none',
            currentUid: null,
            currentTitle: null,
            nextFetchAt: null,
            statusMessage: 'PDF 下载完成',
          };
          await this.persistState();
          await this.clearWatchdog();
          break;
        }

        const dlEvery = this.config.downloadBatchCooldownEvery ?? 15;
        const dlCooldownMs = this.config.downloadBatchCooldownMs ?? 25000;
        const dlMinMs = this.config.downloadMinDelayMs ?? 4000;
        const dlMaxMs = this.config.downloadMaxDelayMs ?? 8000;

        const isBatchCooldown =
          dlEvery > 0 && this.state.processedInSession % dlEvery === 0;
        const delayMs = isBatchCooldown
          ? dlCooldownMs
          : this.randomInt(dlMinMs, dlMaxMs);

        this.state = {
          ...this.state,
          phase: 'COOLDOWN',
          activeJob: 'download',
          currentUid: null,
          currentTitle: null,
          nextFetchAt: this.nowFn() + delayMs,
          statusMessage: isBatchCooldown
            ? `下载批次休眠中（${Math.round(delayMs / 1000)} 秒）`
            : `等待下载限速间隔（${(delayMs / 1000).toFixed(1)} 秒）`,
        };
        await this.persistState();
        await this.scheduleWatchdog();

        try {
          await this.sleepFn(delayMs, signal);
        } catch (err) {
          if (isAbortError(err) || isStale()) {
            break;
          }
          throw err;
        }
      }
    } finally {
      if (this.loopGeneration === gen) {
        if (this.activeAbortController === controller) {
          this.activeAbortController = null;
        }
        this.isLoopRunning = false;
      }
    }

    if (shouldFocusForCaptcha && this.loopGeneration === gen) {
      await this.notifyCaptchaRequired(captchaTitle);
      if (captchaWindowId !== undefined) {
        try {
          await this.chrome.windows.update(captchaWindowId, { focused: true });
        } catch {
          await this.focusWorkerWindow();
        }
      } else {
        await this.focusWorkerWindow();
      }
    }
  }
}

export function createRealChromeApi(): ChromeApi {
  const globalChrome = chrome as typeof chrome & {
    sidePanel?: ChromeSidePanelLike;
    notifications?: ChromeNotificationsLike;
  };

  return {
    storage: {
      local: {
        get: (keys) => globalChrome.storage.local.get(keys),
        set: (items) => globalChrome.storage.local.set(items),
      },
    },
    windows: {
      create: (createData) => globalChrome.windows.create(createData),
      update: (windowId, updateInfo) =>
        globalChrome.windows.update(windowId, updateInfo),
      onRemoved: globalChrome.windows.onRemoved,
    },
    tabs: {
      get: (tabId) => globalChrome.tabs.get(tabId),
      update: (tabId, updateProperties) =>
        globalChrome.tabs.update(tabId, updateProperties),
      sendMessage: (tabId, message) =>
        globalChrome.tabs.sendMessage(tabId, message),
      onUpdated: globalChrome.tabs.onUpdated,
      onRemoved: globalChrome.tabs.onRemoved,
    },
    alarms: {
      create: (name, alarmInfo) => globalChrome.alarms.create(name, alarmInfo),
      clear: (name) => globalChrome.alarms.clear(name),
      onAlarm: globalChrome.alarms.onAlarm,
    },
    runtime: {
      getURL: (path: string) => globalChrome.runtime.getURL(path),
      onMessage: globalChrome.runtime.onMessage,
      onConnect: globalChrome.runtime.onConnect,
      onInstalled: globalChrome.runtime.onInstalled,
      onStartup: globalChrome.runtime.onStartup,
    },
    sidePanel: globalChrome.sidePanel,
    notifications: globalChrome.notifications
      ? {
          create: (id, opts) =>
            new Promise((resolve) => {
              globalChrome.notifications!.create(id, opts);
              resolve(id);
            }),
          clear: (id) =>
            new Promise((resolve) => {
              globalChrome.notifications!.clear(id);
              resolve(true);
            }),
          onClicked: globalChrome.notifications.onClicked,
        }
      : undefined,
    downloads: (globalChrome as typeof globalChrome & { downloads?: ChromeDownloadsLike })
      .downloads
      ? {
          onCreated: (
            globalChrome as typeof globalChrome & { downloads: ChromeDownloadsLike }
          ).downloads.onCreated,
          onChanged: (
            globalChrome as typeof globalChrome & { downloads: ChromeDownloadsLike }
          ).downloads.onChanged,
        }
      : undefined,
  };
}

if (typeof chrome !== 'undefined' && Boolean(chrome.runtime?.id)) {
  const coordinator = new HarvesterCoordinator({
    chrome: createRealChromeApi(),
  });
  coordinator.attachListeners();
  void coordinator.init().catch(() => {});
}
