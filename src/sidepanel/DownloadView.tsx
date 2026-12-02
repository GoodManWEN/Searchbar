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
import { decodeFileBuffer } from '../importers/index';
import { parseTitleListTxt } from '../importers/title-list';
import type {
  CrawlerCommandType,
  CrawlerConfig,
  CrawlerRuntimeState,
  DownloadTaskRecord,
  ExportArtifact,
} from '../shared/types';
import {
  clearDownloadTasks,
  deleteDownloadTask,
  enqueueDownloadTitles,
  exportTitleIndexBackup,
  importTitleIndexBackupText,
} from '../storage/db';

interface DownloadRateDraft {
  minDelaySec: string;
  maxDelaySec: string;
  batchEvery: string;
  cooldownSec: string;
}

function formatSecondsInput(ms: number): string {
  const sec = ms / 1000;
  return Number.isInteger(sec) ? String(sec) : sec.toFixed(1).replace(/\.0$/, '');
}

function configToDownloadRateDraft(cfg: CrawlerConfig): DownloadRateDraft {
  return {
    minDelaySec: formatSecondsInput(cfg.downloadMinDelayMs ?? 4000),
    maxDelaySec: formatSecondsInput(cfg.downloadMaxDelayMs ?? 8000),
    batchEvery: String(cfg.downloadBatchCooldownEvery ?? 15),
    cooldownSec: formatSecondsInput(cfg.downloadBatchCooldownMs ?? 25000),
  };
}

export interface DownloadViewProps {
  isExtensionEnv: boolean;
  config: CrawlerConfig;
  runtimeState: CrawlerRuntimeState;
  nowMs: number;
  indexCount: number;
  tasks: DownloadTaskRecord[];
  sendCrawlerCommand: (
    command: CrawlerCommandType,
    configPatch?: Partial<CrawlerConfig>,
  ) => Promise<void>;
  onRefreshDb: () => Promise<void>;
  triggerArtifactDownload: (artifact: ExportArtifact) => void;
}

export function DownloadView({
  isExtensionEnv,
  config,
  runtimeState,
  nowMs,
  indexCount,
  tasks,
  sendCrawlerCommand,
  onRefreshDb,
  triggerArtifactDownload,
}: DownloadViewProps) {
  const [rateDraft, setRateDraft] = useState<DownloadRateDraft>(() =>
    configToDownloadRateDraft(config),
  );
  const [isDragOver, setIsDragOver] = useState(false);
  const [isParsingTxt, setIsParsingTxt] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'warn' | 'error'; text: string } | null>(
    null,
  );
  const [confirmClear, setConfirmClear] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const txtInputRef = useRef<HTMLInputElement | null>(null);
  const indexInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const isEditingRateRef = useRef(false);
  const rateDebounceRef = useRef<number | null>(null);
  const confirmClearTimerRef = useRef<number | null>(null);
  const configRef = useRef(config);
  configRef.current = config;

  useEffect(() => {
    if (!isEditingRateRef.current) {
      setRateDraft(configToDownloadRateDraft(config));
    }
  }, [
    config.downloadMinDelayMs,
    config.downloadMaxDelayMs,
    config.downloadBatchCooldownEvery,
    config.downloadBatchCooldownMs,
  ]);

  useEffect(() => {
    return () => {
      if (rateDebounceRef.current !== null) {
        window.clearTimeout(rateDebounceRef.current);
      }
      if (confirmClearTimerRef.current !== null) {
        window.clearTimeout(confirmClearTimerRef.current);
      }
    };
  }, []);

  const counts = useMemo(() => {
    const out = { total: tasks.length, pending: 0, done: 0, notFound: 0, failed: 0 };
    for (const t of tasks) {
      if (t.status === 'pending') out.pending += 1;
      else if (t.status === 'done') out.done += 1;
      else if (t.status === 'not_found') out.notFound += 1;
      else if (t.status === 'failed') out.failed += 1;
    }
    return out;
  }, [tasks]);

  const isRunningOrCooldown =
    runtimeState.phase === 'RUNNING' || runtimeState.phase === 'COOLDOWN';
  const isCrawlActive = isRunningOrCooldown && runtimeState.activeJob !== 'download';
  const isDownloadRunning = isRunningOrCooldown && runtimeState.activeJob === 'download';
  const isDownloadPaused =
    (runtimeState.phase === 'PAUSED_USER' || runtimeState.phase === 'PAUSED_CAPTCHA') &&
    runtimeState.activeJob === 'download';

  const progressPercent =
    counts.total > 0 ? Math.round((counts.done / counts.total) * 100) : 0;

  const remainingCountdownSec =
    runtimeState.nextFetchAt !== null && isDownloadRunning
      ? Math.max(0, (runtimeState.nextFetchAt - nowMs) / 1000)
      : 0;

  const commitRateDraft = useCallback(
    (draft: DownloadRateDraft, syncText: boolean) => {
      const current = configRef.current;
      const pMin = Number.parseFloat(draft.minDelaySec);
      const pMax = Number.parseFloat(draft.maxDelaySec);
      const pEvery = Number.parseInt(draft.batchEvery, 10);
      const pCool = Number.parseFloat(draft.cooldownSec);

      const downloadMinDelayMs =
        Number.isFinite(pMin) && pMin > 0
          ? Math.max(500, Math.min(60000, Math.round(pMin * 1000)))
          : (current.downloadMinDelayMs ?? 4000);
      const rawMax =
        Number.isFinite(pMax) && pMax > 0
          ? Math.max(500, Math.min(120000, Math.round(pMax * 1000)))
          : (current.downloadMaxDelayMs ?? 8000);
      const downloadMaxDelayMs = Math.max(downloadMinDelayMs, rawMax);
      const downloadBatchCooldownEvery =
        Number.isFinite(pEvery) && pEvery > 0
          ? Math.max(1, Math.min(200, pEvery))
          : (current.downloadBatchCooldownEvery ?? 15);
      const downloadBatchCooldownMs =
        Number.isFinite(pCool) && pCool > 0
          ? Math.max(1000, Math.min(600000, Math.round(pCool * 1000)))
          : (current.downloadBatchCooldownMs ?? 25000);

      if (syncText) {
        setRateDraft(
          configToDownloadRateDraft({
            ...current,
            downloadMinDelayMs,
            downloadMaxDelayMs,
            downloadBatchCooldownEvery,
            downloadBatchCooldownMs,
          }),
        );
      }

      if (
        downloadMinDelayMs !== current.downloadMinDelayMs ||
        downloadMaxDelayMs !== current.downloadMaxDelayMs ||
        downloadBatchCooldownEvery !== current.downloadBatchCooldownEvery ||
        downloadBatchCooldownMs !== current.downloadBatchCooldownMs
      ) {
        void sendCrawlerCommand('UPDATE_CONFIG', {
          downloadMinDelayMs,
          downloadMaxDelayMs,
          downloadBatchCooldownEvery,
          downloadBatchCooldownMs,
        });
      }
    },
    [sendCrawlerCommand],
  );

  const handleRateChange = useCallback(
    (field: keyof DownloadRateDraft, value: string) => {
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

  const handleRateBlur = useCallback(() => {
    isEditingRateRef.current = false;
    if (rateDebounceRef.current !== null) {
      window.clearTimeout(rateDebounceRef.current);
      rateDebounceRef.current = null;
    }
    commitRateDraft(rateDraft, true);
  }, [commitRateDraft, rateDraft]);

  const handleRateKeyDown = useCallback((e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.currentTarget.blur();
    }
  }, []);

  const processTxtFiles = useCallback(
    async (fileList: FileList | File[]) => {
      const files = Array.from(fileList);
      if (files.length === 0) return;

      setIsParsingTxt(true);
      try {
        const allTitles: string[] = [];
        for (const file of files) {
          const buf = await file.arrayBuffer();
          const text = decodeFileBuffer(buf);
          allTitles.push(...parseTitleListTxt(text));
        }

        if (allTitles.length === 0) {
          setNotice({ kind: 'warn', text: '未从文件中解析出有效文献标题（请确保每行一篇标题）' });
          return;
        }

        const res = await enqueueDownloadTitles(allTitles);
        await onRefreshDb();
        setNotice({
          kind: 'ok',
          text: `解析 ${allTitles.length} 篇：新增入队 ${res.added} 篇（命中永久索引库 ${res.matchedIndex} 篇${
            res.skippedDuplicates > 0 ? `，去重忽略 ${res.skippedDuplicates} 篇` : ''
          }）`,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setNotice({ kind: 'error', text: `解析标题文件失败: ${msg}` });
      } finally {
        setIsParsingTxt(false);
      }
    },
    [onRefreshDb],
  );

  const handleTxtInputChange = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      if (e.target.files && e.target.files.length > 0) {
        void processTxtFiles(e.target.files);
      }
      e.target.value = '';
    },
    [processTxtFiles],
  );

  const handleExportIndex = useCallback(async () => {
    if (indexCount === 0) return;
    const artifact = await exportTitleIndexBackup();
    triggerArtifactDownload(artifact);
    setNotice({
      kind: 'ok',
      text: `已导出共用链接索引库（共 ${indexCount} 篇）→ ${artifact.filename}`,
    });
  }, [indexCount, triggerArtifactDownload]);

  const handleImportIndexChange = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      e.target.value = '';
      if (files.length === 0) return;

      try {
        let totalParsed = 0;
        let totalInserted = 0;
        let totalUpdated = 0;
        for (const file of files) {
          const text = decodeFileBuffer(await file.arrayBuffer());
          const res = await importTitleIndexBackupText(text);
          totalParsed += res.totalParsed;
          totalInserted += res.inserted;
          totalUpdated += res.updated;
        }
        await onRefreshDb();
        setNotice({
          kind: 'ok',
          text: `索引库增量合并完成：解析 ${totalParsed} 条（新增 ${totalInserted} 条，更新覆盖 ${totalUpdated} 条）`,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setNotice({ kind: 'error', text: `导入索引备份失败: ${msg}` });
      }
    },
    [onRefreshDb],
  );

  const handleRetryFailed = useCallback(async () => {
    await sendCrawlerCommand('RETRY_FAILED_DOWNLOADS');
    if (runtimeState.phase === 'IDLE' || runtimeState.phase === 'PAUSED_USER') {
      await sendCrawlerCommand('START_DOWNLOAD');
    }
  }, [runtimeState.phase, sendCrawlerCommand]);

  const handleClearQueue = useCallback(async () => {
    if (confirmClear) {
      if (confirmClearTimerRef.current !== null) {
        window.clearTimeout(confirmClearTimerRef.current);
        confirmClearTimerRef.current = null;
      }
      setConfirmClear(false);
      await clearDownloadTasks();
      await onRefreshDb();
      return;
    }
    setConfirmClear(true);
    confirmClearTimerRef.current = window.setTimeout(() => {
      setConfirmClear(false);
      confirmClearTimerRef.current = null;
    }, 3000);
  }, [confirmClear, onRefreshDb]);

  const handleDeleteTask = useCallback(
    async (id: string) => {
      setDeletingId(id);
      try {
        await deleteDownloadTask(id);
        await onRefreshDb();
      } finally {
        setDeletingId((prev) => (prev === id ? null : prev));
      }
    },
    [onRefreshDb],
  );

  const handleDragEnter = useCallback((e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  }, []);

  const handleDragOver = useCallback((e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
  }, []);

  const handleDragLeave = useCallback((e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOver(false);
    }
  }, []);

  const handleDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      dragDepthRef.current = 0;
      setIsDragOver(false);
      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        void processTxtFiles(e.dataTransfer.files);
      }
    },
    [processTxtFiles],
  );

  const primaryAction = useMemo(() => {
    if (isDownloadRunning) {
      return {
        label: '⏸ 暂停下载',
        command: 'PAUSE' as CrawlerCommandType,
        className: 'sp-btn sp-btn--pause',
        disabled: !isExtensionEnv,
        title: '暂停当前 PDF 批量下载',
      };
    }
    if (isDownloadPaused) {
      return {
        label: '▶ 继续下载',
        command: 'RESUME_DOWNLOAD' as CrawlerCommandType,
        className: 'sp-btn sp-btn--primary',
        disabled: !isExtensionEnv,
        title: '继续未完成的 PDF 下载队列',
      };
    }
    return {
      label: counts.pending > 0 ? `▶ 开始下载 (${counts.pending})` : '▶ 开始下载',
      command: 'START_DOWNLOAD' as CrawlerCommandType,
      className: 'sp-btn sp-btn--primary',
      disabled: !isExtensionEnv || counts.pending === 0 || isCrawlActive,
      title: isCrawlActive
        ? '题录采集正在运行，请先暂停后再启动 PDF 下载'
        : counts.pending === 0
          ? '请先拖入 TXT 标题清单'
          : `开始串行下载 ${counts.pending} 篇文献 PDF（仅下 PDF，无 PDF 自动标失败）`,
    };
  }, [counts.pending, isCrawlActive, isDownloadPaused, isDownloadRunning, isExtensionEnv]);

  return (
    <main className="sp-body">
      {/* Shared Permanent Title-Index Backup / Incremental Merge Card */}
      <section className="sp-card sp-index-card" aria-label="共用永久链接索引库">
        <div className="sp-index-row">
          <div className="sp-index-info">
            <span className="sp-index-title">共用链接索引库（永久增量）</span>
            <span className="sp-index-count">已收录 {indexCount} 篇标题↔链接</span>
          </div>
          <div className="sp-index-actions">
            <button
              type="button"
              className="sp-btn-tiny"
              disabled={indexCount === 0}
              title="导出索引库 JSON 备份，便于多人共享合并"
              onClick={() => void handleExportIndex()}
            >
              导出备份
            </button>
            <button
              type="button"
              className="sp-btn-tiny"
              title="导入他人或历史备份的索引 JSON（增量覆盖合并，也可直接导入主页面导出的 JSON）"
              onClick={() => indexInputRef.current?.click()}
            >
              增量导入
            </button>
            <input
              ref={indexInputRef}
              type="file"
              multiple
              accept=".json"
              className="sp-file-input"
              onChange={(e) => void handleImportIndexChange(e)}
            />
          </div>
        </div>
      </section>

      {/* TXT Title List Dropzone */}
      <section className="sp-import-wrap" aria-label="导入待下载文献标题">
        <div
          role="button"
          tabIndex={0}
          className={`sp-dropzone ${isDragOver ? 'sp-dropzone--dragover' : ''} ${
            isParsingTxt ? 'sp-dropzone--busy' : ''
          }`}
          onClick={() => !isParsingTxt && txtInputRef.current?.click()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              txtInputRef.current?.click();
            }
          }}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          <input
            ref={txtInputRef}
            type="file"
            multiple
            accept=".txt"
            className="sp-file-input"
            onChange={handleTxtInputChange}
          />
          <span className="sp-dropzone-title">
            {isParsingTxt ? '正在解析标题并检索本地索引库...' : '拖拽或点击导入 TXT 文献标题清单'}
          </span>
          <span className="sp-dropzone-hint">
            每行一篇标题（自动忽略空行与序号，优先匹配永久索引库直达下载）
          </span>
        </div>

        {notice && (
          <div
            className={`sp-import-toast ${
              notice.kind === 'error'
                ? 'sp-import-toast--error'
                : notice.kind === 'warn'
                  ? 'sp-import-toast--warn'
                  : ''
            }`}
            role="status"
          >
            <div className="sp-import-toast-body">
              <span>{notice.text}</span>
            </div>
            <button
              type="button"
              className="sp-toast-close"
              aria-label="关闭提示"
              onClick={() => setNotice(null)}
            >
              ×
            </button>
          </div>
        )}
      </section>

      {/* Controls, Conservative Rate Limits & Live Status */}
      <section className="sp-card" aria-label="PDF 下载控制与限速">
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
              counts.failed > 0 ? 'sp-btn--retry-active' : 'sp-btn--retry'
            }`}
            disabled={!isExtensionEnv || counts.failed === 0 || isCrawlActive}
            title="将失败条目重置为待下载并立即开始重试"
            onClick={() => void handleRetryFailed()}
          >
            ↻ 重试失败 ({counts.failed})
          </button>
        </div>

        <div className="sp-rate-box">
          <div className="sp-rate-row">
            <span className="sp-rate-label">下载间隔</span>
            <div className="sp-rate-inputs">
              <input
                type="number"
                className="sp-num-input"
                aria-label="下载最小间隔秒数"
                min={0.5}
                max={60}
                step={0.5}
                value={rateDraft.minDelaySec}
                onFocus={() => {
                  isEditingRateRef.current = true;
                }}
                onBlur={handleRateBlur}
                onKeyDown={handleRateKeyDown}
                onChange={(e) => handleRateChange('minDelaySec', e.target.value)}
              />
              <span className="sp-rate-unit">~</span>
              <input
                type="number"
                className="sp-num-input"
                aria-label="下载最大间隔秒数"
                min={0.5}
                max={120}
                step={0.5}
                value={rateDraft.maxDelaySec}
                onFocus={() => {
                  isEditingRateRef.current = true;
                }}
                onBlur={handleRateBlur}
                onKeyDown={handleRateKeyDown}
                onChange={(e) => handleRateChange('maxDelaySec', e.target.value)}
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
                aria-label="下载休眠触发篇数"
                min={1}
                max={200}
                step={1}
                value={rateDraft.batchEvery}
                onFocus={() => {
                  isEditingRateRef.current = true;
                }}
                onBlur={handleRateBlur}
                onKeyDown={handleRateKeyDown}
                onChange={(e) => handleRateChange('batchEvery', e.target.value)}
              />
              <span className="sp-rate-unit">篇休眠</span>
              <input
                type="number"
                className="sp-num-input"
                aria-label="下载休眠秒数"
                min={1}
                max={600}
                step={1}
                value={rateDraft.cooldownSec}
                onFocus={() => {
                  isEditingRateRef.current = true;
                }}
                onBlur={handleRateBlur}
                onKeyDown={handleRateKeyDown}
                onChange={(e) => handleRateChange('cooldownSec', e.target.value)}
              />
              <span className="sp-rate-unit">秒</span>
            </div>
          </div>
        </div>

        <div className="sp-status-box">
          <div className="sp-progress-head">
            <span className="sp-status-msg" title={runtimeState.statusMessage}>
              {runtimeState.activeJob === 'download'
                ? runtimeState.statusMessage || '就绪'
                : isCrawlActive
                  ? '主页面题录采集运行中...'
                  : 'PDF 下载就绪'}
            </span>
            <span className="sp-progress-ratio">
              {counts.done}/{counts.total} ({progressPercent}%)
            </span>
          </div>

          <div className="sp-progress-track" role="progressbar" aria-valuenow={progressPercent}>
            <div
              className={`sp-progress-fill ${
                runtimeState.phase === 'PAUSED_CAPTCHA' && runtimeState.activeJob === 'download'
                  ? 'sp-progress-fill--captcha'
                  : counts.total > 0 && counts.done === counts.total
                    ? 'sp-progress-fill--done'
                    : ''
              }`}
              style={{ width: `${progressPercent}%` }}
            />
          </div>

          {runtimeState.activeJob === 'download' &&
            (runtimeState.currentTitle || remainingCountdownSec > 0) && (
              <div className="sp-status-meta">
                <span className="sp-current-title" title={runtimeState.currentTitle ?? undefined}>
                  {runtimeState.currentTitle
                    ? `当前: ${runtimeState.currentTitle}`
                    : '等待下一篇下载...'}
                </span>
                {remainingCountdownSec > 0 && (
                  <span className="sp-countdown-chip">
                    {runtimeState.phase === 'COOLDOWN'
                      ? `${remainingCountdownSec.toFixed(1)} 秒后继续`
                      : `${remainingCountdownSec.toFixed(1)} 秒后下载`}
                  </span>
                )}
              </div>
            )}
        </div>

        {runtimeState.phase === 'PAUSED_CAPTCHA' && runtimeState.activeJob === 'download' && (
          <div className="sp-captcha-alert" role="alert">
            <div className="sp-captcha-head">
              <span className="sp-captcha-icon" aria-hidden="true">
                !
              </span>
              <div className="sp-captcha-text">
                <div className="sp-captcha-title">触发知网安全验证，下载已暂停</div>
                <div className="sp-captcha-desc">
                  请完成验证窗口内的滑块/弹窗验证，完成后点击继续。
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
                onClick={() => void sendCrawlerCommand('RESUME_DOWNLOAD')}
              >
                我已验证，继续
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Unified Single Download Queue List */}
      <section className="sp-queue-section" aria-label="PDF 下载队列">
        <div className="sp-queue-toolbar">
          <span className="sp-queue-heading">
            下载队列 ({counts.total})
            {counts.total > 0 && (
              <span className="sp-dl-summary-inline">
                {' '}· 待下 {counts.pending} · 完成 {counts.done}
                {counts.notFound > 0 ? ` · 未找到 ${counts.notFound}` : ''}
                {counts.failed > 0 ? ` · 失败 ${counts.failed}` : ''}
              </span>
            )}
          </span>

          <button
            type="button"
            className={`sp-btn-tiny ${confirmClear ? 'sp-btn-tiny--confirm' : ''}`}
            disabled={counts.total === 0}
            title="仅清空当前下载列表，不会清空永久链接索引库"
            onClick={() => void handleClearQueue()}
          >
            {confirmClear ? '确认清空?' : '清空列表'}
          </button>
        </div>

        {tasks.length === 0 ? (
          <div className="sp-empty-state">
            <span>下载列表为空。请将包含文献标题的 TXT 文件拖入上方。</span>
          </div>
        ) : (
          <div className="sp-paper-list">
            {tasks.map((task, idx) => {
              const isActiveNow =
                isDownloadRunning && runtimeState.currentUid === task.id;
              const hasLocator = Boolean(task.cnkiFilename || task.detailUrl);
              return (
                <article
                  key={task.id}
                  className={`sp-dl-card sp-dl-card--${task.status}`}
                >
                  <div className="sp-dl-head">
                    <span className="sp-dl-idx">{idx + 1}.</span>
                    <span className="sp-dl-title" title={task.title}>
                      {task.title}
                    </span>
                    <button
                      type="button"
                      className="sp-delete-btn"
                      aria-label={`移除 ${task.title}`}
                      disabled={deletingId === task.id}
                      onClick={() => void handleDeleteTask(task.id)}
                    >
                      ×
                    </button>
                  </div>

                  <div className="sp-dl-meta-row">
                    <span
                      className={`sp-dl-locator ${
                        hasLocator ? 'sp-dl-locator--hit' : ''
                      }`}
                    >
                      {hasLocator
                        ? task.fromIndex
                          ? '索引库直达'
                          : '已定位链接'
                        : '待知网检索'}
                    </span>

                    <div className="sp-badges">
                      {isActiveNow ? (
                        <span className="sp-badge sp-badge--fetching">下载中</span>
                      ) : task.status === 'done' ? (
                        <span className="sp-badge sp-badge--ok">已下载 ✓</span>
                      ) : task.status === 'not_found' ? (
                        <span className="sp-badge sp-badge--warn">未找到</span>
                      ) : task.status === 'failed' ? (
                        <span className="sp-badge sp-badge--empty-x">失败</span>
                      ) : (
                        <span className="sp-badge sp-badge--pending">待下载</span>
                      )}
                    </div>
                  </div>

                  {task.status === 'done' && task.downloadedFile && (
                    <div className="sp-dl-file" title={task.downloadedFile}>
                      文件: {task.downloadedFile.split(/[\\/]/).pop()}
                    </div>
                  )}

                  {(task.status === 'failed' || task.status === 'not_found') &&
                    task.errorMsg && (
                      <div className="sp-paper-error">{task.errorMsg}</div>
                    )}
                </article>
              );
            })}
          </div>
        )}
      </section>
    </main>
  );
}
