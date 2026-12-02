/**
 * ISOLATED World content script for CNKI KNS8S search result pages.
 * Handles checkbox capture, #selectCheckAll1 batch sync, inline status badges,
 * and Level-3 title-search fallback lookup.
 */

import { matchTitle } from '../shared/title-match';
import type {
  CheckedRowSummary,
  ExtRequest,
  KnownBadgeInfo,
  KnownStatusQueryItem,
  TitleSearchLookupOutcome,
} from '../shared/types';

const RESULT_ROW_SELECTOR = 'table.result-table-list > tbody > tr';
const ROW_CHECKBOX_SELECTOR = 'td.seq input[type="checkbox"], input.cbItem';
const SELECT_ALL_SELECTOR = '#selectCheckAll1, .checkAll, thead input[type="checkbox"]';
const BADGE_CLASS = 'cnki-hv-badge';
const BADGE_STYLE_ID = 'cnki-hv-badge-style';
const TITLE_TAG_RE =
  /(?:[\[【(]\s*(?:网络首发|增强出版|优先出版|免费)\s*[\]】)]|(?:网络首发|增强出版|优先出版|免费))/g;

export type SendMessageFn = (msg: ExtRequest) => Promise<unknown>;

interface SearchWatcherWindow extends Window {
  __CNKI_HV_SEARCH_WATCHER_INIT__?: boolean;
}

/** Local self-contained title normalizer (keeps IIFE content script standalone). */
export function normalizeTitle(raw: string): string {
  return (raw ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function cleanText(raw: string | null | undefined): string {
  return (raw ?? '').replace(/\s+/g, ' ').trim();
}

function mapDbCodeOrLabelToItemType(rawLabel: string, dbcode: string): string | undefined {
  const label = cleanText(rawLabel);
  if (/期刊|辑刊/.test(label)) return 'journalArticle';
  if (/博士|硕士|学位/.test(label)) return 'thesis';
  if (/会议/.test(label)) return 'conferencePaper';
  if (/报纸/.test(label)) return 'newspaperArticle';
  if (/专利/.test(label)) return 'patent';
  if (/标准/.test(label)) return 'standard';
  if (/成果|报告/.test(label)) return 'report';

  const code = dbcode.trim().toUpperCase().slice(0, 4);
  if (['CJFD', 'CJFQ', 'CAPJ', 'CJFN', 'CCJD', 'WWJD'].includes(code)) return 'journalArticle';
  if (['CDMD', 'CDFD', 'CMFD'].includes(code)) return 'thesis';
  if (['CIPD', 'CPFD', 'WWPD', 'IPFD'].includes(code)) return 'conferencePaper';
  if (code === 'CCND') return 'newspaperArticle';
  if (['SCPD', 'SCOD', 'SOPD'].includes(code)) return 'patent';
  if (['CISD', 'SCSF', 'SCHF', 'SCSD', 'SOSD'].includes(code)) return 'standard';
  if (['SNAD', 'KJBG'].includes(code)) return 'report';

  return label || undefined;
}

function resolveDetailUrl(rawHref: string, origin?: string): string {
  const href = rawHref.trim();
  if (!href || /^javascript:/i.test(href) || href === '#') {
    return '';
  }

  let base = origin;
  if (!base && typeof window !== 'undefined' && window.location?.origin) {
    if (/^https?:\/\//i.test(window.location.origin)) {
      base = window.location.origin;
    }
  }
  if (!base) {
    base = 'https://kns.cnki.net';
  }

  let resolved = href;
  try {
    resolved = new URL(href, base).href;
  } catch {
    resolved = href.startsWith('/') ? `${base.replace(/\/$/, '')}${href}` : href;
  }

  return resolved.replace(/([?&]uniplatform=)([A-Za-z0-9]+)/i, '$1NZKPT');
}

function extractUrlParams(url: string): { filename: string; dbname: string; dbcode: string } {
  if (!url) return { filename: '', dbname: '', dbcode: '' };
  try {
    const u = new URL(url);
    const getCI = (key: string): string => {
      for (const [k, v] of u.searchParams.entries()) {
        if (k.toLowerCase() === key) return v.trim();
      }
      return '';
    };
    return {
      filename: getCI('filename'),
      dbname: getCI('dbname'),
      dbcode: getCI('dbcode').toUpperCase(),
    };
  } catch {
    return { filename: '', dbname: '', dbcode: '' };
  }
}

function parseAuthorsCell(authorCell: Element | null): string[] {
  if (!authorCell) return [];
  const links = Array.from(authorCell.querySelectorAll('a'));
  if (links.length > 0) {
    const fromLinks = links
      .map((a) => {
        const clone = a.cloneNode(true) as HTMLElement;
        clone.querySelectorAll('sup, .marktip').forEach((el) => el.remove());
        return cleanText(clone.textContent);
      })
      .filter(Boolean);
    if (fromLinks.length > 0) {
      return fromLinks;
    }
  }

  const clone = authorCell.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('sup, .marktip').forEach((el) => el.remove());
  const raw = cleanText(clone.textContent)
    .replace(/\[\d+\]/g, '')
    .replace(/(?:通讯作者|第一作者|网络首发|优先出版)/g, '')
    .replace(/[*#†‡]+/g, '');

  return raw
    .split(/[;；,，、]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function cleanCountText(raw: string | null | undefined): string {
  const txt = cleanText(raw);
  if (!txt || txt === '-' || txt === '--') return '';
  return txt;
}

/**
 * Pure parser for a single KNS8S search result table row.
 */
export function extractRowSummary(
  tr: HTMLTableRowElement,
  origin?: string,
): CheckedRowSummary | null {
  const titleLink = tr.querySelector<HTMLAnchorElement>('td.name a.fz14, td.name a');
  if (!titleLink) return null;

  const titleClone = titleLink.cloneNode(true) as HTMLElement;
  titleClone.querySelectorAll(`.marktip, .${BADGE_CLASS}`).forEach((el) => el.remove());
  const title = cleanText(titleClone.textContent).replace(TITLE_TAG_RE, '').replace(/\s+/g, ' ').trim();
  if (!title) return null;

  const checkbox = tr.querySelector<HTMLInputElement>(ROW_CHECKBOX_SELECTOR);
  const cnkiExportId = checkbox?.value?.trim() || '';
  // Parse fallback triple from CNKI checkbox export value: "CJFDLAST2024!JSJX202403012!1!0"
  let exportDbname = '';
  let exportFilename = '';
  if (cnkiExportId.includes('!')) {
    const parts = cnkiExportId.split('!');
    if (parts.length >= 2) {
      exportDbname = parts[0].trim();
      exportFilename = parts[1].trim();
    }
  }

  const rawHref = titleLink.getAttribute('href') || '';
  const detailUrl = resolveDetailUrl(rawHref, origin);

  const metaEl = tr.querySelector<HTMLElement>('[data-filename]');
  const dbnameEl = metaEl?.dataset.dbname ? metaEl : tr.querySelector<HTMLElement>('[data-dbname]');
  const urlParams = extractUrlParams(detailUrl);

  const cnkiFilename = metaEl?.dataset.filename?.trim() || urlParams.filename || exportFilename || '';
  const cnkiDbname = dbnameEl?.dataset.dbname?.trim() || urlParams.dbname || exportDbname || '';
  const cnkiDbcode = cnkiDbname
    ? cnkiDbname.slice(0, 4).toUpperCase()
    : metaEl?.dataset.dbcode?.trim().toUpperCase() || urlParams.dbcode || '';

  const authors = parseAuthorsCell(tr.querySelector('td.author'));

  const sourceCell = tr.querySelector('td.source');
  let source = '';
  if (sourceCell) {
    const sourceLink = sourceCell.querySelector('a');
    if (sourceLink) {
      const sClone = sourceLink.cloneNode(true) as HTMLElement;
      sClone.querySelectorAll('.marktip').forEach((el) => el.remove());
      source = cleanText(sClone.textContent);
    } else {
      const sClone = sourceCell.cloneNode(true) as HTMLElement;
      sClone.querySelectorAll('.marktip').forEach((el) => el.remove());
      source = cleanText(sClone.textContent);
    }
  }

  const publishDate = cleanText(tr.querySelector('td.date')?.textContent);
  const year = publishDate.match(/\d{4}/)?.[0] || '';
  const citationCount = cleanCountText(tr.querySelector('td.quote')?.textContent);
  const downloadCount = cleanCountText(tr.querySelector('td.download')?.textContent);
  const rawDbType = cleanText(tr.querySelector('td.data')?.textContent);
  const itemType = mapDbCodeOrLabelToItemType(rawDbType, cnkiDbcode);

  const summary: CheckedRowSummary = {
    title,
    detailUrl,
    cnkiExportId,
    cnkiFilename,
    cnkiDbname,
    cnkiDbcode,
    authors,
    source,
    year,
    publishDate,
    citationCount,
    downloadCount,
  };
  if (itemType) {
    summary.itemType = itemType;
  }

  return summary;
}

export function collectCheckedRows(doc: Document = document, origin?: string): CheckedRowSummary[] {
  const rows = Array.from(doc.querySelectorAll<HTMLTableRowElement>(RESULT_ROW_SELECTOR));
  const checked: CheckedRowSummary[] = [];

  for (const tr of rows) {
    const cb = tr.querySelector<HTMLInputElement>(ROW_CHECKBOX_SELECTOR);
    if (!cb || !cb.checked) continue;
    const summary = extractRowSummary(tr, origin);
    if (summary) {
      checked.push(summary);
    }
  }

  return checked;
}

const SEARCH_CAPTCHA_TITLE_RE =
  /(?:超时|安全|滑[动块]|拼图|人机|行为|访问|请完成|请求)验证|验证码|captcha/i;

export function isSearchCaptchaPage(doc: Document, url: string): boolean {
  const lowerUrl = (url || '').toLowerCase();
  if (lowerUrl.includes('/verify/') || lowerUrl.includes('captcha')) {
    return true;
  }
  if (doc.querySelector(RESULT_ROW_SELECTOR)) {
    return false;
  }
  const title = (doc.title || '').trim();
  return SEARCH_CAPTCHA_TITLE_RE.test(title);
}

/**
 * Finds the best matching row for Level-3 title search fallback.
 * Prefers exact normalized title match; falls back to highest-overlap containment match.
 */
export function findBestTitleMatch(
  doc: Document,
  targetTitle: string,
  origin?: string,
): CheckedRowSummary | null {
  const targetNorm = normalizeTitle(targetTitle);
  if (!targetNorm) return null;

  const rows = Array.from(doc.querySelectorAll<HTMLTableRowElement>(RESULT_ROW_SELECTOR));
  const summaries: CheckedRowSummary[] = [];
  for (const tr of rows) {
    const summary = extractRowSummary(tr, origin);
    if (summary) {
      summaries.push(summary);
    }
  }

  // Pass 1: exact normalized title match
  for (const row of summaries) {
    if (normalizeTitle(row.title) === targetNorm) {
      return row;
    }
  }

  // Pass 2: fuzzy title match (Myers edit distance + edit-script shape discrimination)
  for (const row of summaries) {
    if (matchTitle(row.title, targetTitle)) {
      return row;
    }
  }

  // Pass 3: containment match with highest similarity
  let bestRow: CheckedRowSummary | null = null;
  let bestScore = 0;

  for (const row of summaries) {
    const rowNorm = normalizeTitle(row.title);
    if (!rowNorm) continue;
    if (rowNorm.includes(targetNorm) || targetNorm.includes(rowNorm)) {
      const score = Math.min(rowNorm.length, targetNorm.length) / Math.max(rowNorm.length, targetNorm.length);
      if (score > bestScore) {
        bestScore = score;
        bestRow = row;
      }
    }
  }

  return bestRow;
}

export function ensureBadgeStyles(doc: Document = document): void {
  if (doc.getElementById(BADGE_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = BADGE_STYLE_ID;
  style.textContent = `
.${BADGE_CLASS} {
  display: inline-flex;
  align-items: center;
  margin-left: 6px;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 1.5;
  font-weight: 500;
  vertical-align: middle;
  white-space: nowrap;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
}
.${BADGE_CLASS}--pending {
  background: #e2e8f0;
  color: #334155;
  border: 1px solid #cbd5e1;
}
.${BADGE_CLASS}--partial {
  background: #fef3c7;
  color: #92400e;
  border: 1px solid #fcd34d;
}
.${BADGE_CLASS}--fetching {
  background: #dbeafe;
  color: #1d4ed8;
  border: 1px solid #93c5fd;
}
.${BADGE_CLASS}--done {
  background: #dcfce7;
  color: #15803d;
  border: 1px solid #86efac;
}
.${BADGE_CLASS}--failed {
  background: #fee2e2;
  color: #b91c1c;
  border: 1px solid #fca5a5;
}
`.trim();
  (doc.head || doc.documentElement)?.appendChild(style);
}

export function applyKnownBadges(
  rowMap: Map<string, HTMLTableRowElement>,
  statusMap: Record<string, KnownBadgeInfo | null | undefined>,
  doc: Document = document,
): void {
  ensureBadgeStyles(doc);

  for (const [rowId, tr] of rowMap.entries()) {
    const nameCell = tr.querySelector<HTMLElement>('td.name');
    if (!nameCell) continue;

    const info = statusMap[rowId];
    const existing = nameCell.querySelector<HTMLSpanElement>(`.${BADGE_CLASS}`);

    if (!info) {
      existing?.remove();
      continue;
    }

    const badge = existing ?? doc.createElement('span');
    let label = '待抓';
    let mod = 'pending';

    if (info.status === 'done') {
      label =
        typeof info.refCount === 'number' ? `已齐 ✓ (引文 ${info.refCount})` : '已齐 ✓';
      mod = 'done';
    } else if (info.status === 'partial') {
      label =
        typeof info.refCount === 'number' ? `部分完成 (引文 ${info.refCount})` : '部分完成';
      mod = 'partial';
    } else if (info.status === 'failed') {
      label = '失败';
      mod = 'failed';
    } else if (info.status === 'fetching') {
      label = '抓取中…';
      mod = 'fetching';
    } else {
      label = '待抓';
      mod = 'pending';
    }

    badge.className = `${BADGE_CLASS} ${BADGE_CLASS}--${mod}`;
    badge.textContent = label;
    badge.dataset.uid = info.uid;

    if (!existing) {
      nameCell.appendChild(badge);
    }
  }
}

function defaultSendMessage(msg: ExtRequest): Promise<unknown> {
  return new Promise((resolve) => {
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
        resolve(undefined);
        return;
      }
      const sendFn = chrome.runtime.sendMessage as (
        message: ExtRequest,
        callback: (response: unknown) => void,
      ) => unknown;
      const maybePromise = sendFn(msg, (response: unknown) => {
        void chrome.runtime.lastError;
        resolve(response);
      });
      if (
        maybePromise &&
        typeof maybePromise === 'object' &&
        'then' in maybePromise &&
        typeof (maybePromise as Promise<unknown>).then === 'function'
      ) {
        (maybePromise as Promise<unknown>).then(resolve, () => resolve(undefined));
      }
    } catch {
      resolve(undefined);
    }
  });
}

function isBatchClearClickTarget(target: Element): boolean {
  const batchBox = target.closest('#batchOpsBox');
  if (!batchBox) return false;
  const clickable = target.closest('a, button, [role="button"], .clear, [class*="clear"]');
  if (!clickable) return false;
  const text = cleanText(clickable.textContent);
  return (
    clickable.matches('.clear, [class*="clear"], [id*="clear"]') ||
    /清除|清空|取消/.test(text)
  );
}

function isBadgeOnlyMutation(mutations: MutationRecord[]): boolean {
  for (const m of mutations) {
    const nodes = [...Array.from(m.addedNodes), ...Array.from(m.removedNodes)];
    if (nodes.length === 0) {
      const el = m.target instanceof Element ? m.target : null;
      if (!el || (!el.classList.contains(BADGE_CLASS) && el.id !== BADGE_STYLE_ID)) {
        return false;
      }
      continue;
    }
    for (const node of nodes) {
      if (!(node instanceof Element)) return false;
      if (!node.classList.contains(BADGE_CLASS) && node.id !== BADGE_STYLE_ID) {
        return false;
      }
    }
  }
  return true;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function lookupTitleInSearchPage(
  targetTitle: string,
  options?: {
    doc?: Document;
    win?: Window;
    maxWaitMs?: number;
    pollIntervalMs?: number;
  },
): Promise<TitleSearchLookupOutcome> {
  const doc = options?.doc ?? document;
  const win = options?.win ?? window;
  const maxWaitMs = options?.maxWaitMs ?? 5000;
  const pollIntervalMs = options?.pollIntervalMs ?? 200;
  const currentUrl = win.location?.href || '';

  if (isSearchCaptchaPage(doc, currentUrl)) {
    return { outcome: 'CAPTCHA_REQUIRED', currentUrl };
  }

  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (isSearchCaptchaPage(doc, win.location?.href || currentUrl)) {
      return { outcome: 'CAPTCHA_REQUIRED', currentUrl: win.location?.href || currentUrl };
    }
    if (doc.querySelector(RESULT_ROW_SELECTOR)) {
      break;
    }
    const noResultEl = doc.querySelector('.no-result, .no-data, .nodata');
    if (noResultEl || /没有找到相关数据|暂无数据/.test(doc.body?.textContent || '')) {
      return { outcome: 'NOT_FOUND', reason: '检索结果为空' };
    }
    await sleep(pollIntervalMs);
  }

  if (isSearchCaptchaPage(doc, win.location?.href || currentUrl)) {
    return { outcome: 'CAPTCHA_REQUIRED', currentUrl: win.location?.href || currentUrl };
  }

  const origin =
    win.location?.origin && /^https?:\/\//i.test(win.location.origin)
      ? win.location.origin
      : undefined;
  const match = findBestTitleMatch(doc, targetTitle, origin);
  if (match) {
    return { outcome: 'FOUND', row: match };
  }

  return { outcome: 'NOT_FOUND', reason: `未在检索结果中匹配到篇名: ${targetTitle}` };
}

export interface SearchWatcherOptions {
  doc?: Document;
  win?: Window;
  sendMessage?: SendMessageFn;
  registerChromeListener?: boolean;
  batchScanDelayMs?: number;
  badgeDebounceMs?: number;
}

export function initSearchWatcher(options?: SearchWatcherOptions): () => void {
  const doc = options?.doc ?? document;
  const win = options?.win ?? window;
  const sendMessage = options?.sendMessage ?? defaultSendMessage;
  const batchScanDelayMs = options?.batchScanDelayMs ?? 80;
  const badgeDebounceMs = options?.badgeDebounceMs ?? 200;

  let batchScanTimer: ReturnType<typeof setTimeout> | null = null;
  let badgeRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let isApplyingBadges = false;

  const getOrigin = (): string | undefined =>
    win.location?.origin && /^https?:\/\//i.test(win.location.origin)
      ? win.location.origin
      : undefined;

  const refreshBadges = async (): Promise<void> => {
    const rows = Array.from(doc.querySelectorAll<HTMLTableRowElement>(RESULT_ROW_SELECTOR));
    if (rows.length === 0) return;

    const queries: KnownStatusQueryItem[] = [];
    const rowMap = new Map<string, HTMLTableRowElement>();
    const origin = getOrigin();

    rows.forEach((tr, idx) => {
      const summary = extractRowSummary(tr, origin);
      if (!summary) return;
      const rowId = `row_${idx}_${summary.cnkiFilename || normalizeTitle(summary.title).slice(0, 24)}`;
      rowMap.set(rowId, tr);
      queries.push({
        rowId,
        cnkiFilename: summary.cnkiFilename,
        title: summary.title,
      });
    });

    if (queries.length === 0) return;

    const resp = await sendMessage({ type: 'QUERY_KNOWN_STATUS', queries });
    if (!resp || typeof resp !== 'object') return;

    const statusMap = (
      'map' in resp && resp.map && typeof resp.map === 'object'
        ? resp.map
        : 'results' in resp && resp.results && typeof resp.results === 'object'
          ? resp.results
          : resp
    ) as Record<string, KnownBadgeInfo | null | undefined>;

    isApplyingBadges = true;
    try {
      applyKnownBadges(rowMap, statusMap, doc);
    } finally {
      isApplyingBadges = false;
    }
  };

  const scheduleBadgeRefresh = (): void => {
    if (badgeRefreshTimer !== null) {
      clearTimeout(badgeRefreshTimer);
    }
    badgeRefreshTimer = setTimeout(() => {
      badgeRefreshTimer = null;
      void refreshBadges();
    }, badgeDebounceMs);
  };

  const scheduleBatchScan = (): void => {
    if (batchScanTimer !== null) {
      clearTimeout(batchScanTimer);
    }
    batchScanTimer = setTimeout(() => {
      batchScanTimer = null;
      const items = collectCheckedRows(doc, getOrigin());
      if (items.length > 0) {
        void sendMessage({ type: 'UPSERT_CHECKED_ITEMS', items }).then(() => {
          scheduleBadgeRefresh();
        });
      } else {
        scheduleBadgeRefresh();
      }
    }, batchScanDelayMs);
  };

  const onChange = (event: Event): void => {
    const target = event.target;
    if (!(target instanceof Element)) return;

    if (target.matches(SELECT_ALL_SELECTOR)) {
      scheduleBatchScan();
      return;
    }

    if (target.matches(ROW_CHECKBOX_SELECTOR) && target instanceof HTMLInputElement) {
      const tr = target.closest('tr');
      if (!tr) return;
      const summary = extractRowSummary(tr as HTMLTableRowElement, getOrigin());
      if (!summary) return;

      if (target.checked) {
        void sendMessage({ type: 'UPSERT_CHECKED_ITEMS', items: [summary] }).then(() => {
          scheduleBadgeRefresh();
        });
      } else {
        void sendMessage({
          type: 'UNCHECK_ITEM',
          cnkiFilename: summary.cnkiFilename,
          title: summary.title,
        }).then(() => {
          scheduleBadgeRefresh();
        });
      }
    }
  };

  const onClick = (event: Event): void => {
    const target = event.target;
    if (!(target instanceof Element)) return;

    if (target.matches(SELECT_ALL_SELECTOR) || isBatchClearClickTarget(target)) {
      scheduleBatchScan();
    }
  };

  doc.addEventListener('change', onChange, true);
  doc.addEventListener('click', onClick, true);

  let observer: MutationObserver | null = null;
  if (typeof MutationObserver !== 'undefined') {
    const observeRoot =
      doc.getElementById('ModuleSearchResult') || doc.body || doc.documentElement;
    if (observeRoot) {
      observer = new MutationObserver((mutations) => {
        if (isApplyingBadges || isBadgeOnlyMutation(mutations)) return;
        scheduleBadgeRefresh();
      });
      observer.observe(observeRoot, { childList: true, subtree: true });
    }
  }

  let chromeListener:
    | ((
        message: ExtRequest,
        sender: chrome.runtime.MessageSender,
        sendResponse: (response?: unknown) => void,
      ) => boolean | void)
    | null = null;

  const shouldRegisterChrome =
    options?.registerChromeListener ??
    (typeof chrome !== 'undefined' && Boolean(chrome.runtime?.onMessage));

  if (shouldRegisterChrome && typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chromeListener = (message, _sender, sendResponse) => {
      if (message && message.type === 'FIND_TITLE_MATCH_IN_SEARCH') {
        void lookupTitleInSearchPage(message.targetTitle, { doc, win }).then(
          (outcome) => {
            sendResponse(outcome);
          },
          (err) => {
            sendResponse({
              outcome: 'NOT_FOUND',
              reason: err instanceof Error ? err.message : String(err),
            } satisfies TitleSearchLookupOutcome);
          },
        );
        return true;
      }
      return undefined;
    };
    chrome.runtime.onMessage.addListener(chromeListener);
  }

  scheduleBadgeRefresh();

  return () => {
    doc.removeEventListener('change', onChange, true);
    doc.removeEventListener('click', onClick, true);
    if (batchScanTimer !== null) clearTimeout(batchScanTimer);
    if (badgeRefreshTimer !== null) clearTimeout(badgeRefreshTimer);
    observer?.disconnect();
    if (chromeListener && typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
      chrome.runtime.onMessage.removeListener(chromeListener);
    }
  };
}

const isExtensionBrowserContext =
  typeof window !== 'undefined' &&
  typeof document !== 'undefined' &&
  typeof chrome !== 'undefined' &&
  Boolean(chrome.runtime?.id) &&
  Boolean(chrome.runtime?.onMessage);

if (isExtensionBrowserContext) {
  const swWin = window as SearchWatcherWindow;
  if (!swWin.__CNKI_HV_SEARCH_WATCHER_INIT__) {
    swWin.__CNKI_HV_SEARCH_WATCHER_INIT__ = true;
    initSearchWatcher();
  }
}
