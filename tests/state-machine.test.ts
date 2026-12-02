import { describe, expect, it, vi } from 'vitest';
import {
  HarvesterCoordinator,
  buildCnkiTitleSearchUrl,
  buildKcmsPermanentUrl,
  type ChromeApi,
  type ChromeDownloadDeltaLike,
  type ChromeDownloadItemLike,
  type ChromePortLike,
  type ChromeTabChangeInfoLike,
  type ChromeTabLike,
  type HarvesterDbDeps,
} from '../src/background/service-worker';
import {
  DEFAULT_CRAWLER_CONFIG,
  KEEPALIVE_PORT_NAME,
  STORAGE_KEY_CONFIG,
  STORAGE_KEY_STATE,
  WATCHDOG_ALARM_NAME,
  type CheckedRowSummary,
  type CrawlerConfig,
  type CrawlerRuntimeState,
  type DownloadTaskRecord,
  type ExtRequest,
  type HarvestOutcome,
  type HarvestedDetailPayload,
  type KnownBadgeInfo,
  type KnownStatusQueryItem,
  type PaperRecord,
  type PdfDownloadTriggerOutcome,
  type QueueStats,
  type TargetMode,
  type TitleIndexEntry,
  type TitleSearchLookupOutcome,
} from '../src/shared/types';

function makePaper(overrides: Partial<PaperRecord> & { uid: string; title: string }): PaperRecord {
  const now = overrides.createdAt ?? 1_700_000_000_000;
  return {
    uid: overrides.uid,
    normKey: overrides.normKey ?? overrides.title.toLowerCase(),
    cnkiFilename: overrides.cnkiFilename ?? '',
    cnkiDbname: overrides.cnkiDbname ?? '',
    cnkiDbcode: overrides.cnkiDbcode ?? '',
    cnkiExportId: overrides.cnkiExportId ?? '',
    detailUrl: overrides.detailUrl ?? '',
    itemType: overrides.itemType ?? '期刊',
    title: overrides.title,
    authors: overrides.authors ?? ['张三'],
    year: overrides.year ?? '2024',
    publishDate: overrides.publishDate ?? '2024-05-01',
    source: overrides.source ?? '计算机学报',
    volume: overrides.volume ?? '',
    issue: overrides.issue ?? '',
    pages: overrides.pages ?? '',
    doi: overrides.doi ?? '',
    issn: overrides.issn ?? '',
    fund: overrides.fund ?? '',
    abstract: overrides.abstract ?? '',
    keywords: overrides.keywords ?? [],
    citationCount: overrides.citationCount ?? '12',
    downloadCount: overrides.downloadCount ?? '340',
    references: overrides.references === undefined ? null : overrides.references,
    status: overrides.status ?? 'pending',
    dataSources: overrides.dataSources ?? ['cnki_checkbox'],
    errorMsg: overrides.errorMsg,
    retryCount: overrides.retryCount ?? 0,
    createdAt: now,
    updatedAt: overrides.updatedAt ?? now,
  };
}

function makeDetailPayload(paper: PaperRecord, overrides: Partial<HarvestedDetailPayload> = {}): HarvestedDetailPayload {
  return {
    detailUrl: overrides.detailUrl ?? (paper.detailUrl || `https://kns.cnki.net/kcms2/article/abstract?v=ok_${paper.uid}`),
    cnkiFilename: overrides.cnkiFilename ?? (paper.cnkiFilename || `FN_${paper.uid}`),
    cnkiDbname: overrides.cnkiDbname ?? (paper.cnkiDbname || 'CJFDLAST2024'),
    cnkiDbcode: overrides.cnkiDbcode ?? (paper.cnkiDbcode || 'CJFQ'),
    cnkiExportId: overrides.cnkiExportId ?? paper.cnkiExportId,
    itemType: overrides.itemType ?? '期刊',
    title: overrides.title ?? paper.title,
    authors: overrides.authors ?? ['张三', '李四'],
    year: overrides.year ?? '2024',
    publishDate: overrides.publishDate ?? '2024-05-01',
    source: overrides.source ?? '计算机学报',
    volume: overrides.volume ?? '47',
    issue: overrides.issue ?? '5',
    pages: overrides.pages ?? '101-115',
    doi: overrides.doi ?? `10.1000/${paper.uid}`,
    issn: overrides.issn ?? '0254-4164',
    fund: overrides.fund ?? '国家自然科学基金',
    abstract: overrides.abstract ?? `这是关于《${paper.title}》的完整摘要内容。`,
    keywords: overrides.keywords ?? ['大模型', '知识图谱'],
    citationCount: overrides.citationCount ?? '15',
    references: overrides.references ?? [
      {
        refIndex: 1,
        title: `参考文献 of ${paper.title}`,
        authors: ['王五'],
        source: '软件学报',
        year: '2023',
      },
    ],
    referenceTotalCount: overrides.referenceTotalCount ?? 1,
  };
}

class InMemoryHarvesterDb {
  public readonly records = new Map<string, PaperRecord>();
  public readonly titleIndex = new Map<string, TitleIndexEntry>();
  public readonly downloadTasks = new Map<string, DownloadTaskRecord>();
  public readonly syncEvents: Array<'DB_CHANGED' | 'STATE_CHANGED'> = [];
  public recomputeCalls: TargetMode[] = [];
  public resetStuckCalls = 0;

  constructor(initialPapers: PaperRecord[] = []) {
    for (const p of initialPapers) {
      this.records.set(p.uid, { ...p });
    }
  }

  public asDeps(): HarvesterDbDeps {
    return {
      emitSyncEvent: (type) => {
        this.syncEvents.push(type);
      },
      upsertCheckedSummaries: async (items: CheckedRowSummary[]) => {
        let ts = Date.now();
        for (const item of items) {
          const uid = item.cnkiFilename ? `cnki:${item.cnkiFilename}` : `norm:${item.title}`;
          this.records.set(
            uid,
            makePaper({
              uid,
              title: item.title,
              detailUrl: item.detailUrl,
              cnkiFilename: item.cnkiFilename,
              cnkiDbname: item.cnkiDbname,
              cnkiDbcode: item.cnkiDbcode,
              cnkiExportId: item.cnkiExportId,
              authors: item.authors,
              source: item.source,
              year: item.year,
              publishDate: item.publishDate,
              citationCount: item.citationCount,
              downloadCount: item.downloadCount,
              createdAt: ts++,
            }),
          );
        }
        return this.computeStats();
      },
      removePendingIfPureCheckbox: async (cnkiFilename: string, title: string) => {
        for (const rec of this.records.values()) {
          if (
            (cnkiFilename && rec.cnkiFilename === cnkiFilename) ||
            rec.title === title
          ) {
            if (
              rec.status === 'pending' &&
              rec.dataSources.length === 1 &&
              rec.dataSources[0] === 'cnki_checkbox'
            ) {
              this.records.delete(rec.uid);
              return true;
            }
            return false;
          }
        }
        return false;
      },
      queryKnownStatuses: async (queries: KnownStatusQueryItem[]) => {
        const out: Record<string, KnownBadgeInfo> = {};
        for (const q of queries) {
          const found = Array.from(this.records.values()).find(
            (r) => (q.cnkiFilename && r.cnkiFilename === q.cnkiFilename) || r.title === q.title,
          );
          if (found) {
            out[q.rowId] = {
              uid: found.uid,
              status: found.status,
              refCount: found.references === null ? null : found.references.length,
            };
          }
        }
        return out;
      },
      getNextPendingPaper: async (_mode: TargetMode) => {
        const pending = Array.from(this.records.values())
          .filter((r) => r.status === 'pending')
          .sort((a, b) => a.createdAt - b.createdAt || a.uid.localeCompare(b.uid));
        return pending[0] ? { ...pending[0] } : null;
      },
      markPaperFetching: async (uid: string) => {
        const rec = this.records.get(uid);
        if (rec) {
          this.records.set(uid, { ...rec, status: 'fetching', errorMsg: undefined });
        }
      },
      applyHarvestSuccess: async (uid: string, detail: HarvestedDetailPayload) => {
        const existing = this.records.get(uid);
        const updated: PaperRecord = {
          ...(existing ?? makePaper({ uid, title: detail.title })),
          detailUrl: detail.detailUrl,
          cnkiFilename: detail.cnkiFilename,
          cnkiDbname: detail.cnkiDbname,
          cnkiDbcode: detail.cnkiDbcode,
          abstract: detail.abstract,
          keywords: [...detail.keywords],
          references:
            detail.references === null
              ? (existing?.references ?? null)
              : [...detail.references],
          referenceTotalCount: detail.referenceTotalCount,
          status: 'done',
          errorMsg: undefined,
          dataSources: existing
            ? Array.from(new Set([...existing.dataSources, 'cnki_detail']))
            : ['cnki_detail'],
        };
        this.records.set(uid, updated);
        this.syncEvents.push('DB_CHANGED');
        return updated;
      },
      applyHarvestFailure: async (uid: string, errorMsg: string) => {
        const existing = this.records.get(uid);
        if (existing) {
          this.records.set(uid, {
            ...existing,
            status: 'failed',
            errorMsg,
            retryCount: existing.retryCount + 1,
          });
          this.syncEvents.push('DB_CHANGED');
        }
      },
      getQueueStats: async () => this.computeStats(),
      recomputeAllStatuses: async (mode: TargetMode) => {
        this.recomputeCalls.push(mode);
        return this.computeStats();
      },
      retryFailedPapers: async () => {
        let count = 0;
        for (const [uid, rec] of this.records.entries()) {
          if (rec.status === 'failed') {
            this.records.set(uid, { ...rec, status: 'pending', errorMsg: undefined });
            count += 1;
          }
        }
        return count;
      },
      resetStuckFetchingToPending: async () => {
        this.resetStuckCalls += 1;
        let count = 0;
        for (const [uid, rec] of this.records.entries()) {
          if (rec.status === 'fetching') {
            this.records.set(uid, { ...rec, status: 'pending' });
            count += 1;
          }
        }
        return count;
      },
      lookupTitleIndex: async (title: string) => {
        for (const entry of this.titleIndex.values()) {
          if (entry.title === title) return { ...entry };
        }
        return null;
      },
      upsertTitleIndexEntries: async (inputs) => {
        let inserted = 0;
        let updated = 0;
        for (const inp of inputs) {
          const key = inp.cnkiFilename
            ? `cnki:${inp.cnkiFilename.toUpperCase()}`
            : `title:${inp.title}`;
          const exists = this.titleIndex.has(key);
          this.titleIndex.set(key, {
            key,
            title: inp.title,
            cnkiFilename: inp.cnkiFilename ?? '',
            cnkiDbcode: inp.cnkiDbcode ?? '',
            cnkiDbname: inp.cnkiDbname ?? '',
            lastDetailUrl: inp.lastDetailUrl ?? '',
            updatedAt: inp.updatedAt ?? Date.now(),
          });
          if (exists) updated += 1;
          else inserted += 1;
        }
        return { totalParsed: inputs.length, inserted, updated };
      },
      getNextPendingDownloadTask: async () => {
        const pending = Array.from(this.downloadTasks.values())
          .filter((t) => t.status === 'pending')
          .sort((a, b) => a.createdAt - b.createdAt);
        return pending[0] ? { ...pending[0] } : null;
      },
      updateDownloadTaskResult: async (id, patch) => {
        const existing = this.downloadTasks.get(id);
        if (!existing) return null;
        const next: DownloadTaskRecord = { ...existing, ...patch };
        this.downloadTasks.set(id, next);
        this.syncEvents.push('DB_CHANGED');
        return next;
      },
      retryFailedDownloadTasks: async () => {
        let count = 0;
        for (const [id, t] of this.downloadTasks.entries()) {
          if (t.status === 'failed') {
            this.downloadTasks.set(id, { ...t, status: 'pending', errorMsg: undefined });
            count += 1;
          }
        }
        return count;
      },
    };
  }

  public computeStats(): QueueStats {
    const stats: QueueStats = {
      total: this.records.size,
      pending: 0,
      partial: 0,
      fetching: 0,
      done: 0,
      failed: 0,
    };
    for (const rec of this.records.values()) {
      stats[rec.status] += 1;
    }
    return stats;
  }
}

interface FakeChromeOptions {
  storageMap?: Map<string, unknown>;
  tabsMap?: Map<number, { id: number; windowId: number; url: string; status: string }>;
  windowsMap?: Map<number, { id: number; focused: boolean; tabIds: number[] }>;
  onNavigate?: (requestedUrl: string, tabId: number) => { finalUrl?: string; skipComplete?: boolean } | void;
  onSendMessage?: (
    tabId: number,
    message: ExtRequest,
    tabUrl: string,
  ) =>
    | Promise<HarvestOutcome | TitleSearchLookupOutcome | PdfDownloadTriggerOutcome | undefined>
    | HarvestOutcome
    | TitleSearchLookupOutcome
    | PdfDownloadTriggerOutcome
    | undefined;
}

function createFakeChrome(options: FakeChromeOptions = {}) {
  const storageMap = options.storageMap ?? new Map<string, unknown>();
  const tabsMap =
    options.tabsMap ??
    new Map<number, { id: number; windowId: number; url: string; status: string }>();
  const windowsMap =
    options.windowsMap ??
    new Map<number, { id: number; focused: boolean; tabIds: number[] }>();

  let nextWindowId = 100;
  let nextTabId = 200;

  const windowsCreateCalls: Array<Record<string, unknown>> = [];
  const windowsUpdateCalls: Array<{ windowId: number; updateInfo: { focused?: boolean } }> = [];
  const tabsUpdateCalls: Array<{ tabId: number; url?: string }> = [];
  const sentMessages: Array<{ tabId: number; message: unknown; tabUrl: string }> = [];
  const createdAlarms: Array<{ name: string; alarmInfo: Record<string, unknown> }> = [];
  const clearedAlarms: string[] = [];
  const sidePanelBehaviorCalls: Array<{ openPanelOnActionClick?: boolean }> = [];

  const tabUpdatedListeners = new Set<
    (tabId: number, changeInfo: ChromeTabChangeInfoLike, tab: ChromeTabLike) => void
  >();
  const tabRemovedListeners = new Set<
    (tabId: number, removeInfo?: { windowId?: number; isWindowClosing?: boolean }) => void
  >();
  const windowRemovedListeners = new Set<(windowId: number) => void>();
  const alarmListeners = new Set<(alarm: { name: string }) => void>();
  const messageListeners = new Set<
    (
      message: unknown,
      sender: unknown,
      sendResponse: (response?: unknown) => void,
    ) => boolean | void
  >();
  const connectListeners = new Set<(port: ChromePortLike) => void>();

  const emitTabUpdated = (
    tabId: number,
    changeInfo: ChromeTabChangeInfoLike,
    tabOverride?: ChromeTabLike,
  ) => {
    const existing = tabsMap.get(tabId);
    const mergedTab: ChromeTabLike = {
      id: tabId,
      windowId: existing?.windowId,
      url: tabOverride?.url ?? changeInfo.url ?? existing?.url ?? '',
      status: tabOverride?.status ?? changeInfo.status ?? existing?.status ?? 'complete',
    };
    if (existing) {
      if (mergedTab.url !== undefined) existing.url = mergedTab.url;
      if (mergedTab.status !== undefined) existing.status = mergedTab.status;
    }
    for (const cb of Array.from(tabUpdatedListeners)) {
      cb(tabId, changeInfo, mergedTab);
    }
  };

  const emitTabRemoved = (tabId: number) => {
    const existing = tabsMap.get(tabId);
    tabsMap.delete(tabId);
    if (existing) {
      const win = windowsMap.get(existing.windowId);
      if (win) {
        win.tabIds = win.tabIds.filter((id) => id !== tabId);
      }
    }
    for (const cb of Array.from(tabRemovedListeners)) {
      cb(tabId, { windowId: existing?.windowId, isWindowClosing: false });
    }
  };

  const emitWindowRemoved = (windowId: number) => {
    const win = windowsMap.get(windowId);
    windowsMap.delete(windowId);
    if (win) {
      for (const tid of win.tabIds) {
        tabsMap.delete(tid);
      }
    }
    for (const cb of Array.from(windowRemovedListeners)) {
      cb(windowId);
    }
  };

  const emitAlarm = (name: string) => {
    for (const cb of Array.from(alarmListeners)) {
      cb({ name });
    }
  };

  const dispatchRuntimeMessage = (message: unknown): Promise<unknown> => {
    return new Promise((resolve, reject) => {
      let handled = false;
      for (const cb of Array.from(messageListeners)) {
        const ret = cb(message, {}, (resp) => {
          resolve(resp);
        });
        if (ret === true) {
          handled = true;
          break;
        }
      }
      if (!handled) {
        reject(new Error('No runtime.onMessage listener handled the message'));
      }
    });
  };

  const emitConnect = (port: ChromePortLike) => {
    for (const cb of Array.from(connectListeners)) {
      cb(port);
    }
  };

  const api: ChromeApi = {
    storage: {
      local: {
        get: async (keys) => {
          const keyList = Array.isArray(keys) ? keys : [keys];
          const res: Record<string, unknown> = {};
          for (const k of keyList) {
            if (storageMap.has(k)) {
              res[k] = structuredClone(storageMap.get(k));
            }
          }
          return res;
        },
        set: async (items) => {
          for (const [k, v] of Object.entries(items)) {
            storageMap.set(k, structuredClone(v));
          }
        },
      },
    },
    windows: {
      create: async (createData) => {
        windowsCreateCalls.push({ ...createData });
        const windowId = ++nextWindowId;
        const tabId = ++nextTabId;
        const url = createData.url ?? 'about:blank';
        tabsMap.set(tabId, { id: tabId, windowId, url, status: 'complete' });
        windowsMap.set(windowId, {
          id: windowId,
          focused: createData.focused ?? true,
          tabIds: [tabId],
        });
        return {
          id: windowId,
          tabs: [{ id: tabId, windowId, url, status: 'complete' }],
        };
      },
      update: async (windowId, updateInfo) => {
        windowsUpdateCalls.push({ windowId, updateInfo: { ...updateInfo } });
        const win = windowsMap.get(windowId);
        if (!win) {
          throw new Error(`No window with id: ${windowId}`);
        }
        if (typeof updateInfo.focused === 'boolean') {
          win.focused = updateInfo.focused;
        }
        return { id: windowId, focused: win.focused };
      },
      onRemoved: {
        addListener: (cb) => windowRemovedListeners.add(cb),
        removeListener: (cb) => windowRemovedListeners.delete(cb),
      },
    },
    tabs: {
      get: async (tabId) => {
        const tab = tabsMap.get(tabId);
        if (!tab) {
          throw new Error(`No tab with id: ${tabId}`);
        }
        return { ...tab };
      },
      update: async (tabId, updateProperties) => {
        const tab = tabsMap.get(tabId);
        if (!tab) {
          throw new Error(`No tab with id: ${tabId}`);
        }
        tabsUpdateCalls.push({ tabId, url: updateProperties.url });
        const requestedUrl = updateProperties.url ?? tab.url;
        const navResult = options.onNavigate?.(requestedUrl, tabId);
        const finalUrl = navResult?.finalUrl ?? requestedUrl;

        tab.url = finalUrl;
        tab.status = 'loading';

        if (!navResult?.skipComplete) {
          queueMicrotask(() => {
            if (!tabsMap.has(tabId)) return;
            emitTabUpdated(tabId, { status: 'complete', url: finalUrl }, { id: tabId, windowId: tab.windowId, url: finalUrl, status: 'complete' });
          });
        }

        return { ...tab };
      },
      sendMessage: async (tabId, message) => {
        const tab = tabsMap.get(tabId);
        if (!tab) {
          throw new Error(`No tab with id: ${tabId}`);
        }
        sentMessages.push({ tabId, message, tabUrl: tab.url });
        if (options.onSendMessage) {
          return options.onSendMessage(tabId, message as ExtRequest, tab.url);
        }
        return undefined;
      },
      onUpdated: {
        addListener: (cb) => tabUpdatedListeners.add(cb),
        removeListener: (cb) => tabUpdatedListeners.delete(cb),
      },
      onRemoved: {
        addListener: (cb) => tabRemovedListeners.add(cb),
        removeListener: (cb) => tabRemovedListeners.delete(cb),
      },
    },
    alarms: {
      create: async (name, alarmInfo) => {
        createdAlarms.push({ name, alarmInfo: { ...alarmInfo } });
      },
      clear: async (name) => {
        clearedAlarms.push(name);
        return true;
      },
      onAlarm: {
        addListener: (cb) => alarmListeners.add(cb),
        removeListener: (cb) => alarmListeners.delete(cb),
      },
    },
    runtime: {
      onMessage: {
        addListener: (cb) => messageListeners.add(cb),
        removeListener: (cb) => messageListeners.delete(cb),
      },
      onConnect: {
        addListener: (cb) => connectListeners.add(cb),
        removeListener: (cb) => connectListeners.delete(cb),
      },
    },
    sidePanel: {
      setPanelBehavior: async (behavior) => {
        sidePanelBehaviorCalls.push({ ...behavior });
      },
    },
  };

  return {
    api,
    storageMap,
    tabsMap,
    windowsMap,
    windowsCreateCalls,
    windowsUpdateCalls,
    tabsUpdateCalls,
    sentMessages,
    createdAlarms,
    clearedAlarms,
    sidePanelBehaviorCalls,
    emitTabUpdated,
    emitTabRemoved,
    emitWindowRemoved,
    emitAlarm,
    dispatchRuntimeMessage,
    emitConnect,
  };
}

describe('HarvesterCoordinator State Machine & MV3 Orchestration', () => {
  it('1. Single unfocused worker window + single active tab reuse across 5 papers with jittered delays in [minDelayMs, maxDelayMs]', async () => {
    const papers = [1, 2, 3, 4, 5].map((n) =>
      makePaper({
        uid: `cnki:PAPER_00${n}`,
        cnkiFilename: `PAPER_00${n}`,
        cnkiDbcode: 'CJFQ',
        cnkiDbname: 'CJFDLAST2024',
        title: `测试论文标题 ${n}`,
        detailUrl: `https://kns.cnki.net/kcms2/article/abstract?v=sig_${n}`,
        createdAt: 1000 + n,
      }),
    );

    const db = new InMemoryHarvesterDb(papers);
    const recordedSleeps: Array<{ ms: number; phase: string; nextFetchAt: number | null }> = [];
    const randomSequence = [0.0, 0.25, 0.75, 0.99999];
    let randomIdx = 0;
    let fakeNow = 1_700_000_000_000;

    const fakeChrome = createFakeChrome({
      onSendMessage: (_tabId, msg) => {
        if (msg.type === 'HARVEST_DETAIL') {
          const target = db.records.get(msg.uid)!;
          return { outcome: 'SUCCESS', detail: makeDetailPayload(target) };
        }
        return undefined;
      },
    });

    const coordinator = new HarvesterCoordinator({
      chrome: fakeChrome.api,
      db: db.asDeps(),
      now: () => fakeNow,
      random: () => randomSequence[randomIdx++ % randomSequence.length]!,
      sleep: async (ms) => {
        const snapshot = coordinator.getState();
        recordedSleeps.push({
          ms,
          phase: snapshot.phase,
          nextFetchAt: snapshot.nextFetchAt,
        });
        fakeNow += ms;
      },
    });

    coordinator.attachListeners();
    await coordinator.handleMessage({
      type: 'CRAWLER_COMMAND',
      command: 'UPDATE_CONFIG',
      configPatch: {
        minDelayMs: 1800,
        maxDelayMs: 3500,
        batchCooldownEvery: 25,
        batchCooldownMs: 15000,
      },
    });

    await coordinator.handleMessage({
      type: 'CRAWLER_COMMAND',
      command: 'START',
    });
    await coordinator.waitForLoopIdle();

    // 1x unfocused normal window created
    expect(fakeChrome.windowsCreateCalls).toHaveLength(1);
    expect(fakeChrome.windowsCreateCalls[0]).toMatchObject({
      type: 'normal',
      width: 1000,
      height: 780,
      focused: false,
    });

    // 5x tabs.update calls all targeting the exact same single worker tab
    expect(fakeChrome.tabsUpdateCalls).toHaveLength(5);
    const uniqueTabIds = new Set(fakeChrome.tabsUpdateCalls.map((c) => c.tabId));
    expect(uniqueTabIds.size).toBe(1);
    expect(fakeChrome.tabsUpdateCalls.map((c) => c.url)).toEqual(
      papers.map((p) => p.detailUrl),
    );

    // 4 jittered cooldown sleeps between the 5 papers, all within [1800, 3500]
    expect(recordedSleeps).toHaveLength(4);
    for (const s of recordedSleeps) {
      expect(s.phase).toBe('COOLDOWN');
      expect(s.ms).toBeGreaterThanOrEqual(1800);
      expect(s.ms).toBeLessThanOrEqual(3500);
      expect(s.nextFetchAt).not.toBeNull();
    }
    // Verify jitter actually spans boundaries with our deterministic random sequence
    expect(recordedSleeps[0]!.ms).toBe(1800);
    expect(recordedSleeps[3]!.ms).toBe(3500);

    // Watchdog alarm scheduled during session and cleared on completion
    expect(fakeChrome.createdAlarms.some((a) => a.name === WATCHDOG_ALARM_NAME)).toBe(true);
    expect(fakeChrome.clearedAlarms).toContain(WATCHDOG_ALARM_NAME);
    expect(fakeChrome.sidePanelBehaviorCalls).toEqual([{ openPanelOnActionClick: true }]);

    // Final queue & coordinator state
    expect(db.computeStats()).toEqual({
      total: 5,
      pending: 0,
      partial: 0,
      fetching: 0,
      done: 5,
      failed: 0,
    });
    expect(coordinator.getState().phase).toBe('IDLE');
    expect(coordinator.getState().processedInSession).toBe(5);
    coordinator.dispose();
  });

  it('2. 3-tier URL fallback cascade: Level 1 expired -> Level 2 KCMS permanent URL succeeds; external import without cnkiFilename -> Level 3 kns8s/search + FIND_TITLE_MATCH_IN_SEARCH -> detail succeeds; NOT_FOUND marks failed', async () => {
    const expiredPaper = makePaper({
      uid: 'cnki:EXPIRED_001',
      cnkiFilename: 'EXPIRED_001',
      cnkiDbcode: 'CJFQ',
      cnkiDbname: 'CJFDLAST2024',
      title: '带有过期签名的论文',
      detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=EXPIRED_SIG',
      createdAt: 1001,
    });

    const externalPaper = makePaper({
      uid: 'norm:external_llm_kg',
      cnkiFilename: '',
      cnkiDbcode: '',
      cnkiDbname: '',
      detailUrl: '',
      title: '基于大语言模型的知识图谱构建研究',
      dataSources: ['external_import'],
      createdAt: 1002,
    });

    const notFoundPaper = makePaper({
      uid: 'norm:not_found_paper',
      cnkiFilename: '',
      cnkiDbcode: '',
      cnkiDbname: '',
      detailUrl: '',
      title: '知网中绝对不存在的一篇虚构文献',
      dataSources: ['external_import'],
      createdAt: 1003,
    });

    const expectedLevel2Url = buildKcmsPermanentUrl(
      'CJFQ',
      'CJFDLAST2024',
      'EXPIRED_001',
    );
    const expectedLevel3SearchUrl = buildCnkiTitleSearchUrl(externalPaper.title);
    const expectedNotFoundSearchUrl = buildCnkiTitleSearchUrl(notFoundPaper.title);
    const level3MatchedDetailUrl =
      'https://kns.cnki.net/kcms2/article/abstract?v=FRESH_FROM_SEARCH_002';

    const db = new InMemoryHarvesterDb([expiredPaper, externalPaper, notFoundPaper]);

    const fakeChrome = createFakeChrome({
      onNavigate: (requestedUrl) => {
        // Simulate CNKI 302 redirect from KCMS/detail/detail.aspx -> kcms2/article/abstract
        if (requestedUrl === expectedLevel2Url) {
          return {
            finalUrl:
              'https://kns.cnki.net/kcms2/article/abstract?v=REDIRECTED_PERMANENT_001',
          };
        }
        return undefined;
      },
      onSendMessage: (_tabId, msg, tabUrl) => {
        if (msg.type === 'HARVEST_DETAIL') {
          if (tabUrl.includes('v=EXPIRED_SIG')) {
            return {
              outcome: 'EXPIRED_OR_INVALID_URL',
              reason: 'v= 参数签名已过期',
            };
          }
          if (tabUrl.includes('v=REDIRECTED_PERMANENT_001')) {
            return {
              outcome: 'SUCCESS',
              detail: makeDetailPayload(expiredPaper, {
                detailUrl: tabUrl,
              }),
            };
          }
          if (tabUrl === level3MatchedDetailUrl) {
            return {
              outcome: 'SUCCESS',
              detail: makeDetailPayload(externalPaper, {
                detailUrl: tabUrl,
                cnkiFilename: 'EXT_MATCHED_002',
                cnkiDbcode: 'CJFQ',
                cnkiDbname: 'CJFDLAST2024',
              }),
            };
          }
        }

        if (msg.type === 'FIND_TITLE_MATCH_IN_SEARCH') {
          if (msg.targetTitle === externalPaper.title) {
            return {
              outcome: 'FOUND',
              row: {
                title: externalPaper.title,
                detailUrl: level3MatchedDetailUrl,
                cnkiExportId: 'CJFQ!EXT_MATCHED_002!1!0',
                cnkiFilename: 'EXT_MATCHED_002',
                cnkiDbname: 'CJFDLAST2024',
                cnkiDbcode: 'CJFQ',
                authors: ['陈六'],
                source: '计算机研究与发展',
                year: '2024',
                publishDate: '2024-06-01',
                citationCount: '8',
                downloadCount: '220',
              },
            };
          }
          return {
            outcome: 'NOT_FOUND',
            reason: '无同名检索结果',
          };
        }

        return undefined;
      },
    });

    const coordinator = new HarvesterCoordinator({
      chrome: fakeChrome.api,
      db: db.asDeps(),
      sleep: async () => {},
    });

    await coordinator.start();
    await coordinator.waitForLoopIdle();

    // Verify exact navigation URL sequence across all 3 tiers:
    // Paper 1: Level 1 expired -> Level 2 permanent KCMS URL
    // Paper 2: Level 3 kns8s/search?kw=...&korder=TI -> matched detailUrl
    // Paper 3: Level 3 kns8s/search?kw=...&korder=TI -> NOT_FOUND
    expect(fakeChrome.tabsUpdateCalls.map((c) => c.url)).toEqual([
      expiredPaper.detailUrl,
      expectedLevel2Url,
      expectedLevel3SearchUrl,
      level3MatchedDetailUrl,
      expectedNotFoundSearchUrl,
    ]);

    // Verify FIND_TITLE_MATCH_IN_SEARCH was sent for externalPaper
    expect(
      fakeChrome.sentMessages.some(
        (m) =>
          (m.message as ExtRequest).type === 'FIND_TITLE_MATCH_IN_SEARCH' &&
          (m.message as Extract<ExtRequest, { type: 'FIND_TITLE_MATCH_IN_SEARCH' }>).targetTitle ===
            externalPaper.title,
      ),
    ).toBe(true);

    // Verify DB statuses
    expect(db.records.get(expiredPaper.uid)?.status).toBe('done');
    expect(db.records.get(externalPaper.uid)?.status).toBe('done');
    expect(db.records.get(externalPaper.uid)?.cnkiFilename).toBe('EXT_MATCHED_002');
    expect(db.records.get(notFoundPaper.uid)?.status).toBe('failed');
    expect(db.records.get(notFoundPaper.uid)?.errorMsg).toBe('知网未检索到同名文献');
    expect(coordinator.getState().phase).toBe('IDLE');
    coordinator.dispose();
  });

  it('3. CAPTCHA pause & zero-skip auto-resume: paper #2 triggers CAPTCHA_REQUIRED -> pauses, focuses worker window, keeps paper #2 pending -> tab URL clears /verify/ -> auto-resumes and harvests paper #2 AND paper #3', async () => {
    const p1 = makePaper({
      uid: 'cnki:CAP_1',
      cnkiFilename: 'CAP_1',
      cnkiDbcode: 'CJFQ',
      title: '第一篇正常文献',
      detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=cap_1',
      createdAt: 1001,
    });
    const p2 = makePaper({
      uid: 'cnki:CAP_2',
      cnkiFilename: 'CAP_2',
      cnkiDbcode: 'CJFQ',
      title: '第二篇触发验证码文献',
      detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=cap_2',
      createdAt: 1002,
    });
    const p3 = makePaper({
      uid: 'cnki:CAP_3',
      cnkiFilename: 'CAP_3',
      cnkiDbcode: 'CJFQ',
      title: '第三篇后续文献',
      detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=cap_3',
      createdAt: 1003,
    });

    const db = new InMemoryHarvesterDb([p1, p2, p3]);
    let p2CaptchaTriggeredOnce = false;
    const harvestedOrder: string[] = [];

    const fakeChrome = createFakeChrome({
      onSendMessage: (_tabId, msg) => {
        if (msg.type === 'HARVEST_DETAIL') {
          if (msg.uid === p2.uid && !p2CaptchaTriggeredOnce) {
            p2CaptchaTriggeredOnce = true;
            return {
              outcome: 'CAPTCHA_REQUIRED',
              currentUrl: 'https://kns.cnki.net/verify/home?type=slider',
            };
          }
          const target = db.records.get(msg.uid)!;
          harvestedOrder.push(msg.uid);
          return {
            outcome: 'SUCCESS',
            detail: makeDetailPayload(target),
          };
        }
        return undefined;
      },
    });

    const coordinator = new HarvesterCoordinator({
      chrome: fakeChrome.api,
      db: db.asDeps(),
      sleep: async () => {},
    });
    coordinator.attachListeners();

    await coordinator.start();
    await coordinator.waitForLoopIdle();

    // After CAPTCHA on paper #2:
    const pausedState = coordinator.getState();
    expect(pausedState.phase).toBe('PAUSED_CAPTCHA');
    expect(pausedState.statusMessage).toContain('安全验证');
    expect(pausedState.workerWindowId).not.toBeNull();
    expect(pausedState.workerTabId).not.toBeNull();
    expect(coordinator.isRunning()).toBe(false);

    // Worker window MUST have been focused so the user can solve the slider CAPTCHA
    expect(fakeChrome.windowsUpdateCalls).toContainEqual({
      windowId: pausedState.workerWindowId!,
      updateInfo: { focused: true },
    });

    // ZERO-SKIP GUARANTEE: paper #2 stays 'pending' (NOT failed, NOT fetching!)
    expect(db.records.get(p1.uid)?.status).toBe('done');
    expect(db.records.get(p2.uid)?.status).toBe('pending');
    expect(db.records.get(p2.uid)?.retryCount).toBe(0);
    expect(db.records.get(p3.uid)?.status).toBe('pending');

    // While URL is still on /verify/ or captcha, tab updates MUST NOT resume
    fakeChrome.emitTabUpdated(pausedState.workerTabId!, {
      status: 'complete',
      url: 'https://kns.cnki.net/verify/slider?step=2',
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(coordinator.getState().phase).toBe('PAUSED_CAPTCHA');

    // Simulate user solving slider CAPTCHA -> CNKI redirects back to normal cnki.net page
    fakeChrome.emitTabUpdated(pausedState.workerTabId!, {
      status: 'complete',
      url: 'https://kns.cnki.net/kcms2/article/abstract?v=verified_ok',
    });

    // Wait for auto-resumed loop to finish harvesting paper #2 AND paper #3
    await new Promise((r) => setTimeout(r, 20));
    await coordinator.waitForLoopIdle();

    expect(harvestedOrder).toEqual([p1.uid, p2.uid, p3.uid]);
    expect(db.computeStats()).toEqual({
      total: 3,
      pending: 0,
      partial: 0,
      fetching: 0,
      done: 3,
      failed: 0,
    });
    expect(coordinator.getState().phase).toBe('IDLE');
    coordinator.dispose();
  });

  it('4. Batch cooldown trigger: batchCooldownEvery = 2 triggers COOLDOWN for batchCooldownMs after 2nd paper', async () => {
    const papers = [1, 2, 3].map((n) =>
      makePaper({
        uid: `cnki:BATCH_${n}`,
        cnkiFilename: `BATCH_${n}`,
        cnkiDbcode: 'CJFQ',
        title: `批次休眠测试文献 ${n}`,
        detailUrl: `https://kns.cnki.net/kcms2/article/abstract?v=batch_${n}`,
        createdAt: 1000 + n,
      }),
    );

    const db = new InMemoryHarvesterDb(papers);
    let fakeNow = 1_700_000_100_000;
    const sleepTrace: Array<{
      ms: number;
      phase: string;
      processedInSession: number;
      nextFetchAt: number | null;
      expectedNextFetchAt: number;
    }> = [];

    const fakeChrome = createFakeChrome({
      onSendMessage: (_tabId, msg) => {
        if (msg.type === 'HARVEST_DETAIL') {
          const target = db.records.get(msg.uid)!;
          return { outcome: 'SUCCESS', detail: makeDetailPayload(target) };
        }
        return undefined;
      },
    });

    const coordinator = new HarvesterCoordinator({
      chrome: fakeChrome.api,
      db: db.asDeps(),
      now: () => fakeNow,
      random: () => 0.5,
      sleep: async (ms) => {
        const st = coordinator.getState();
        sleepTrace.push({
          ms,
          phase: st.phase,
          processedInSession: st.processedInSession,
          nextFetchAt: st.nextFetchAt,
          expectedNextFetchAt: fakeNow + ms,
        });
        fakeNow += ms;
      },
    });

    await coordinator.handleMessage({
      type: 'CRAWLER_COMMAND',
      command: 'UPDATE_CONFIG',
      configPatch: {
        minDelayMs: 1000,
        maxDelayMs: 2000,
        batchCooldownEvery: 2,
        batchCooldownMs: 12000,
      },
    });

    await coordinator.start();
    await coordinator.waitForLoopIdle();

    // Sleep #1 (after 1st paper): regular jittered delay in [1000, 2000]
    // Sleep #2 (after 2nd paper): batchCooldownEvery = 2 -> exact batchCooldownMs = 12000!
    // After 3rd (last) paper: no sleep
    expect(sleepTrace).toHaveLength(2);

    expect(sleepTrace[0]).toMatchObject({
      phase: 'COOLDOWN',
      processedInSession: 1,
      nextFetchAt: sleepTrace[0]!.expectedNextFetchAt,
    });
    expect(sleepTrace[0]!.ms).toBeGreaterThanOrEqual(1000);
    expect(sleepTrace[0]!.ms).toBeLessThanOrEqual(2000);

    expect(sleepTrace[1]).toEqual({
      ms: 12000,
      phase: 'COOLDOWN',
      processedInSession: 2,
      nextFetchAt: sleepTrace[1]!.expectedNextFetchAt,
      expectedNextFetchAt: sleepTrace[1]!.expectedNextFetchAt,
    });

    expect(db.computeStats().done).toBe(3);
    expect(coordinator.getState().phase).toBe('IDLE');
    coordinator.dispose();
  });

  it('5. Service Worker restart/alarm recovery: fresh HarvesterCoordinator with persisted storage.local + db recovers on WATCHDOG_ALARM_NAME and finishes remaining paper', async () => {
    const p1 = makePaper({
      uid: 'cnki:RECOVER_1',
      cnkiFilename: 'RECOVER_1',
      cnkiDbcode: 'CJFQ',
      title: '重启前已完成的文献',
      detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=rec_1',
      status: 'done',
      references: [],
      createdAt: 1001,
    });
    const p2 = makePaper({
      uid: 'cnki:RECOVER_2',
      cnkiFilename: 'RECOVER_2',
      cnkiDbcode: 'CJFQ',
      title: '重启前中断残留 fetching 的文献',
      detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=rec_2',
      status: 'fetching',
      createdAt: 1002,
    });
    const p3 = makePaper({
      uid: 'cnki:RECOVER_3',
      cnkiFilename: 'RECOVER_3',
      cnkiDbcode: 'CJFQ',
      title: '重启后待采集的剩余文献',
      detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=rec_3',
      status: 'pending',
      createdAt: 1003,
    });

    const persistedDb = new InMemoryHarvesterDb([p1, p2, p3]);
    const persistedStorage = new Map<string, unknown>();

    // Persist state as if previous Service Worker instance died during COOLDOWN / RUNNING
    const persistedConfig: CrawlerConfig = {
      ...DEFAULT_CRAWLER_CONFIG,
      minDelayMs: 100,
      maxDelayMs: 200,
    };
    const persistedRuntimeState: CrawlerRuntimeState = {
      phase: 'COOLDOWN',
      currentUid: null,
      currentTitle: null,
      processedInSession: 1,
      dailyFetchDate: '',
      dailyFetchCount: 0,
      workerWindowId: 999, // Stale window ID that no longer exists after restart
      workerTabId: 888, // Stale tab ID that no longer exists after restart
      statusMessage: '等待限速间隔',
      nextFetchAt: Date.now() - 5000,
    };
    persistedStorage.set(STORAGE_KEY_CONFIG, persistedConfig);
    persistedStorage.set(STORAGE_KEY_STATE, persistedRuntimeState);

    const fakeChrome = createFakeChrome({
      storageMap: persistedStorage,
      onSendMessage: (_tabId, msg) => {
        if (msg.type === 'HARVEST_DETAIL') {
          const target = persistedDb.records.get(msg.uid)!;
          return {
            outcome: 'SUCCESS',
            detail: makeDetailPayload(target),
          };
        }
        return undefined;
      },
    });

    // Instantiate a completely fresh HarvesterCoordinator (simulating cold MV3 SW restart)
    const freshCoordinator = new HarvesterCoordinator({
      chrome: fakeChrome.api,
      db: persistedDb.asDeps(),
      sleep: async () => {},
    });
    freshCoordinator.attachListeners();

    // Unrelated alarm must be ignored
    fakeChrome.emitAlarm('some_other_alarm');
    expect(freshCoordinator.isRunning()).toBe(false);

    // Fire WATCHDOG_ALARM_NAME via Chrome alarm listener
    fakeChrome.emitAlarm(WATCHDOG_ALARM_NAME);
    await new Promise((r) => setTimeout(r, 20));
    await freshCoordinator.waitForLoopIdle();

    // Stuck fetching paper #2 was reset to pending & harvested, along with pending paper #3!
    expect(persistedDb.resetStuckCalls).toBeGreaterThanOrEqual(1);
    expect(persistedDb.computeStats()).toEqual({
      total: 3,
      pending: 0,
      partial: 0,
      fetching: 0,
      done: 3,
      failed: 0,
    });
    expect(freshCoordinator.getState().phase).toBe('IDLE');
    expect(freshCoordinator.getState().processedInSession).toBe(3);
    // Stale tab/window ID gracefully fell back to creating a fresh unfocused worker window
    expect(fakeChrome.windowsCreateCalls).toHaveLength(1);
    expect(fakeChrome.windowsCreateCalls[0]).toMatchObject({ focused: false });
    freshCoordinator.dispose();
  });

  it('6. PAUSE cancels in-flight cooldown sleep immediately; worker tab removal gracefully pauses and resets fetching; message routing & keepalive port work cleanly', async () => {
    const p1 = makePaper({
      uid: 'cnki:CTL_1',
      cnkiFilename: 'CTL_1',
      cnkiDbcode: 'CJFQ',
      title: '控制流测试文献 1',
      detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=ctl_1',
      createdAt: 1001,
    });
    const p2 = makePaper({
      uid: 'cnki:CTL_2',
      cnkiFilename: 'CTL_2',
      cnkiDbcode: 'CJFQ',
      title: '控制流测试文献 2',
      detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=ctl_2',
      createdAt: 1002,
    });

    const db = new InMemoryHarvesterDb([p1, p2]);
    let sleepStartedResolve: (() => void) | null = null;
    const sleepStarted = new Promise<void>((resolve) => {
      sleepStartedResolve = resolve;
    });
    let sleepWasAborted = false;

    const fakeChrome = createFakeChrome({
      onSendMessage: (_tabId, msg) => {
        if (msg.type === 'HARVEST_DETAIL') {
          const target = db.records.get(msg.uid)!;
          return { outcome: 'SUCCESS', detail: makeDetailPayload(target) };
        }
        return undefined;
      },
    });

    const coordinator = new HarvesterCoordinator({
      chrome: fakeChrome.api,
      db: db.asDeps(),
      sleep: (_ms, signal) =>
        new Promise<void>((resolve, reject) => {
          sleepStartedResolve?.();
          if (signal?.aborted) {
            sleepWasAborted = true;
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
            return;
          }
          signal?.addEventListener(
            'abort',
            () => {
              sleepWasAborted = true;
              const err = new Error('Aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
          // Would otherwise never resolve in this test
          void resolve;
        }),
    });
    coordinator.attachListeners();

    // Test keepalive port via chrome.runtime.onConnect
    const portMessages: unknown[] = [];
    const portMsgListeners: Array<(m: unknown) => void> = [];
    const portDisconnectListeners: Array<() => void> = [];
    const fakePort: ChromePortLike = {
      name: KEEPALIVE_PORT_NAME,
      postMessage: (m) => portMessages.push(m),
      onMessage: { addListener: (cb) => portMsgListeners.push(cb) },
      onDisconnect: { addListener: (cb) => portDisconnectListeners.push(cb) },
    };
    fakeChrome.emitConnect(fakePort);
    portMsgListeners[0]!({ type: 'PING' });
    expect(portMessages).toHaveLength(1);
    expect((portMessages[0] as { type: string }).type).toBe('PONG');
    portDisconnectListeners[0]!();

    // Test runtime.onMessage routing for QUERY_KNOWN_STATUS and UPDATE_CONFIG (targetMode switch)
    const known = (await fakeChrome.dispatchRuntimeMessage({
      type: 'QUERY_KNOWN_STATUS',
      queries: [{ rowId: 'r1', cnkiFilename: 'CTL_1', title: p1.title }],
    })) as Record<string, KnownBadgeInfo>;
    expect(known.r1).toEqual({ uid: p1.uid, status: 'pending', refCount: null });

    await fakeChrome.dispatchRuntimeMessage({
      type: 'CRAWLER_COMMAND',
      command: 'UPDATE_CONFIG',
      configPatch: { targetMode: 'tka_only' },
    });
    expect(db.recomputeCalls).toEqual(['tka_only']);

    // Start and wait until paper #1 completes and coordinator enters COOLDOWN sleep
    await fakeChrome.dispatchRuntimeMessage({
      type: 'CRAWLER_COMMAND',
      command: 'START',
    });
    await sleepStarted;
    expect(coordinator.getState().phase).toBe('COOLDOWN');

    // Issue PAUSE -> cancels active sleeper immediately!
    await fakeChrome.dispatchRuntimeMessage({
      type: 'CRAWLER_COMMAND',
      command: 'PAUSE',
    });
    expect(sleepWasAborted).toBe(true);
    expect(coordinator.getState().phase).toBe('PAUSED_USER');
    expect(db.records.get(p1.uid)?.status).toBe('done');
    expect(db.records.get(p2.uid)?.status).toBe('pending');

    // Test worker tab closed externally clears workerTabId / workerWindowId
    const tabId = coordinator.getState().workerTabId!;
    fakeChrome.emitTabRemoved(tabId);
    await new Promise((r) => setTimeout(r, 10));
    expect(coordinator.getState().workerTabId).toBeNull();
    expect(coordinator.getState().workerWindowId).toBeNull();

    // Test UPSERT_CHECKED_ITEMS + UNCHECK_ITEM + RETRY_FAILED + GET_RUNTIME_SNAPSHOT
    const statsAfterUpsert = (await fakeChrome.dispatchRuntimeMessage({
      type: 'UPSERT_CHECKED_ITEMS',
      items: [
        {
          title: '勾选新增文献',
          detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=new_1',
          cnkiExportId: '',
          cnkiFilename: 'NEW_1',
          cnkiDbname: 'CJFD',
          cnkiDbcode: 'CJFQ',
          authors: ['赵七'],
          source: '软件学报',
          year: '2024',
          publishDate: '2024-01-01',
          citationCount: '0',
          downloadCount: '10',
        },
      ],
    })) as QueueStats;
    expect(statsAfterUpsert.total).toBe(3);

    const uncheckRes = (await fakeChrome.dispatchRuntimeMessage({
      type: 'UNCHECK_ITEM',
      cnkiFilename: 'NEW_1',
      title: '勾选新增文献',
    })) as { ok: boolean };
    expect(uncheckRes).toEqual({ ok: true });

    const snapshot = (await fakeChrome.dispatchRuntimeMessage({
      type: 'GET_RUNTIME_SNAPSHOT',
    })) as { config: CrawlerConfig; state: CrawlerRuntimeState; stats: QueueStats };
    expect(snapshot.config.targetMode).toBe('tka_only');
    expect(snapshot.stats.total).toBe(2);

    coordinator.dispose();
  });

  it('7. Content script transient sendMessage failure retries 500ms x 3 and recovers without failing the paper', async () => {
    const paper = makePaper({
      uid: 'cnki:RETRY_CS_1',
      cnkiFilename: 'RETRY_CS_1',
      cnkiDbcode: 'CJFQ',
      title: '内容脚本延迟就绪重试测试',
      detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=retry_cs',
      createdAt: 1001,
    });

    const db = new InMemoryHarvesterDb([paper]);
    let sendAttempts = 0;
    const retrySleepSpy = vi.fn(async () => {});

    const fakeChrome = createFakeChrome({
      onSendMessage: (_tabId, msg) => {
        if (msg.type === 'HARVEST_DETAIL') {
          sendAttempts += 1;
          if (sendAttempts <= 2) {
            throw new Error('Could not establish connection. Receiving end does not exist.');
          }
          return {
            outcome: 'SUCCESS',
            detail: makeDetailPayload(paper),
          };
        }
        return undefined;
      },
    });

    const coordinator = new HarvesterCoordinator({
      chrome: fakeChrome.api,
      db: db.asDeps(),
      sleep: retrySleepSpy,
    });

    await coordinator.start();
    await coordinator.waitForLoopIdle();

    expect(sendAttempts).toBe(3);
    expect(retrySleepSpy).toHaveBeenCalledTimes(2);
    expect(retrySleepSpy).toHaveBeenNthCalledWith(1, 500, expect.any(AbortSignal));
    expect(retrySleepSpy).toHaveBeenNthCalledWith(2, 500, expect.any(AbortSignal));
    expect(db.records.get(paper.uid)?.status).toBe('done');
    coordinator.dispose();
  });

  it('8. Mid-fetch worker tab closure resets fetching -> pending & pauses; concurrent START is reentrancy-safe; RETRY_FAILED / FOCUS_WORKER_WINDOW / RECOMPUTE_ALL_STATUS commands work', async () => {
    const failedPaper = makePaper({
      uid: 'cnki:EDGE_FAIL',
      cnkiFilename: 'EDGE_FAIL',
      cnkiDbcode: 'CJFQ',
      title: '历史失败文献',
      detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=edge_fail',
      status: 'failed',
      errorMsg: '上次网络错误',
      createdAt: 1001,
    });

    const db = new InMemoryHarvesterDb([failedPaper]);
    let blockNavOnce = true;
    let navStartedResolve: (() => void) | null = null;
    const navStarted = new Promise<void>((resolve) => {
      navStartedResolve = resolve;
    });

    const fakeChrome = createFakeChrome({
      onNavigate: () => {
        if (blockNavOnce) {
          blockNavOnce = false;
          navStartedResolve?.();
          return { skipComplete: true }; // Hold tab mid-load to simulate user closing worker tab during fetch
        }
        return undefined;
      },
      onSendMessage: (_tabId, msg) => {
        if (msg.type === 'HARVEST_DETAIL') {
          const target = db.records.get(msg.uid)!;
          return { outcome: 'SUCCESS', detail: makeDetailPayload(target) };
        }
        return undefined;
      },
    });

    const coordinator = new HarvesterCoordinator({
      chrome: fakeChrome.api,
      db: db.asDeps(),
      sleep: async () => {},
    });
    coordinator.attachListeners();

    // RETRY_FAILED restores failed -> pending and broadcasts DB_CHANGED
    const retryRes = (await fakeChrome.dispatchRuntimeMessage({
      type: 'CRAWLER_COMMAND',
      command: 'RETRY_FAILED',
    })) as { ok: boolean; retried: number };
    expect(retryRes.ok).toBe(true);
    expect(retryRes.retried).toBe(1);
    expect(db.records.get(failedPaper.uid)?.status).toBe('pending');
    expect(db.syncEvents).toContain('DB_CHANGED');

    // RECOMPUTE_ALL_STATUS invokes recomputeAllStatuses
    await fakeChrome.dispatchRuntimeMessage({
      type: 'CRAWLER_COMMAND',
      command: 'RECOMPUTE_ALL_STATUS',
    });
    expect(db.recomputeCalls).toEqual(['full']);

    // Fire two concurrent START commands -> anti-reentrancy ensures only 1 worker window is created
    await Promise.all([
      coordinator.start(),
      coordinator.start(),
    ]);
    await navStarted;

    expect(fakeChrome.windowsCreateCalls).toHaveLength(1);
    // Fetching itself MUST NOT mutate paper.status in IndexedDB; active fetch is tracked via runtimeState.currentUid
    expect(db.records.get(failedPaper.uid)?.status).toBe('pending');
    expect(coordinator.getState().currentUid).toBe(failedPaper.uid);

    // FOCUS_WORKER_WINDOW brings existing worker window to front
    const activeWinId = coordinator.getState().workerWindowId!;
    const focusRes = (await fakeChrome.dispatchRuntimeMessage({
      type: 'CRAWLER_COMMAND',
      command: 'FOCUS_WORKER_WINDOW',
    })) as { ok: boolean };
    expect(focusRes.ok).toBe(true);
    expect(fakeChrome.windowsUpdateCalls).toContainEqual({
      windowId: activeWinId,
      updateInfo: { focused: true },
    });

    // User closes the worker tab mid-fetch -> graceful PAUSED_USER + fetching reset back to pending!
    const activeTabId = coordinator.getState().workerTabId!;
    fakeChrome.emitTabRemoved(activeTabId);
    await new Promise((r) => setTimeout(r, 15));
    await coordinator.waitForLoopIdle();

    expect(coordinator.getState().phase).toBe('PAUSED_USER');
    expect(coordinator.getState().workerTabId).toBeNull();
    expect(coordinator.getState().workerWindowId).toBeNull();
    expect(db.records.get(failedPaper.uid)?.status).toBe('pending');

    // RESUME recreates a fresh unfocused worker window and completes the paper cleanly
    await coordinator.resume();
    await coordinator.waitForLoopIdle();

    expect(fakeChrome.windowsCreateCalls).toHaveLength(2);
    expect(db.records.get(failedPaper.uid)?.status).toBe('done');
    expect(coordinator.getState().phase).toBe('IDLE');
    coordinator.dispose();
  });

  it('9. Informational daily counter: increments per actual CNKI fetch, persists across restart on same day, resets on next local day, and never hard-blocks', async () => {
    let fakeClock = new Date(2026, 10, 30, 10, 0, 0).getTime(); // 2026-11-30
    const p1 = makePaper({
      uid: 'cnki:DAILY_1',
      cnkiFilename: 'DAILY_1',
      cnkiDbcode: 'CJFQ',
      title: '每日统计测试篇一',
      detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=daily_1',
      createdAt: 1001,
    });
    const p2 = makePaper({
      uid: 'cnki:DAILY_2',
      cnkiFilename: 'DAILY_2',
      cnkiDbcode: 'CJFQ',
      title: '每日统计测试篇二',
      detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=daily_2',
      createdAt: 1002,
    });

    const db = new InMemoryHarvesterDb([p1, p2]);
    const fakeChrome = createFakeChrome({
      onSendMessage: (_tabId, msg) => {
        if (msg.type === 'HARVEST_DETAIL') {
          const target = db.records.get(msg.uid)!;
          return { outcome: 'SUCCESS', detail: makeDetailPayload(target) };
        }
        return undefined;
      },
    });

    const coord1 = new HarvesterCoordinator({
      chrome: fakeChrome.api,
      db: db.asDeps(),
      sleep: async () => {},
      now: () => fakeClock,
    });

    await coord1.start();
    await coord1.waitForLoopIdle();

    expect(coord1.getState().dailyFetchDate).toBe('2026-11-30');
    expect(coord1.getState().dailyFetchCount).toBe(2);
    coord1.dispose();

    // Same calendar day after SW restart: counter persists and keeps accumulating
    const p3 = makePaper({
      uid: 'cnki:DAILY_3',
      cnkiFilename: 'DAILY_3',
      cnkiDbcode: 'CJFQ',
      title: '每日统计测试篇三',
      detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=daily_3',
      createdAt: 1003,
    });
    db.records.set(p3.uid, p3);

    const coord2 = new HarvesterCoordinator({
      chrome: fakeChrome.api,
      db: db.asDeps(),
      sleep: async () => {},
      now: () => fakeClock,
    });
    await coord2.start();
    await coord2.waitForLoopIdle();

    expect(coord2.getState().dailyFetchDate).toBe('2026-11-30');
    expect(coord2.getState().dailyFetchCount).toBe(3);
    coord2.dispose();

    // Next calendar day: counter auto-resets cleanly without blocking
    fakeClock = new Date(2026, 11, 1, 9, 0, 0).getTime(); // 2026-12-01
    const p4 = makePaper({
      uid: 'cnki:DAILY_4',
      cnkiFilename: 'DAILY_4',
      cnkiDbcode: 'CJFQ',
      title: '跨日重置测试篇四',
      detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=daily_4',
      createdAt: 1004,
    });
    db.records.set(p4.uid, p4);

    const coord3 = new HarvesterCoordinator({
      chrome: fakeChrome.api,
      db: db.asDeps(),
      sleep: async () => {},
      now: () => fakeClock,
    });
    const beforeRun = await coord3.getSnapshot();
    expect(beforeRun.state.dailyFetchDate).toBe('2026-12-01');
    expect(beforeRun.state.dailyFetchCount).toBe(0);

    await coord3.start();
    await coord3.waitForLoopIdle();
    expect(coord3.getState().dailyFetchDate).toBe('2026-12-01');
    expect(coord3.getState().dailyFetchCount).toBe(1);
    coord3.dispose();
  });

  it('10. Windows OS notification on CAPTCHA with click-to-focus & clear-on-resume', async () => {
    const p1 = makePaper({
      uid: 'cnki:NOTIF001',
      cnkiFilename: 'NOTIF001',
      title: '系统通知验证测试论文',
      detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=notif001',
    });
    const db = new InMemoryHarvesterDb([p1]);

    const notifCreates: Array<{ id: string; title: string; message: string; requireInteraction?: boolean }> = [];
    const notifClears: string[] = [];
    const notifClickListeners = new Set<(id: string) => void>();

    let attempt = 0;
    const fakeChrome = createFakeChrome({
      onSendMessage: (_tabId, msg) => {
        if (msg.type === 'HARVEST_DETAIL') {
          attempt += 1;
          if (attempt === 1) {
            return {
              outcome: 'CAPTCHA_REQUIRED',
              currentUrl: 'https://kns.cnki.net/verify/home?ret=notif001',
            };
          }
          return {
            outcome: 'SUCCESS',
            detail: makeDetailPayload(p1),
          };
        }
        return undefined;
      },
    });

    const chromeWithNotif: ChromeApi = {
      ...fakeChrome.api,
      runtime: {
        ...fakeChrome.api.runtime,
        getURL: (p: string) => `chrome-extension://test-id/${p}`,
      },
      notifications: {
        create: async (id, opts) => {
          notifCreates.push({
            id,
            title: opts.title,
            message: opts.message,
            requireInteraction: opts.requireInteraction,
          });
          return id;
        },
        clear: async (id) => {
          notifClears.push(id);
          return true;
        },
        onClicked: {
          addListener: (cb) => notifClickListeners.add(cb),
          removeListener: (cb) => notifClickListeners.delete(cb),
        },
      },
    };

    const coordinator = new HarvesterCoordinator({
      chrome: chromeWithNotif,
      db: db.asDeps(),
      sleep: async () => {},
    });
    coordinator.attachListeners();

    await coordinator.start();
    await coordinator.waitForLoopIdle();

    expect(coordinator.getState().phase).toBe('PAUSED_CAPTCHA');
    expect(notifCreates).toHaveLength(1);
    expect(notifCreates[0].title).toContain('需要安全验证');
    expect(notifCreates[0].message).toContain('系统通知验证测试论文');
    expect(notifCreates[0].requireInteraction).toBe(true);

    const focusBeforeClick = fakeChrome.windowsUpdateCalls.length;
    for (const cb of notifClickListeners) {
      cb(notifCreates[0].id);
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(fakeChrome.windowsUpdateCalls.length).toBeGreaterThan(focusBeforeClick);
    expect(notifClears).toContain(notifCreates[0].id);

    await coordinator.resume();
    await coordinator.waitForLoopIdle();
    expect(coordinator.getState().phase).toBe('IDLE');
    expect(db.records.get(p1.uid)?.status).toBe('done');
    coordinator.dispose();
  });

  it('11. PDF Batch Downloader: uses permanent title_index (0 search), searches missing title & backfills index, marks NO_PDF failed & NOT_FOUND, and notifies on CAPTCHA', async () => {
    const db = new InMemoryHarvesterDb();
    // Pre-seed permanent index with Paper 1
    db.titleIndex.set('cnki:IDX001', {
      key: 'cnki:IDX001',
      title: '索引库已有论文',
      cnkiFilename: 'IDX001',
      cnkiDbcode: 'CJFD',
      cnkiDbname: 'CJFDLAST2025',
      lastDetailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=idx001',
      updatedAt: 1000,
    });

    db.downloadTasks.set('dl_1', {
      id: 'dl_1',
      title: '索引库已有论文',
      status: 'pending',
      cnkiFilename: '',
      cnkiDbcode: '',
      cnkiDbname: '',
      detailUrl: '',
      fromIndex: false,
      createdAt: 1,
      updatedAt: 1,
    });
    db.downloadTasks.set('dl_2', {
      id: 'dl_2',
      title: '需检索但仅CAJ论文',
      status: 'pending',
      cnkiFilename: '',
      cnkiDbcode: '',
      cnkiDbname: '',
      detailUrl: '',
      fromIndex: false,
      createdAt: 2,
      updatedAt: 2,
    });
    db.downloadTasks.set('dl_3', {
      id: 'dl_3',
      title: '知网搜不到的论文',
      status: 'pending',
      cnkiFilename: '',
      cnkiDbcode: '',
      cnkiDbname: '',
      detailUrl: '',
      fromIndex: false,
      createdAt: 3,
      updatedAt: 3,
    });

    const dlCreatedListeners = new Set<(item: ChromeDownloadItemLike) => void>();
    const dlChangedListeners = new Set<(delta: ChromeDownloadDeltaLike) => void>();

    const fakeChrome = createFakeChrome({
      onSendMessage: (_tabId, msg) => {
        if (msg.type === 'TRIGGER_PDF_DOWNLOAD') {
          if (msg.taskId === 'dl_1') {
            // Simulate Chrome starting and completing a PDF download
            setTimeout(() => {
              for (const cb of dlCreatedListeners) {
                cb({
                  id: 777,
                  filename: 'Downloads/索引库已有论文.pdf',
                  mime: 'application/pdf',
                  state: 'in_progress',
                });
              }
              for (const cb of dlChangedListeners) {
                cb({ id: 777, state: { current: 'complete' } });
              }
            }, 10);
            return {
              outcome: 'CLICKED',
              pdfUrl: 'https://kns.cnki.net/download?fn=IDX001',
              meta: {
                title: '索引库已有论文',
                cnkiFilename: 'IDX001',
                cnkiDbcode: 'CJFD',
                cnkiDbname: 'CJFDLAST2025',
                detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=idx001',
              },
            };
          }
          if (msg.taskId === 'dl_2') {
            return {
              outcome: 'NO_PDF',
              reason: '该文献无 PDF 下载入口（可能仅支持 CAJ 或无全文）',
              meta: {
                title: '需检索但仅CAJ论文',
                cnkiFilename: 'CAJ002',
                cnkiDbcode: 'CJFD',
                cnkiDbname: 'CJFDLAST2020',
                detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=caj002',
              },
            };
          }
        }
        if (msg.type === 'FIND_TITLE_MATCH_IN_SEARCH') {
          if (msg.targetTitle === '需检索但仅CAJ论文') {
            return {
              outcome: 'FOUND',
              row: {
                title: '需检索但仅CAJ论文',
                detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=caj002',
                cnkiExportId: 'CJFDLAST2020!CAJ002!1!0',
                cnkiFilename: 'CAJ002',
                cnkiDbname: 'CJFDLAST2020',
                cnkiDbcode: 'CJFD',
                authors: ['某作者'],
                source: '期刊',
                year: '2020',
                publishDate: '2020-01-01',
                citationCount: '0',
                downloadCount: '10',
              },
            };
          }
          return { outcome: 'NOT_FOUND', reason: '知网未检索到同名文献' };
        }
        return undefined;
      },
    });

    const chromeWithDownloads: ChromeApi = {
      ...fakeChrome.api,
      downloads: {
        onCreated: {
          addListener: (cb) => dlCreatedListeners.add(cb),
          removeListener: (cb) => dlCreatedListeners.delete(cb),
        },
        onChanged: {
          addListener: (cb) => dlChangedListeners.add(cb),
          removeListener: (cb) => dlChangedListeners.delete(cb),
        },
      },
    };

    const coordinator = new HarvesterCoordinator({
      chrome: chromeWithDownloads,
      db: db.asDeps(),
      sleep: async () => {},
      downloadStartTimeoutMs: 500,
      downloadCompleteTimeoutMs: 500,
    });
    coordinator.attachListeners();

    await coordinator.startDownload();
    await coordinator.waitForLoopIdle();

    expect(coordinator.getState().phase).toBe('IDLE');
    // Task 1: downloaded via index without hitting search!
    expect(db.downloadTasks.get('dl_1')?.status).toBe('done');
    expect(db.downloadTasks.get('dl_1')?.fromIndex).toBe(true);
    expect(db.downloadTasks.get('dl_1')?.downloadedFile).toContain('索引库已有论文.pdf');

    // Task 2: found via search -> backfilled into permanent title_index -> marked failed (NO_PDF)
    expect(db.downloadTasks.get('dl_2')?.status).toBe('failed');
    expect(db.downloadTasks.get('dl_2')?.errorMsg).toContain('无 PDF');
    expect(db.titleIndex.has('cnki:CAJ002')).toBe(true);

    // Task 3: marked not_found
    expect(db.downloadTasks.get('dl_3')?.status).toBe('not_found');

    // Verify dl_1 never triggered a CNKI title search!
    const searchedTitles = fakeChrome.sentMessages
      .map((m) => m.message as ExtRequest)
      .filter((m) => m.type === 'FIND_TITLE_MATCH_IN_SEARCH')
      .map((m) => (m.type === 'FIND_TITLE_MATCH_IN_SEARCH' ? m.targetTitle : ''));
    expect(searchedTitles).toEqual(['需检索但仅CAJ论文', '知网搜不到的论文']);

    coordinator.dispose();
  });
});
