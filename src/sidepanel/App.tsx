import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import { exportPapersAs } from '../exporters/export';
import { importExternalFiles } from '../importers/index';
import { getPaperSlotSummary, type SlotState } from '../shared/normalize';
import {
  DEFAULT_CRAWLER_CONFIG,
  INITIAL_RUNTIME_STATE,
  KEEPALIVE_PORT_NAME,
  STORAGE_KEY_CONFIG,
  STORAGE_KEY_STATE,
  SYNC_CHANNEL_NAME,
  type ActiveJobKind,
  type CrawlerCommandType,
  type CrawlerConfig,
  type CrawlerPhase,
  type CrawlerRuntimeState,
  type DataSourceTag,
  type DownloadTaskRecord,
  type ExportArtifact,
  type ExtRequest,
  type ImportSummary,
  type PaperRecord,
  type QueueStats,
  type SyncBroadcastEvent,
  type TargetMode,
} from '../shared/types';
import {
  clearPapers,
  deletePaper,
  getQueueStats,
  getTitleIndexCount,
  listAllPapers,
  listDownloadTasks,
} from '../storage/db';
import { DownloadView } from './DownloadView';

type FilterTab = 'pending' | 'partial' | 'done' | 'failed';
type ClearScope = 'done' | 'all';

const FILTER_TAB_LABELS: Record<FilterTab, string> = {
  pending: '未完成',
  partial: '部分完成',
  done: '已完成',
  failed: '错误',
};

interface RateDraft {
  minDelaySec: string;
  maxDelaySec: string;
  batchEvery: string;
  cooldownSec: string;
}

const EMPTY_STATS: QueueStats = {
  total: 0,
  pending: 0,
  partial: 0,
  fetching: 0,
  done: 0,
  failed: 0,
};

const DATA_SOURCE_LABELS: Record<DataSourceTag, string> = {
  cnki_checkbox: '知网勾选',
  cnki_detail: '知网详情页',
  external_import: '外部导入',
};

const SLOT_STATE_SYMBOL: Record<SlotState, string> = {
  filled: '✓',
  skipped: '/',
  confirmed_empty: '×',
  missing: '○',
};

const SLOT_STATE_TIP: Record<SlotState, string> = {
  filled: '已获取',
  skipped: '当前模式主动不获取',
  confirmed_empty: '已抓取详情页，确认原文无此项',
  missing: '待获取',
};

const VALID_PHASES: ReadonlySet<CrawlerPhase> = new Set([
  'IDLE',
  'RUNNING',
  'PAUSED_USER',
  'PAUSED_CAPTCHA',
  'COOLDOWN',
]);

const PHASE_LABELS: Record<CrawlerPhase, string> = {
  IDLE: '就绪',
  RUNNING: '采集中',
  PAUSED_USER: '已暂停',
  PAUSED_CAPTCHA: '需验证',
  COOLDOWN: '批次休眠',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function hasChromeRuntimeApi(): boolean {
  return (
    typeof chrome !== 'undefined' &&
    typeof chrome.runtime !== 'undefined' &&
    typeof chrome.runtime.sendMessage === 'function'
  );
}

function hasChromeStorageLocal(): boolean {
  return (
    typeof chrome !== 'undefined' &&
    typeof chrome.storage !== 'undefined' &&
    typeof chrome.storage.local !== 'undefined'
  );
}

function sendRuntimeMessage<T = unknown>(message: ExtRequest): Promise<T | null> {
  return new Promise((resolve) => {
    if (!hasChromeRuntimeApi()) {
      resolve(null);
      return;
    }
    try {
      chrome.runtime.sendMessage(message, (response: T) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(response ?? null);
      });
    } catch {
      resolve(null);
    }
  });
}

function readLocalStorage(keys: string[]): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    if (!hasChromeStorageLocal()) {
      resolve({});
      return;
    }
    try {
      chrome.storage.local.get(keys, (items) => {
        if (chrome.runtime?.lastError) {
          resolve({});
          return;
        }
        resolve(isRecord(items) ? items : {});
      });
    } catch {
      resolve({});
    }
  });
}

function normalizeConfig(raw: unknown): CrawlerConfig {
  if (!isRecord(raw)) {
    return { ...DEFAULT_CRAWLER_CONFIG };
  }

  const minDelayMs =
    typeof raw.minDelayMs === 'number' && Number.isFinite(raw.minDelayMs)
      ? Math.max(300, Math.min(60000, Math.round(raw.minDelayMs)))
      : DEFAULT_CRAWLER_CONFIG.minDelayMs;

  const rawMaxDelay =
    typeof raw.maxDelayMs === 'number' && Number.isFinite(raw.maxDelayMs)
      ? Math.max(300, Math.min(120000, Math.round(raw.maxDelayMs)))
      : DEFAULT_CRAWLER_CONFIG.maxDelayMs;
  const maxDelayMs = Math.max(minDelayMs, rawMaxDelay);

  const batchCooldownEvery =
    typeof raw.batchCooldownEvery === 'number' &&
    Number.isFinite(raw.batchCooldownEvery)
      ? Math.max(1, Math.min(500, Math.round(raw.batchCooldownEvery)))
      : DEFAULT_CRAWLER_CONFIG.batchCooldownEvery;

  const batchCooldownMs =
    typeof raw.batchCooldownMs === 'number' &&
    Number.isFinite(raw.batchCooldownMs)
      ? Math.max(1000, Math.min(600000, Math.round(raw.batchCooldownMs)))
      : DEFAULT_CRAWLER_CONFIG.batchCooldownMs;

  const targetMode: TargetMode =
    raw.targetMode === 'full' || raw.targetMode === 'tka_only'
      ? raw.targetMode
      : DEFAULT_CRAWLER_CONFIG.targetMode;

  const downloadMinDelayMs =
    typeof raw.downloadMinDelayMs === 'number' &&
    Number.isFinite(raw.downloadMinDelayMs)
      ? Math.max(500, Math.min(60000, Math.round(raw.downloadMinDelayMs)))
      : (DEFAULT_CRAWLER_CONFIG.downloadMinDelayMs ?? 4000);

  const rawDlMax =
    typeof raw.downloadMaxDelayMs === 'number' &&
    Number.isFinite(raw.downloadMaxDelayMs)
      ? Math.max(500, Math.min(120000, Math.round(raw.downloadMaxDelayMs)))
      : (DEFAULT_CRAWLER_CONFIG.downloadMaxDelayMs ?? 8000);
  const downloadMaxDelayMs = Math.max(downloadMinDelayMs, rawDlMax);

  const downloadBatchCooldownEvery =
    typeof raw.downloadBatchCooldownEvery === 'number' &&
    Number.isFinite(raw.downloadBatchCooldownEvery)
      ? Math.max(1, Math.min(200, Math.round(raw.downloadBatchCooldownEvery)))
      : (DEFAULT_CRAWLER_CONFIG.downloadBatchCooldownEvery ?? 15);

  const downloadBatchCooldownMs =
    typeof raw.downloadBatchCooldownMs === 'number' &&
    Number.isFinite(raw.downloadBatchCooldownMs)
      ? Math.max(1000, Math.min(600000, Math.round(raw.downloadBatchCooldownMs)))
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

function getTodayDateString(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function normalizeRuntimeState(raw: unknown): CrawlerRuntimeState {
  if (!isRecord(raw)) {
    return { ...INITIAL_RUNTIME_STATE };
  }

  const phase: CrawlerPhase =
    typeof raw.phase === 'string' && VALID_PHASES.has(raw.phase as CrawlerPhase)
      ? (raw.phase as CrawlerPhase)
      : INITIAL_RUNTIME_STATE.phase;

  const activeJob: ActiveJobKind =
    raw.activeJob === 'crawl' || raw.activeJob === 'download' || raw.activeJob === 'none'
      ? raw.activeJob
      : 'none';

  return {
    phase,
    activeJob,
    currentUid: typeof raw.currentUid === 'string' ? raw.currentUid : null,
    currentTitle:
      typeof raw.currentTitle === 'string' ? raw.currentTitle : null,
    processedInSession:
      typeof raw.processedInSession === 'number' &&
      Number.isFinite(raw.processedInSession)
        ? raw.processedInSession
        : 0,
    dailyFetchDate:
      typeof raw.dailyFetchDate === 'string' ? raw.dailyFetchDate : '',
    dailyFetchCount:
      typeof raw.dailyFetchCount === 'number' &&
      Number.isFinite(raw.dailyFetchCount)
        ? Math.max(0, Math.floor(raw.dailyFetchCount))
        : 0,
    workerWindowId:
      typeof raw.workerWindowId === 'number' ? raw.workerWindowId : null,
    workerTabId: typeof raw.workerTabId === 'number' ? raw.workerTabId : null,
    statusMessage:
      typeof raw.statusMessage === 'string' && raw.statusMessage.trim()
        ? raw.statusMessage
        : INITIAL_RUNTIME_STATE.statusMessage,
    nextFetchAt:
      typeof raw.nextFetchAt === 'number' && Number.isFinite(raw.nextFetchAt)
        ? raw.nextFetchAt
        : null,
  };
}

function extractSnapshot(raw: unknown): {
  state?: CrawlerRuntimeState;
  config?: CrawlerConfig;
} {
  if (!isRecord(raw)) {
    return {};
  }

  const container = isRecord(raw.data) ? raw.data : raw;
  const rawState = container.state ?? container.runtimeState;
  const rawConfig = container.config;

  return {
    state: isRecord(rawState) ? normalizeRuntimeState(rawState) : undefined,
    config: isRecord(rawConfig) ? normalizeConfig(rawConfig) : undefined,
  };
}

function formatSecondsInput(ms: number): string {
  const sec = ms / 1000;
  return Number.isInteger(sec) ? String(sec) : sec.toFixed(1).replace(/\.0$/, '');
}

function configToRateDraft(cfg: CrawlerConfig): RateDraft {
  return {
    minDelaySec: formatSecondsInput(cfg.minDelayMs),
    maxDelaySec: formatSecondsInput(cfg.maxDelayMs),
    batchEvery: String(cfg.batchCooldownEvery),
    cooldownSec: formatSecondsInput(cfg.batchCooldownMs),
  };
}

function triggerArtifactDownload(artifact: ExportArtifact): void {
  const blob = new Blob([artifact.content], { type: artifact.mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = artifact.filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

function getPhasePillModifier(phase: CrawlerPhase): string {
  switch (phase) {
    case 'RUNNING':
      return 'sp-phase-pill--running';
    case 'COOLDOWN':
      return 'sp-phase-pill--cooldown';
    case 'PAUSED_CAPTCHA':
      return 'sp-phase-pill--captcha';
    case 'PAUSED_USER':
      return 'sp-phase-pill--paused';
    default:
      return '';
  }
}

export function App() {
  const isExtensionEnv = useMemo(() => hasChromeRuntimeApi(), []);

  const [activePage, setActivePage] = useState<'crawl' | 'download'>('crawl');
  const [papers, setPapers] = useState<PaperRecord[]>([]);
  const [downloadTasks, setDownloadTasks] = useState<DownloadTaskRecord[]>([]);
  const [titleIndexCount, setTitleIndexCount] = useState<number>(0);
  const [stats, setStats] = useState<QueueStats>(EMPTY_STATS);
  const [config, setConfig] = useState<CrawlerConfig>(DEFAULT_CRAWLER_CONFIG);
  const [runtimeState, setRuntimeState] =
    useState<CrawlerRuntimeState>(INITIAL_RUNTIME_STATE);
  const [filterTab, setFilterTab] = useState<FilterTab>('pending');

  const [rateDraft, setRateDraft] = useState<RateDraft>(() =>
    configToRateDraft(DEFAULT_CRAWLER_CONFIG),
  );
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const [isDragOver, setIsDragOver] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [updateExistingOnly, setUpdateExistingOnly] = useState(true);
  const [importSummary, setImportSummary] = useState<ImportSummary | null>(
    null,
  );

  const [confirmClear, setConfirmClear] = useState<ClearScope | null>(null);
  const [deletingUid, setDeletingUid] = useState<string | null>(null);
  const [expandedUids, setExpandedUids] = useState<Record<string, boolean>>({});
  const [expandedAllRefsUids, setExpandedAllRefsUids] = useState<Record<string, boolean>>({});
  const [exportFeedback, setExportFeedback] = useState<string | null>(null);

  const toggleExpandPaper = useCallback((uid: string) => {
    setExpandedUids((prev) => ({ ...prev, [uid]: !prev[uid] }));
  }, []);

  const toggleExpandAllRefs = useCallback((uid: string) => {
    setExpandedAllRefsUids((prev) => ({ ...prev, [uid]: !prev[uid] }));
  }, []);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const dbLoadSeqRef = useRef(0);
  const isEditingRateRef = useRef(false);
  const rateDebounceRef = useRef<number | null>(null);
  const confirmClearTimerRef = useRef<number | null>(null);
  const exportFeedbackTimerRef = useRef<number | null>(null);
  const configRef = useRef<CrawlerConfig>(config);
  configRef.current = config;

  const applyExternalConfig = useCallback((next: CrawlerConfig) => {
    setConfig(next);
    if (!isEditingRateRef.current) {
      setRateDraft(configToRateDraft(next));
    }
  }, []);

  const refreshDb = useCallback(async () => {
    const seq = ++dbLoadSeqRef.current;
    try {
      const [nextPapers, nextStats, nextDownloads, nextIndexCount] =
        await Promise.all([
          listAllPapers(),
          getQueueStats(),
          listDownloadTasks(),
          getTitleIndexCount(),
        ]);
      if (seq !== dbLoadSeqRef.current) {
        return;
      }
      setPapers(nextPapers);
      setStats(nextStats);
      setDownloadTasks(nextDownloads);
      setTitleIndexCount(nextIndexCount);
    } catch {
      // Ignore transient IndexedDB read errors during rapid updates
    }
  }, []);

  const refreshRuntimeSnapshot = useCallback(async () => {
    const res = await sendRuntimeMessage({ type: 'GET_RUNTIME_SNAPSHOT' });
    const parsed = extractSnapshot(res);

    if (parsed.state) {
      setRuntimeState(parsed.state);
    }
    if (parsed.config) {
      applyExternalConfig(parsed.config);
    }

    if (!parsed.state || !parsed.config) {
      const stored = await readLocalStorage([
        STORAGE_KEY_CONFIG,
        STORAGE_KEY_STATE,
      ]);
      if (!parsed.config && stored[STORAGE_KEY_CONFIG]) {
        applyExternalConfig(normalizeConfig(stored[STORAGE_KEY_CONFIG]));
      }
      if (!parsed.state && stored[STORAGE_KEY_STATE]) {
        setRuntimeState(normalizeRuntimeState(stored[STORAGE_KEY_STATE]));
      }
    }
  }, [applyExternalConfig]);

  // 1. Keepalive Port (25s ping) with automatic reconnect while panel is open
  useEffect(() => {
    if (
      typeof chrome === 'undefined' ||
      !chrome.runtime ||
      typeof chrome.runtime.connect !== 'function'
    ) {
      return;
    }

    let disposed = false;
    let activePort: chrome.runtime.Port | null = null;
    let pingTimer: number | null = null;
    let reconnectTimer: number | null = null;

    const cleanupPort = () => {
      if (pingTimer !== null) {
        window.clearInterval(pingTimer);
        pingTimer = null;
      }
      if (activePort) {
        try {
          activePort.disconnect();
        } catch {
          // Ignore disconnect errors if SW already closed port
        }
        activePort = null;
      }
    };

    const connectPort = () => {
      if (disposed) {
        return;
      }
      cleanupPort();
      try {
        const port = chrome.runtime.connect({ name: KEEPALIVE_PORT_NAME });
        activePort = port;

        pingTimer = window.setInterval(() => {
          if (disposed || !activePort) {
            return;
          }
          try {
            activePort.postMessage({ ping: Date.now() });
          } catch {
            // Will trigger reconnect via onDisconnect if needed
          }
        }, 25000);

        port.onDisconnect.addListener(() => {
          if (pingTimer !== null) {
            window.clearInterval(pingTimer);
            pingTimer = null;
          }
          if (activePort === port) {
            activePort = null;
          }
          if (!disposed) {
            reconnectTimer = window.setTimeout(connectPort, 1500);
          }
        });
      } catch {
        if (!disposed) {
          reconnectTimer = window.setTimeout(connectPort, 3000);
        }
      }
    };

    connectPort();

    return () => {
      disposed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      cleanupPort();
    };
  }, []);

  // 2. Startup hydration + BroadcastChannel + chrome.storage.onChanged dual sync
  useEffect(() => {
    void refreshDb();
    void refreshRuntimeSnapshot();

    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel(SYNC_CHANNEL_NAME);
        channel.onmessage = (event: MessageEvent<SyncBroadcastEvent>) => {
          const payload = event.data;
          if (!payload || typeof payload !== 'object') {
            return;
          }
          if (payload.type === 'DB_CHANGED') {
            void refreshDb();
          } else if (payload.type === 'STATE_CHANGED') {
            void refreshRuntimeSnapshot();
          }
        };
      } catch {
        channel = null;
      }
    }

    const hasStorageEvents =
      typeof chrome !== 'undefined' &&
      typeof chrome.storage !== 'undefined' &&
      typeof chrome.storage.onChanged !== 'undefined';

    const handleStorageChange = (
      changes: Record<string, { newValue?: unknown }>,
      areaName: string,
    ) => {
      if (areaName !== 'local') {
        return;
      }
      if (
        STORAGE_KEY_CONFIG in changes &&
        changes[STORAGE_KEY_CONFIG]?.newValue !== undefined
      ) {
        applyExternalConfig(
          normalizeConfig(changes[STORAGE_KEY_CONFIG].newValue),
        );
      }
      if (
        STORAGE_KEY_STATE in changes &&
        changes[STORAGE_KEY_STATE]?.newValue !== undefined
      ) {
        setRuntimeState(
          normalizeRuntimeState(changes[STORAGE_KEY_STATE].newValue),
        );
      }
    };

    if (hasStorageEvents) {
      chrome.storage.onChanged.addListener(handleStorageChange);
    }

    return () => {
      if (channel) {
        channel.close();
      }
      if (hasStorageEvents) {
        chrome.storage.onChanged.removeListener(handleStorageChange);
      }
    };
  }, [applyExternalConfig, refreshDb, refreshRuntimeSnapshot]);

  // 3. Prevent accidental browser navigation when dropping files near the dropzone
  useEffect(() => {
    const preventFileNav = (event: globalThis.DragEvent) => {
      event.preventDefault();
    };
    window.addEventListener('dragover', preventFileNav);
    window.addEventListener('drop', preventFileNav);
    return () => {
      window.removeEventListener('dragover', preventFileNav);
      window.removeEventListener('drop', preventFileNav);
    };
  }, []);

  // 4. 200ms live countdown ticker when nextFetchAt is in the future
  const nextFetchAt = runtimeState.nextFetchAt;
  useEffect(() => {
    if (nextFetchAt === null) {
      return;
    }
    const tick = () => {
      const current = Date.now();
      setNowMs(current);
      if (current >= nextFetchAt && timerId !== null) {
        window.clearInterval(timerId);
        timerId = null;
      }
    };

    let timerId: number | null = null;
    setNowMs(Date.now());
    if (nextFetchAt > Date.now()) {
      timerId = window.setInterval(tick, 200);
    }

    return () => {
      if (timerId !== null) {
        window.clearInterval(timerId);
      }
    };
  }, [nextFetchAt]);

  // 5. Cleanup local transient timers on unmount
  useEffect(() => {
    return () => {
      if (rateDebounceRef.current !== null) {
        window.clearTimeout(rateDebounceRef.current);
      }
      if (confirmClearTimerRef.current !== null) {
        window.clearTimeout(confirmClearTimerRef.current);
      }
      if (exportFeedbackTimerRef.current !== null) {
        window.clearTimeout(exportFeedbackTimerRef.current);
      }
    };
  }, []);

  const sendCrawlerCommand = useCallback(
    async (
      command: CrawlerCommandType,
      configPatch?: Partial<CrawlerConfig>,
    ) => {
      const res = await sendRuntimeMessage({
        type: 'CRAWLER_COMMAND',
        command,
        configPatch,
      });
      const parsed = extractSnapshot(res);
      if (parsed.state) {
        setRuntimeState(parsed.state);
      }
      if (parsed.config) {
        applyExternalConfig(parsed.config);
      }
    },
    [applyExternalConfig],
  );

  const handleModeChange = useCallback(
    (targetMode: TargetMode) => {
      if (configRef.current.targetMode === targetMode) {
        return;
      }
      const next: CrawlerConfig = { ...configRef.current, targetMode };
      setConfig(next);
      void sendCrawlerCommand('UPDATE_CONFIG', { targetMode });
    },
    [sendCrawlerCommand],
  );

  const commitRateDraft = useCallback(
    (draft: RateDraft, syncDraftText: boolean) => {
      const current = configRef.current;

      const parsedMin = Number.parseFloat(draft.minDelaySec);
      const parsedMax = Number.parseFloat(draft.maxDelaySec);
      const parsedEvery = Number.parseInt(draft.batchEvery, 10);
      const parsedCooldown = Number.parseFloat(draft.cooldownSec);

      const minDelayMs =
        Number.isFinite(parsedMin) && parsedMin > 0
          ? Math.max(300, Math.min(60000, Math.round(parsedMin * 1000)))
          : current.minDelayMs;

      const rawMaxDelayMs =
        Number.isFinite(parsedMax) && parsedMax > 0
          ? Math.max(300, Math.min(120000, Math.round(parsedMax * 1000)))
          : current.maxDelayMs;

      const maxDelayMs = Math.max(minDelayMs, rawMaxDelayMs);

      const batchCooldownEvery =
        Number.isFinite(parsedEvery) && parsedEvery > 0
          ? Math.max(1, Math.min(500, parsedEvery))
          : current.batchCooldownEvery;

      const batchCooldownMs =
        Number.isFinite(parsedCooldown) && parsedCooldown > 0
          ? Math.max(1000, Math.min(600000, Math.round(parsedCooldown * 1000)))
          : current.batchCooldownMs;

      const normalized: CrawlerConfig = {
        ...current,
        minDelayMs,
        maxDelayMs,
        batchCooldownEvery,
        batchCooldownMs,
      };

      if (syncDraftText) {
        setRateDraft(configToRateDraft(normalized));
      }

      const changed =
        normalized.minDelayMs !== current.minDelayMs ||
        normalized.maxDelayMs !== current.maxDelayMs ||
        normalized.batchCooldownEvery !== current.batchCooldownEvery ||
        normalized.batchCooldownMs !== current.batchCooldownMs;

      if (changed) {
        setConfig(normalized);
        void sendCrawlerCommand('UPDATE_CONFIG', {
          minDelayMs: normalized.minDelayMs,
          maxDelayMs: normalized.maxDelayMs,
          batchCooldownEvery: normalized.batchCooldownEvery,
          batchCooldownMs: normalized.batchCooldownMs,
        });
      }
    },
    [sendCrawlerCommand],
  );

  const handleRateInputChange = useCallback(
    (field: keyof RateDraft, value: string) => {
      setRateDraft((prev) => {
        const next = { ...prev, [field]: value };
        if (rateDebounceRef.current !== null) {
          window.clearTimeout(rateDebounceRef.current);
        }
        rateDebounceRef.current = window.setTimeout(() => {
          rateDebounceRef.current = null;
          commitRateDraft(next, false);
        }, 550);
        return next;
      });
    },
    [commitRateDraft],
  );

  const handleRateFocus = useCallback(() => {
    isEditingRateRef.current = true;
  }, []);

  const handleRateBlur = useCallback(() => {
    isEditingRateRef.current = false;
    if (rateDebounceRef.current !== null) {
      window.clearTimeout(rateDebounceRef.current);
      rateDebounceRef.current = null;
    }
    commitRateDraft(rateDraft, true);
  }, [commitRateDraft, rateDraft]);

  const handleRateKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Enter') {
        event.currentTarget.blur();
      }
    },
    [],
  );

  const processImportedFiles = useCallback(
    async (fileList: FileList | File[]) => {
      const files = Array.from(fileList);
      if (files.length === 0) {
        return;
      }

      setIsImporting(true);
      try {
        const payloads = await Promise.all(
          files.map(async (file) => ({
            name: file.name,
            buffer: await file.arrayBuffer(),
          })),
        );
        const summary = await importExternalFiles(
          payloads,
          configRef.current.targetMode,
          { updateExistingOnly },
        );
        setImportSummary(summary);
        await refreshDb();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setImportSummary({
          totalParsed: 0,
          merged: 0,
          inserted: 0,
          skippedDone: 0,
          ignoredUnmatched: 0,
          adaptersUsed: [],
          errors: [`导入异常: ${msg}`],
        });
      } finally {
        setIsImporting(false);
      }
    },
    [refreshDb, updateExistingOnly],
  );

  const handleFileInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const selected = event.target.files;
      if (selected && selected.length > 0) {
        void processImportedFiles(selected);
      }
      event.target.value = '';
    },
    [processImportedFiles],
  );

  const handleDragEnter = useCallback((event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  }, []);

  const handleDragOver = useCallback((event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'copy';
  }, []);

  const handleDragLeave = useCallback((event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOver(false);
    }
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      event.stopPropagation();
      dragDepthRef.current = 0;
      setIsDragOver(false);
      if (event.dataTransfer.files && event.dataTransfer.files.length > 0) {
        void processImportedFiles(event.dataTransfer.files);
      }
    },
    [processImportedFiles],
  );

  const handleDropzoneClick = useCallback(() => {
    if (!isImporting) {
      fileInputRef.current?.click();
    }
  }, [isImporting]);

  const handleDropzoneKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        handleDropzoneClick();
      }
    },
    [handleDropzoneClick],
  );

  const handleDeletePaper = useCallback(
    async (uid: string) => {
      setDeletingUid(uid);
      try {
        await deletePaper(uid);
        await refreshDb();
      } finally {
        setDeletingUid((prev) => (prev === uid ? null : prev));
      }
    },
    [refreshDb],
  );

  // Strict MV3 UX: inline two-step confirmation with 3s auto-revert (NO window.confirm!)
  const handleClearClick = useCallback(
    async (scope: ClearScope) => {
      if (confirmClear === scope) {
        if (confirmClearTimerRef.current !== null) {
          window.clearTimeout(confirmClearTimerRef.current);
          confirmClearTimerRef.current = null;
        }
        setConfirmClear(null);
        await clearPapers(scope);
        await refreshDb();
        return;
      }

      if (confirmClearTimerRef.current !== null) {
        window.clearTimeout(confirmClearTimerRef.current);
      }
      setConfirmClear(scope);
      confirmClearTimerRef.current = window.setTimeout(() => {
        setConfirmClear(null);
        confirmClearTimerRef.current = null;
      }, 3000);
    },
    [confirmClear, refreshDb],
  );

  const exportablePapers = useMemo(
    () =>
      papers.filter(
        (p) =>
          p.status === 'partial' ||
          p.status === 'done' ||
          p.status === 'failed',
      ),
    [papers],
  );

  const handleExportJson = useCallback(() => {
    if (exportablePapers.length === 0) {
      return;
    }
    const artifact = exportPapersAs(exportablePapers, 'json');
    triggerArtifactDownload(artifact);

    if (exportFeedbackTimerRef.current !== null) {
      window.clearTimeout(exportFeedbackTimerRef.current);
    }
    const skippedCount = papers.length - exportablePapers.length;
    setExportFeedback(
      skippedCount > 0
        ? `已导出 ${exportablePapers.length} 篇（部分+完成+错误，跳过 ${skippedCount} 篇未完成）`
        : `已导出 ${exportablePapers.length} 篇 → ${artifact.filename}`,
    );
    exportFeedbackTimerRef.current = window.setTimeout(() => {
      setExportFeedback(null);
      exportFeedbackTimerRef.current = null;
    }, 2800);
  }, [exportablePapers, papers.length]);

  const handleRetryAndRefetch = useCallback(async () => {
    await sendCrawlerCommand('RETRY_FAILED');
    if (
      runtimeState.phase === 'IDLE' ||
      runtimeState.phase === 'PAUSED_USER'
    ) {
      await sendCrawlerCommand('START');
    }
  }, [runtimeState.phase, sendCrawlerCommand]);

  const untouchedCount = stats.pending;
  const remainingFetchCount = stats.partial + stats.pending;
  const progressPercent =
    stats.total > 0 ? Math.round((stats.done / stats.total) * 100) : 0;

  const remainingCountdownSec =
    runtimeState.nextFetchAt !== null &&
    (runtimeState.phase === 'RUNNING' || runtimeState.phase === 'COOLDOWN')
      ? Math.max(0, (runtimeState.nextFetchAt - nowMs) / 1000)
      : 0;

  const filteredPapers = useMemo(() => {
    switch (filterTab) {
      case 'partial':
        return papers.filter((p) => p.status === 'partial');
      case 'done':
        return papers.filter((p) => p.status === 'done');
      case 'failed':
        return papers.filter((p) => p.status === 'failed');
      case 'pending':
      default:
        return papers.filter((p) => p.status === 'pending');
    }
  }, [papers, filterTab]);

  const isRunningOrCooldown =
    runtimeState.phase === 'RUNNING' || runtimeState.phase === 'COOLDOWN';
  const isDownloadActive =
    isRunningOrCooldown && runtimeState.activeJob === 'download';
  const isCrawlRunning =
    isRunningOrCooldown && runtimeState.activeJob !== 'download';
  const isPaused =
    (runtimeState.phase === 'PAUSED_USER' ||
      runtimeState.phase === 'PAUSED_CAPTCHA') &&
    runtimeState.activeJob !== 'download';

  const primaryAction = useMemo(() => {
    if (isCrawlRunning) {
      return {
        label: '⏸ 暂停',
        command: 'PAUSE' as CrawlerCommandType,
        className: 'sp-btn sp-btn--pause',
        disabled: !isExtensionEnv,
        title: '暂停当前采集任务',
      };
    }
    if (isPaused) {
      return {
        label: '▶ 继续',
        command: 'RESUME' as CrawlerCommandType,
        className: 'sp-btn sp-btn--primary',
        disabled: !isExtensionEnv,
        title: '继续采集队列',
      };
    }
    const startTooltip = isDownloadActive
      ? 'PDF 批量下载正在运行，请先暂停后再启动题录采集'
      : remainingFetchCount === 0
        ? '队列中暂无待补全文献'
        : stats.partial > 0
          ? `优先补全 ${stats.partial} 篇「部分完成」文献，再采集 ${untouchedCount} 篇「未完成」文献`
          : `开始自动获取 ${untouchedCount} 篇待采集文献`;
    return {
      label:
        remainingFetchCount > 0
          ? `▶ 开始获取 (${remainingFetchCount})`
          : '▶ 开始获取',
      command: 'START' as CrawlerCommandType,
      className: 'sp-btn sp-btn--primary',
      disabled: !isExtensionEnv || remainingFetchCount === 0 || isDownloadActive,
      title: startTooltip,
    };
  }, [
    isCrawlRunning,
    isDownloadActive,
    isExtensionEnv,
    isPaused,
    remainingFetchCount,
    stats.partial,
    untouchedCount,
  ]);

  const todayDate = getTodayDateString();
  const todayFetchCount =
    runtimeState.dailyFetchDate === todayDate ? runtimeState.dailyFetchCount : 0;

  return (
    <div className="sp-shell">
      {/* Section 1: Header & View Switch */}
      <header className="sp-header">
        <div className="sp-title-row">
          <div className="sp-brand">
            <h1 className="sp-title">
              {activePage === 'download' ? '知网 PDF 下载' : '知网文献采集器'}
            </h1>
            <button
              type="button"
              className={`sp-nav-switch ${
                activePage === 'download' ? 'sp-nav-switch--back' : ''
              }`}
              title={
                activePage === 'download'
                  ? '返回主页面（题录摘要与引文采集）'
                  : '切换到 PDF 批量下载页面（共享永久标题链接索引库）'
              }
              onClick={() =>
                setActivePage((prev) => (prev === 'crawl' ? 'download' : 'crawl'))
              }
            >
              {activePage === 'download' ? '← 返回题录采集' : 'PDF 批量下载 ⇄'}
            </button>
          </div>
          <div className="sp-header-pills">
            <span
              className="sp-daily-pill"
              title={`今日（${todayDate}）实际访问知网详情页篇数，仅用于自行参考与节流判断，不设强制上限`}
            >
              今日已访 {todayFetchCount} 篇
            </span>
            <span
              className={`sp-phase-pill ${getPhasePillModifier(runtimeState.phase)}`}
              title={runtimeState.statusMessage}
            >
              <span className="sp-phase-dot" aria-hidden="true" />
              {isExtensionEnv ? PHASE_LABELS[runtimeState.phase] : '本地预览'}
            </span>
          </div>
        </div>

        {activePage === 'crawl' && (
          <div className="sp-stats-grid" role="group" aria-label="队列状态筛选">
          <button
            type="button"
            className={`sp-stat-card sp-stat-card--pending ${
              filterTab === 'pending' ? 'sp-stat-card--active' : ''
            }`}
            aria-pressed={filterTab === 'pending'}
            title="知网勾选后立即进入此处，等待自动抓取"
            onClick={() => setFilterTab('pending')}
          >
            <span className="sp-stat-label">未完成</span>
            <span className="sp-stat-value">{untouchedCount}</span>
          </button>

          <button
            type="button"
            className={`sp-stat-card sp-stat-card--partial ${
              filterTab === 'partial' ? 'sp-stat-card--active' : ''
            }`}
            aria-pressed={filterTab === 'partial'}
            title="已导入或已获取部分字段，待补齐其余项（开始获取时优先处理）"
            onClick={() => setFilterTab('partial')}
          >
            <span className="sp-stat-label">部分完成</span>
            <span className="sp-stat-value">{stats.partial}</span>
          </button>

          <button
            type="button"
            className={`sp-stat-card sp-stat-card--done ${
              filterTab === 'done' ? 'sp-stat-card--active' : ''
            }`}
            aria-pressed={filterTab === 'done'}
            title="全部字段均处于确定态（✓ 已获取 / / 不获取 / × 原文无此项）"
            onClick={() => setFilterTab('done')}
          >
            <span className="sp-stat-label">已完成</span>
            <span className="sp-stat-value">{stats.done}</span>
          </button>

          <button
            type="button"
            className={`sp-stat-card sp-stat-card--failed ${
              filterTab === 'failed' ? 'sp-stat-card--active' : ''
            }`}
            aria-pressed={filterTab === 'failed'}
            title="抓取或解析异常的文献；点击「重获取错误」将从错误开始优先重抓"
            onClick={() => setFilterTab('failed')}
          >
            <span className="sp-stat-label">错误</span>
            <span className="sp-stat-value">{stats.failed}</span>
          </button>
        </div>
        )}
      </header>

      {activePage === 'download' ? (
        <DownloadView
          isExtensionEnv={isExtensionEnv}
          config={config}
          runtimeState={runtimeState}
          nowMs={nowMs}
          indexCount={titleIndexCount}
          tasks={downloadTasks}
          sendCrawlerCommand={sendCrawlerCommand}
          onRefreshDb={refreshDb}
          triggerArtifactDownload={triggerArtifactDownload}
        />
      ) : (
        <>
          {/* Scrollable Middle Workspace */}
          <main className="sp-body">
        {!isExtensionEnv && (
          <div className="sp-env-notice">
            未检测到 Chrome 扩展运行时，当前处于本地预览模式（支持文件导入、队列管理与导出）。
          </div>
        )}

        {/* Section 2: Crawler Controls, Mode Switch, Rate Limit & Live Progress */}
        <section className="sp-card" aria-label="采集控制与限速配置">
          <div className="sp-action-row">
            <button
              type="button"
              className={primaryAction.className}
              disabled={primaryAction.disabled}
              title={primaryAction.title}
              onClick={() => void sendCrawlerCommand(primaryAction.command)}
            >
              {primaryAction.label}
            </button>

            <button
              type="button"
              className={`sp-btn ${
                stats.failed > 0 ? 'sp-btn--retry-active' : 'sp-btn--retry'
              }`}
              disabled={!isExtensionEnv || stats.failed === 0}
              title="将错误文献置顶，按「错误 → 部分完成 → 未完成」顺序重新获取"
              onClick={() => void handleRetryAndRefetch()}
            >
              ↻ 重获取错误 ({stats.failed})
            </button>
          </div>

          <div
            className="sp-segmented"
            role="radiogroup"
            aria-label="抓取完整度模式"
          >
            <button
              type="button"
              role="radio"
              aria-checked={config.targetMode === 'full'}
              className={`sp-seg-btn ${
                config.targetMode === 'full' ? 'sp-seg-btn--active' : ''
              }`}
              onClick={() => handleModeChange('full')}
            >
              完整模式（题录+引文）
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={config.targetMode === 'tka_only'}
              className={`sp-seg-btn ${
                config.targetMode === 'tka_only' ? 'sp-seg-btn--active' : ''
              }`}
              onClick={() => handleModeChange('tka_only')}
            >
              仅题录摘要
            </button>
          </div>

          <div className="sp-rate-box">
            <div className="sp-rate-row">
              <span className="sp-rate-label">请求间隔</span>
              <div className="sp-rate-inputs">
                <input
                  type="number"
                  className="sp-num-input"
                  aria-label="最小间隔秒数"
                  min={0.3}
                  max={60}
                  step={0.1}
                  value={rateDraft.minDelaySec}
                  onFocus={handleRateFocus}
                  onBlur={handleRateBlur}
                  onKeyDown={handleRateKeyDown}
                  onChange={(e) =>
                    handleRateInputChange('minDelaySec', e.target.value)
                  }
                />
                <span className="sp-rate-unit">~</span>
                <input
                  type="number"
                  className="sp-num-input"
                  aria-label="最大间隔秒数"
                  min={0.3}
                  max={120}
                  step={0.1}
                  value={rateDraft.maxDelaySec}
                  onFocus={handleRateFocus}
                  onBlur={handleRateBlur}
                  onKeyDown={handleRateKeyDown}
                  onChange={(e) =>
                    handleRateInputChange('maxDelaySec', e.target.value)
                  }
                />
                <span className="sp-rate-unit">秒</span>
              </div>
            </div>

            <div className="sp-rate-row">
              <span className="sp-rate-label">批次休眠</span>
              <div className="sp-rate-inputs">
                <span className="sp-rate-unit">每</span>
                <input
                  type="number"
                  className="sp-num-input"
                  aria-label="休眠触发篇数"
                  min={1}
                  max={500}
                  step={1}
                  value={rateDraft.batchEvery}
                  onFocus={handleRateFocus}
                  onBlur={handleRateBlur}
                  onKeyDown={handleRateKeyDown}
                  onChange={(e) =>
                    handleRateInputChange('batchEvery', e.target.value)
                  }
                />
                <span className="sp-rate-unit">篇休眠</span>
                <input
                  type="number"
                  className="sp-num-input"
                  aria-label="休眠秒数"
                  min={1}
                  max={600}
                  step={1}
                  value={rateDraft.cooldownSec}
                  onFocus={handleRateFocus}
                  onBlur={handleRateBlur}
                  onKeyDown={handleRateKeyDown}
                  onChange={(e) =>
                    handleRateInputChange('cooldownSec', e.target.value)
                  }
                />
                <span className="sp-rate-unit">秒</span>
              </div>
            </div>
          </div>

          {/* Live Progress & Status Banner */}
          <div className="sp-status-box">
            <div className="sp-progress-head">
              <span
                className="sp-status-msg"
                title={runtimeState.statusMessage}
              >
                {runtimeState.statusMessage || '就绪'}
              </span>
              <span className="sp-progress-ratio">
                {stats.done}/{stats.total} ({progressPercent}%)
              </span>
            </div>

            <div
              className="sp-progress-track"
              role="progressbar"
              aria-valuenow={progressPercent}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className={`sp-progress-fill ${
                  runtimeState.phase === 'PAUSED_CAPTCHA'
                    ? 'sp-progress-fill--captcha'
                    : stats.total > 0 && stats.done === stats.total
                      ? 'sp-progress-fill--done'
                      : ''
                }`}
                style={{ width: `${progressPercent}%` }}
              />
            </div>

            {(runtimeState.currentTitle || remainingCountdownSec > 0) && (
              <div className="sp-status-meta">
                <span
                  className="sp-current-title"
                  title={runtimeState.currentTitle ?? undefined}
                >
                  {runtimeState.currentTitle
                    ? `当前: ${runtimeState.currentTitle}`
                    : '等待下一次调度...'}
                </span>
                {remainingCountdownSec > 0 && (
                  <span className="sp-countdown-chip">
                    {runtimeState.phase === 'COOLDOWN'
                      ? `${remainingCountdownSec.toFixed(1)} 秒后结束休眠`
                      : `${remainingCountdownSec.toFixed(1)} 秒后请求下一篇`}
                  </span>
                )}
              </div>
            )}
          </div>

          {/* CAPTCHA Amber Alert Banner */}
          {runtimeState.phase === 'PAUSED_CAPTCHA' && (
            <div className="sp-captcha-alert" role="alert">
              <div className="sp-captcha-head">
                <span className="sp-captcha-icon" aria-hidden="true">
                  !
                </span>
                <div className="sp-captcha-text">
                  <div className="sp-captcha-title">
                    触发知网安全验证，采集已自动暂停
                  </div>
                  <div className="sp-captcha-desc">
                    请前置验证窗口完成滑块/验证码，完成后点击右侧继续。
                  </div>
                </div>
              </div>
              <div className="sp-captcha-actions">
                <button
                  type="button"
                  className="sp-btn sp-btn--amber-outline"
                  onClick={() => void sendCrawlerCommand('FOCUS_WORKER_WINDOW')}
                >
                  前置验证窗口
                </button>
                <button
                  type="button"
                  className="sp-btn sp-btn--amber-solid"
                  onClick={() => void sendCrawlerCommand('RESUME')}
                >
                  我已验证，继续
                </button>
              </div>
            </div>
          )}
        </section>

        {/* Section 3: Multi-File Drag-and-Drop / Click Dropzone */}
        <section className="sp-import-wrap" aria-label="外部题录导入">
          <div
            role="button"
            tabIndex={0}
            className={`sp-dropzone ${
              isDragOver ? 'sp-dropzone--dragover' : ''
            } ${isImporting ? 'sp-dropzone--busy' : ''}`}
            onClick={handleDropzoneClick}
            onKeyDown={handleDropzoneKeyDown}
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".txt,.enw,.ris,.json,.jsonl"
              className="sp-file-input"
              onChange={handleFileInputChange}
            />
            <span className="sp-dropzone-title">
              {isImporting
                ? '正在解析并去重合并文件...'
                : '拖拽或点击导入文献题录（支持多文件）'}
            </span>
            <span className="sp-dropzone-hint">
              支持知网自定义导出 / 南大 CSSCI / NoteExpress / EndNote / RIS / JSON
            </span>
          </div>

          <label
            className="sp-import-option"
            title="开启后仅将导入数据补全到当前队列已勾选的文献中，不把队列外的多余文献加入队列"
          >
            <input
              type="checkbox"
              checked={updateExistingOnly}
              onChange={(e) => setUpdateExistingOnly(e.target.checked)}
            />
            <span>仅补全队列中已有文献（舍弃队列外文献）</span>
          </label>

          {importSummary && (
            <div
              className={`sp-import-toast ${
                importSummary.totalParsed === 0 &&
                importSummary.errors.length > 0
                  ? 'sp-import-toast--error'
                  : importSummary.errors.length > 0
                    ? 'sp-import-toast--warn'
                    : ''
              }`}
              role="status"
            >
              <div className="sp-import-toast-body">
                <span>
                  解析 {importSummary.totalParsed} 条：补全合并{' '}
                  {importSummary.merged} 篇
                  {importSummary.inserted > 0
                    ? `，新增 ${importSummary.inserted} 篇`
                    : ''}
                  {importSummary.ignoredUnmatched > 0
                    ? `，舍弃队列外 ${importSummary.ignoredUnmatched} 篇`
                    : ''}
                  {importSummary.skippedDone > 0
                    ? `，已齐备 ${importSummary.skippedDone} 篇`
                    : ''}
                </span>
                {importSummary.errors.length > 0 && (
                  <ul className="sp-import-errors">
                    {importSummary.errors.map((errMsg, idx) => (
                      <li key={`${idx}-${errMsg}`}>{errMsg}</li>
                    ))}
                  </ul>
                )}
              </div>
              <button
                type="button"
                className="sp-toast-close"
                aria-label="关闭导入提示"
                onClick={() => setImportSummary(null)}
              >
                ×
              </button>
            </div>
          )}
        </section>

        {/* Section 4: Paper Queue Toolbar & Dense Card List */}
        <section className="sp-queue-section" aria-label="文献队列">
          <div className="sp-queue-toolbar">
            <span className="sp-queue-heading">
              {FILTER_TAB_LABELS[filterTab]} ({filteredPapers.length} / 总计 {stats.total})
            </span>

            <div className="sp-clear-actions">
              <button
                type="button"
                className={`sp-btn-tiny ${
                  confirmClear === 'done' ? 'sp-btn-tiny--confirm' : ''
                }`}
                disabled={stats.done === 0}
                onClick={() => void handleClearClick('done')}
              >
                {confirmClear === 'done' ? '确认清空?' : '清空已完成'}
              </button>

              <button
                type="button"
                className={`sp-btn-tiny ${
                  confirmClear === 'all' ? 'sp-btn-tiny--confirm' : ''
                }`}
                disabled={stats.total === 0}
                onClick={() => void handleClearClick('all')}
              >
                {confirmClear === 'all' ? '确认清空?' : '清空全部'}
              </button>
            </div>
          </div>

          {filteredPapers.length === 0 ? (
            <div className="sp-empty-state">
              {papers.length === 0 ? (
                <span>
                  队列为空。可在知网检索页勾选文献，或拖拽题录文件至上方导入。
                </span>
              ) : (
                <>
                  <span>当前「{FILTER_TAB_LABELS[filterTab]}」分类下暂无文献</span>
                  {stats.done > 0 && filterTab !== 'done' ? (
                    <button
                      type="button"
                      className="sp-btn-tiny"
                      onClick={() => setFilterTab('done')}
                    >
                      查看已完成 ({stats.done})
                    </button>
                  ) : stats.partial > 0 && filterTab !== 'partial' ? (
                    <button
                      type="button"
                      className="sp-btn-tiny"
                      onClick={() => setFilterTab('partial')}
                    >
                      查看部分完成 ({stats.partial})
                    </button>
                  ) : untouchedCount > 0 && filterTab !== 'pending' ? (
                    <button
                      type="button"
                      className="sp-btn-tiny"
                      onClick={() => setFilterTab('pending')}
                    >
                      查看未完成 ({untouchedCount})
                    </button>
                  ) : stats.failed > 0 && filterTab !== 'failed' ? (
                    <button
                      type="button"
                      className="sp-btn-tiny"
                      onClick={() => setFilterTab('failed')}
                    >
                      查看错误 ({stats.failed})
                    </button>
                  ) : null}
                </>
              )}
            </div>
          ) : (
            <div className="sp-paper-list">
              {filteredPapers.map((paper) => {
                const slots = getPaperSlotSummary(paper, config.targetMode);
                const refFetched = paper.references !== null;
                const refCount = paper.references?.length ?? 0;
                const firstAuthor = paper.authors[0] ?? '';
                const metaParts = [paper.year, paper.source, firstAuthor].filter(
                  (part) => Boolean(part && part.trim()),
                );
                const metaText =
                  metaParts.length > 0 ? metaParts.join(' · ') : '元信息待补全';

                const isExpanded = Boolean(expandedUids[paper.uid]);
                const isAllRefsOpen = Boolean(expandedAllRefsUids[paper.uid]);
                const isActiveFetching =
                  (runtimeState.phase === 'RUNNING' ||
                    runtimeState.phase === 'COOLDOWN') &&
                  runtimeState.currentUid === paper.uid;

                const refBadgeTitle =
                  refFetched &&
                  typeof paper.referenceTotalCount === 'number' &&
                  paper.referenceTotalCount > refCount
                    ? `已抓取 ${refCount} 条（页面标称共 ${paper.referenceTotalCount} 条）`
                    : undefined;

                const issueLine = [
                  paper.year,
                  paper.volume ? `第${paper.volume}卷` : '',
                  paper.issue ? `第${paper.issue}期` : '',
                  paper.pages ? `页码 ${paper.pages}` : '',
                ]
                  .filter(Boolean)
                  .join(' · ');

                return (
                  <article
                    key={paper.uid}
                    className={`sp-paper-card sp-paper-card--${paper.status} ${
                      isExpanded ? 'sp-paper-card--expanded' : ''
                    }`}
                  >
                    <div className="sp-paper-head">
                      <button
                        type="button"
                        className="sp-paper-title-btn"
                        aria-expanded={isExpanded}
                        title={`${paper.title || '(无标题)'}（点击展开/收起全部已获取信息）`}
                        onClick={() => toggleExpandPaper(paper.uid)}
                      >
                        <h2 className="sp-paper-title">
                          {paper.title || '(无标题)'}
                        </h2>
                      </button>

                      <div className="sp-card-head-actions">
                        <button
                          type="button"
                          className="sp-expand-btn"
                          aria-expanded={isExpanded}
                          title={isExpanded ? '收起详情' : '展开查看全部信息与引文'}
                          onClick={() => toggleExpandPaper(paper.uid)}
                        >
                          {isExpanded ? '收起 ▴' : '详情 ▾'}
                        </button>
                        <button
                          type="button"
                          className="sp-delete-btn"
                          aria-label={`删除 ${paper.title || '文献'}`}
                          title="从队列中删除"
                          disabled={deletingUid === paper.uid}
                          onClick={() => void handleDeletePaper(paper.uid)}
                        >
                          ×
                        </button>
                      </div>
                    </div>

                    <div className="sp-paper-meta-row">
                      <span className="sp-paper-meta" title={metaText}>
                        {metaText}
                      </span>
                      <div className="sp-badges">
                        {isActiveFetching && (
                          <span className="sp-badge sp-badge--fetching">
                            抓取中
                          </span>
                        )}
                        {paper.status === 'partial' && (
                          <span className="sp-badge sp-badge--partial">
                            部分完成
                          </span>
                        )}
                        <span
                          className={`sp-badge ${
                            slots.abstract === 'filled'
                              ? 'sp-badge--ok'
                              : slots.abstract === 'confirmed_empty'
                                ? 'sp-badge--empty-x'
                                : 'sp-badge--warn'
                          }`}
                          title={`摘要：${SLOT_STATE_TIP[slots.abstract]}`}
                        >
                          {slots.abstract === 'filled'
                            ? '摘要 ✓'
                            : slots.abstract === 'confirmed_empty'
                              ? '摘要 ×'
                              : '缺摘要'}
                        </span>
                        <span
                          className={`sp-badge ${
                            slots.references === 'filled'
                              ? 'sp-badge--ref-ok'
                              : slots.references === 'skipped'
                                ? 'sp-badge--skipped'
                                : slots.references === 'confirmed_empty'
                                  ? 'sp-badge--empty-x'
                                  : 'sp-badge--pending'
                          }`}
                          title={
                            refBadgeTitle ??
                            `参考文献：${SLOT_STATE_TIP[slots.references]}`
                          }
                        >
                          {slots.references === 'filled'
                            ? `引文: ${refCount} 条`
                            : slots.references === 'skipped'
                              ? '引文: /'
                              : slots.references === 'confirmed_empty'
                                ? '引文: ×'
                                : '引文: 待抓'}
                        </span>
                      </div>
                    </div>

                    {paper.status === 'failed' && (
                      <div className="sp-paper-error">
                        {paper.errorMsg?.trim() || '详情页抓取失败，可点击重试'}
                      </div>
                    )}

                    {/* Expandable Full Inspector Drawer */}
                    {isExpanded && (
                      <div className="sp-detail-drawer">
                        {/* Slot Completeness Matrix */}
                        <div className="sp-slot-bar" aria-label="字段预留位状态">
                          {(
                            [
                              ['标题', slots.title],
                              ['作者', slots.authors],
                              ['来源', slots.sourceYear],
                              ['摘要', slots.abstract],
                              ['关键词', slots.keywords],
                              ['引文', slots.references],
                            ] as Array<[string, SlotState]>
                          ).map(([label, state]) => (
                            <span
                              key={label}
                              className={`sp-slot-chip sp-slot-chip--${state}`}
                              title={`${label}: ${SLOT_STATE_TIP[state]}`}
                            >
                              {label} {SLOT_STATE_SYMBOL[state]}
                            </span>
                          ))}
                        </div>

                        {/* Data provenance & direct CNKI link */}
                        <div className="sp-detail-provenance">
                          <div className="sp-source-tags">
                            {paper.dataSources.map((src) => (
                              <span key={src} className="sp-source-tag">
                                {DATA_SOURCE_LABELS[src] ?? src}
                              </span>
                            ))}
                          </div>
                          {paper.detailUrl && (
                            <a
                              className="sp-detail-link"
                              href={paper.detailUrl}
                              target="_blank"
                              rel="noreferrer"
                            >
                              打开知网原文 ↗
                            </a>
                          )}
                        </div>

                        {/* Bibliographic Metadata Fields */}
                        <dl className="sp-detail-kv">
                          {paper.englishTitle && (
                            <>
                              <dt>英文篇名</dt>
                              <dd>{paper.englishTitle}</dd>
                            </>
                          )}
                          <dt>全部作者</dt>
                          <dd>
                            {paper.authors.length > 0
                              ? paper.authors.join('；')
                              : '（待补全）'}
                          </dd>
                          {paper.institutions && paper.institutions.length > 0 && (
                            <>
                              <dt>作者机构</dt>
                              <dd>{paper.institutions.join('；')}</dd>
                            </>
                          )}
                          <dt>来源期卷</dt>
                          <dd>
                            {[paper.source, issueLine]
                              .filter(Boolean)
                              .join(' · ') || '（待补全）'}
                          </dd>
                          {paper.doi && (
                            <>
                              <dt>DOI</dt>
                              <dd className="sp-mono">{paper.doi}</dd>
                            </>
                          )}
                          {paper.issn && (
                            <>
                              <dt>ISSN</dt>
                              <dd className="sp-mono">{paper.issn}</dd>
                            </>
                          )}
                          {paper.clcCode && (
                            <>
                              <dt>中图类号</dt>
                              <dd className="sp-mono">{paper.clcCode}</dd>
                            </>
                          )}
                          {paper.fund && (
                            <>
                              <dt>基金资助</dt>
                              <dd>{paper.fund}</dd>
                            </>
                          )}
                          {paper.cnkiFilename && (
                            <>
                              <dt>知网标识</dt>
                              <dd className="sp-mono">
                                {[paper.cnkiDbcode, paper.cnkiDbname, paper.cnkiFilename]
                                  .filter(Boolean)
                                  .join(' / ')}
                              </dd>
                            </>
                          )}
                          {(paper.citationCount || paper.downloadCount) && (
                            <>
                              <dt>被引/下载</dt>
                              <dd>
                                被引 {paper.citationCount || '—'} · 下载{' '}
                                {paper.downloadCount || '—'}
                              </dd>
                            </>
                          )}
                        </dl>

                        {/* Keywords */}
                        <div className="sp-detail-block">
                          <div className="sp-detail-block-title">关键词</div>
                          {paper.keywords.length > 0 ? (
                            <div className="sp-kw-list">
                              {paper.keywords.map((kw) => (
                                <span key={kw} className="sp-kw-chip">
                                  {kw}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <div className="sp-detail-empty">
                              {slots.keywords === 'confirmed_empty'
                                ? '已确认知网详情页无关键词'
                                : '待补全'}
                            </div>
                          )}
                        </div>

                        {/* Full Abstract */}
                        <div className="sp-detail-block">
                          <div className="sp-detail-block-title">摘要</div>
                          {paper.abstract.trim() ? (
                            <p className="sp-detail-abstract">
                              {paper.abstract}
                            </p>
                          ) : (
                            <div className="sp-detail-empty">
                              {slots.abstract === 'confirmed_empty'
                                ? '已确认知网详情页无摘要'
                                : '尚未获取摘要（点击“开始获取”将从知网详情页补齐）'}
                            </div>
                          )}
                        </div>

                        {/* Complete Reference List */}
                        <div className="sp-detail-block">
                          <div className="sp-detail-ref-head">
                            <span className="sp-detail-block-title">
                              参考文献
                              {refFetched
                                ? `（已获取 ${refCount} 条${
                                    typeof paper.referenceTotalCount === 'number' &&
                                    paper.referenceTotalCount !== refCount
                                      ? ` / 页面标称 ${paper.referenceTotalCount} 条`
                                      : ''
                                  }）`
                                : '（待获取）'}
                            </span>
                            {refFetched && refCount > 6 && (
                              <button
                                type="button"
                                className="sp-ref-toggle-btn"
                                onClick={() => toggleExpandAllRefs(paper.uid)}
                              >
                                {isAllRefsOpen ? '收起滚动框' : `全部展开 (${refCount})`}
                              </button>
                            )}
                          </div>

                          {paper.references === null ? (
                            <div className="sp-detail-empty">
                              {slots.references === 'skipped'
                                ? '当前为「仅题录摘要」模式，已主动跳过参考文献获取（/）；切回「完整模式」后可补抓'
                                : slots.references === 'confirmed_empty'
                                  ? '已访问知网详情页，确认原文无参考文献（×）'
                                  : '尚未获取参考文献（点击「开始获取」自动补齐）'}
                            </div>
                          ) : paper.references.length === 0 ? (
                            <div className="sp-detail-empty">
                              已确认该文献无参考文献（× · 0 条）
                            </div>
                          ) : (
                            <ol
                              className={`sp-ref-list ${
                                isAllRefsOpen ? 'sp-ref-list--unbounded' : ''
                              }`}
                            >
                              {paper.references.map((ref, idx) => {
                                const subParts = [
                                  ref.authors.join('、'),
                                  ref.source,
                                  ref.year,
                                ].filter(Boolean);
                                return (
                                  <li
                                    key={`${paper.uid}-ref-${idx}`}
                                    className="sp-ref-item"
                                  >
                                    <span className="sp-ref-num">
                                      [{ref.refIndex ?? idx + 1}]
                                    </span>
                                    <div className="sp-ref-body">
                                      {ref.url ? (
                                        <a
                                          className="sp-ref-title sp-ref-title--link"
                                          href={ref.url}
                                          target="_blank"
                                          rel="noreferrer"
                                        >
                                          {ref.title}
                                        </a>
                                      ) : (
                                        <span className="sp-ref-title">
                                          {ref.title}
                                        </span>
                                      )}
                                      {subParts.length > 0 && (
                                        <span className="sp-ref-sub">
                                          {subParts.join(' · ')}
                                        </span>
                                      )}
                                    </div>
                                  </li>
                                );
                              })}
                            </ol>
                          )}
                        </div>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </main>

      {/* Pinned Bottom Export Bar */}
      <footer className="sp-footer">
        {exportFeedback && (
          <div className="sp-export-feedback" role="status">
            ✓ {exportFeedback}
          </div>
        )}
        <div className="sp-export-grid">
          <button
            type="button"
            className="sp-export-btn sp-export-btn--accent"
            disabled={exportablePapers.length === 0}
            title={
              exportablePapers.length > 0
                ? `导出全部「部分完成 + 已完成 + 错误」文献 JSON（共 ${exportablePapers.length} 篇）`
                : '暂无可导出的文献（请先导入或获取）'
            }
            onClick={handleExportJson}
          >
            导出 JSON{exportablePapers.length > 0 ? ` (${exportablePapers.length})` : ''}
          </button>
        </div>
      </footer>
        </>
      )}
    </div>
  );
}

export default App;
