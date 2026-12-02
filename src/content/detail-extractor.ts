/**
 * ISOLATED World content script (run_at: document_start) for CNKI detail pages.
 * Buffers MAIN-world citation-api tap messages from document_start, detects
 * 2026 anti-crawl anomalies without false positives, extracts CNKI.js-aligned
 * TKA metadata, paginates references, falls back to DOM, and deduplicates.
 */

import type {
  ConfirmableSlot,
  ExtRequest,
  HarvestedDetailPayload,
  HarvestOutcome,
  PdfDownloadTriggerOutcome,
  ReferenceItem,
} from '../shared/types';

export const TAP_SOURCE = '__CNKI_HV_NET_TAP__' as const;
export const TAP_CMD_SOURCE = '__CNKI_HV_NET_TAP_CMD__' as const;
export const TAP_REPLY_SOURCE = '__CNKI_HV_NET_TAP_REPLY__' as const;

export type PageAnomaly = 'OK' | 'CAPTCHA' | 'AUTO_LOGIN' | 'EXPIRED';

export type ParsedDetailMeta = Omit<
  HarvestedDetailPayload,
  'references' | 'referenceTotalCount' | 'confirmedEmptyFields'
>;

export interface TapRequestMeta {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

export interface BufferedTapEntry {
  url: string;
  payload: unknown;
  receivedAt: number;
  request?: TapRequestMeta;
}

export interface DetailNetBuffer {
  references: BufferedTapEntry[];
  metrics: BufferedTapEntry[];
  inFlightRefCount: number;
  lastEventAt: number;
  reset(): void;
  pushMessage(data: unknown): boolean;
}

interface DetailExtractorWindow extends Window {
  __CNKI_HV_DETAIL_EXTRACTOR_INIT__?: boolean;
}

const REF_CONTAINER_SELECTOR = '#refpartdiv, .references, [data-id="references"]';

const TOP_TIP_DOT_STRICT_RE =
  /^(?<pub>.+?)\s*\.\s*(?<year>\d{4})\s*(?:,\s*(?<vol>\d+))?\s*(?:\(\s*0*(?<iss>\d+)\s*\))?\s*(?::\s*(?<pages>[\d,\s-]+))?/;

const TOP_TIP_DOT_RE =
  /^(?<pub>.+?)\s*\.\s*(?<year>\d{4})?\s*(?:,\s*(?<vol>\d+))?\s*(?:\(\s*0*(?<iss>\d+)\s*\))?\s*(?::\s*(?<pages>[\d,\s-]+))?/;

const TOP_TIP_SPACE_RE =
  /^(?<pub>.+?)\s+(?<year>\d{4})\s*(?:,\s*(?<vol>\d+))?\s*(?:\(\s*0*(?<iss>\d+)\s*\))?\s*(?::\s*(?<pages>[\d,\s-]+))?/;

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

function stripHtmlTags(raw: string): string {
  return raw.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createNetTapBuffer(): DetailNetBuffer {
  const buf: DetailNetBuffer = {
    references: [],
    metrics: [],
    inFlightRefCount: 0,
    lastEventAt: 0,
    reset() {
      buf.references = [];
      buf.metrics = [];
      buf.inFlightRefCount = 0;
      buf.lastEventAt = 0;
    },
    pushMessage(data: unknown): boolean {
      if (!data || typeof data !== 'object') return false;
      const msg = data as {
        source?: unknown;
        kind?: unknown;
        phase?: unknown;
        url?: unknown;
        payload?: unknown;
        request?: unknown;
      };
      if (msg.source !== TAP_SOURCE) return false;
      const now = Date.now();
      if (msg.kind === 'REF_NET') {
        if (msg.phase === 'start') {
          buf.inFlightRefCount += 1;
        } else if (msg.phase === 'end') {
          buf.inFlightRefCount = Math.max(0, buf.inFlightRefCount - 1);
        }
        buf.lastEventAt = now;
        return true;
      }
      const request =
        msg.request && typeof msg.request === 'object'
          ? (msg.request as TapRequestMeta)
          : undefined;
      const entry: BufferedTapEntry = {
        url: typeof msg.url === 'string' ? msg.url : '',
        payload: msg.payload,
        receivedAt: now,
        ...(request ? { request } : {}),
      };
      if (msg.kind === 'REFERENCES') {
        buf.references.push(entry);
        buf.lastEventAt = now;
        return true;
      }
      if (msg.kind === 'METRICS') {
        buf.metrics.push(entry);
        buf.lastEventAt = now;
        return true;
      }
      return false;
    },
  };
  return buf;
}

const globalNetBuffer = createNetTapBuffer();

const CAPTCHA_TITLE_RE =
  /(?:超时|安全|滑[动块]|拼图|人机|行为|访问|请完成|请求)验证|验证码|captcha/i;

const CAPTCHA_IFRAME_SRC_RE = /\/verify\/|captcha|tcaptcha|geetest|nc_[\w-]*verify/i;

const EXPLICIT_CAPTCHA_WIDGET_SELECTOR = [
  '.verifybox',
  '.verify-img-panel',
  '.verify-bar-area',
  '.slide-verify',
  '.geetest_panel',
  '.tcaptcha-transform',
  '#tcaptcha_iframe',
  '[id*="captcha" i]',
  '[class*="captcha-modal" i]',
  '[class*="verify-pop" i]',
  '[class*="verify-modal" i]',
].join(', ');

const GENERIC_MODAL_SELECTOR =
  '.layui-layer, .el-dialog, [role="dialog"], .modal, .popup-box, .pop-verify';

const MODAL_CAPTCHA_TEXT_RE =
  /(?:安全|滑[动块]|拼图|行为|人机|点击|拖动)验证|拖动滑块|向右滑动|完成拼图|请输入验证码|请完成.*验证|验证码|captcha/i;

function isPopupNodeVisible(el: Element, win?: Window): boolean {
  let cur: Element | null = el;
  while (cur && cur.tagName.toLowerCase() !== 'body') {
    if (cur.hasAttribute('hidden')) return false;
    const styleAttr = (cur.getAttribute('style') || '').toLowerCase();
    if (/display\s*:\s*none|visibility\s*:\s*hidden/.test(styleAttr)) return false;
    if (cur instanceof HTMLElement) {
      if (cur.style?.display === 'none' || cur.style?.visibility === 'hidden') return false;
      if (cur.style?.opacity === '0') return false;
    }
    if (win && typeof win.getComputedStyle === 'function') {
      try {
        const cs = win.getComputedStyle(cur);
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') {
          return false;
        }
      } catch {
        // Ignore computed style issues
      }
    }
    cur = cur.parentElement;
  }
  return true;
}

/**
 * Detects an IN-PAGE visible verification popup/modal/iframe (e.g. triggered when clicking
 * Reference Page 2 in Enhanced Mode). Strictly requires the widget to be VISIBLE so hidden
 * CNKI '拼图' HTML never triggers false positives!
 */
export function hasVisibleCaptchaPopup(doc: Document, win?: Window): boolean {
  // 1. Visible verification / captcha iframe
  const iframes = Array.from(doc.querySelectorAll('iframe'));
  for (const frame of iframes) {
    const src = (frame.getAttribute('src') || '').trim();
    if (src && CAPTCHA_IFRAME_SRC_RE.test(src) && isPopupNodeVisible(frame, win)) {
      return true;
    }
  }

  // 2. Visible explicit captcha/slider widget container
  const explicitWidgets = Array.from(doc.querySelectorAll(EXPLICIT_CAPTCHA_WIDGET_SELECTOR));
  for (const widget of explicitWidgets) {
    if (!isPopupNodeVisible(widget, win)) continue;
    const text = cleanText(widget.textContent);
    if (
      widget.tagName.toLowerCase() === 'iframe' ||
      MODAL_CAPTCHA_TEXT_RE.test(text) ||
      Boolean(widget.querySelector('canvas, .verify-move-block, .nc_iconfont, .geetest_slider_button'))
    ) {
      return true;
    }
  }

  // 3. Generic visible modal/dialog containing verification challenge text
  const modals = Array.from(doc.querySelectorAll(GENERIC_MODAL_SELECTOR));
  for (const modal of modals) {
    if (!isPopupNodeVisible(modal, win)) continue;
    const text = cleanText(modal.textContent);
    if (text && MODAL_CAPTCHA_TEXT_RE.test(text)) {
      return true;
    }
  }

  return false;
}

/**
 * 2026 Anti-Crawl & Anomaly Detection.
 * STRICT RULES:
 * - NEVER inspect hidden body text for '拼图' (always present hidden in normal CNKI HTML).
 * - NEVER match bare '验证' against doc.title (academic paper titles frequently contain '验证').
 */
export function detectPageAnomaly(
  doc: Document,
  url: string,
  win?: Window,
): PageAnomaly {
  const lowerUrl = (url || '').toLowerCase();
  const title = (doc.title || '').trim();

  if (lowerUrl.includes('/verify/') || lowerUrl.includes('captcha')) {
    return 'CAPTCHA';
  }

  if (hasVisibleCaptchaPopup(doc, win)) {
    return 'CAPTCHA';
  }

  const hasMainContent = Boolean(doc.querySelector('.wx-tit, .main-scholar'));
  if (!hasMainContent && CAPTCHA_TITLE_RE.test(title)) {
    return 'CAPTCHA';
  }

  const h1Text = cleanText(doc.querySelector('.wx-tit > h1')?.textContent);
  if (title.includes('自动登录') || h1Text === '自动登录') {
    return 'AUTO_LOGIN';
  }

  if (!hasMainContent) {
    const bodyText = doc.body?.textContent || '';
    if (/抱歉[，,]?\s*暂无数据|页面不存在|参数错误|已过期/.test(bodyText)) {
      return 'EXPIRED';
    }
  }

  return 'OK';
}

export function mapDbcodeToItemType(dbcode: string): string {
  const code = (dbcode || '').trim().toUpperCase().slice(0, 4);
  if (['CJFD', 'CJFQ', 'CAPJ', 'CJFN', 'CCJD', 'WWJD'].includes(code)) {
    return 'journalArticle';
  }
  if (['CDMD', 'CDFD', 'CMFD'].includes(code)) {
    return 'thesis';
  }
  if (['CIPD', 'CPFD', 'WWPD', 'IPFD'].includes(code)) {
    return 'conferencePaper';
  }
  if (code === 'CCND') {
    return 'newspaperArticle';
  }
  if (['SCPD', 'SCOD', 'SOPD'].includes(code)) {
    return 'patent';
  }
  if (['CISD', 'SCSF', 'SCHF', 'SCSD', 'SOSD'].includes(code)) {
    return 'standard';
  }
  if (['SNAD', 'KJBG'].includes(code)) {
    return 'report';
  }
  return 'other';
}

function readInputOrText(doc: Document, selector: string): string {
  const el = doc.querySelector(selector);
  if (!el) return '';
  if ('value' in el && typeof (el as HTMLInputElement).value === 'string') {
    const val = (el as HTMLInputElement).value.trim();
    if (val) return val;
  }
  const attrVal = el.getAttribute('value')?.trim();
  if (attrVal) return attrVal;
  return cleanText(el.textContent);
}

function extractUrlParams(url: string): { filename: string; dbcode: string; dbname: string } {
  if (!url) return { filename: '', dbcode: '', dbname: '' };
  try {
    const parsed = new URL(url);
    const getCI = (key: string): string => {
      for (const [k, v] of parsed.searchParams.entries()) {
        if (k.toLowerCase() === key) return v.trim();
      }
      return '';
    };
    return {
      filename: getCI('filename'),
      dbcode: getCI('dbcode').toUpperCase(),
      dbname: getCI('dbname'),
    };
  } catch {
    return { filename: '', dbcode: '', dbname: '' };
  }
}

function isHiddenInlineNode(el: Element): boolean {
  if (el.hasAttribute('hidden')) return true;
  const styleAttr = el.getAttribute('style') || '';
  if (/display\s*:\s*none/i.test(styleAttr)) return true;
  if (el instanceof HTMLElement && el.style?.display === 'none') return true;
  return false;
}

function extractTitle(doc: Document): string {
  const titleEl =
    doc.querySelector('.wx-tit > h1') ||
    doc.querySelector('.h1-scholar') ||
    doc.querySelector('.wx-tit h1');
  if (!titleEl) return '';

  const clone = titleEl.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('#corr-video, .type, script, style').forEach((el) => el.remove());

  // Remove hidden nodes while keeping <sup>/<sub> text intact
  const descendants = Array.from(clone.querySelectorAll('*'));
  for (const node of descendants) {
    if (isHiddenInlineNode(node)) {
      node.remove();
    }
  }

  let title = cleanText(clone.textContent);
  // Fix English colon sandwiched between Chinese characters
  title = title.replace(/([\u4e00-\u9fff])\s*:\s*([\u4e00-\u9fff])/g, '$1：$2');
  return title;
}

function extractAuthors(doc: Document): string[] {
  const directLinks = Array.from(doc.querySelectorAll<HTMLElement>('#authorpart > span > a'));
  if (directLinks.length > 0) {
    const authors = directLinks
      .map((a) => {
        const clone = a.cloneNode(true) as HTMLElement;
        clone.querySelectorAll('sup').forEach((s) => s.remove());
        return cleanText(clone.textContent);
      })
      .filter(Boolean);
    if (authors.length > 0) return authors;
  }

  const authorPart = doc.querySelector<HTMLElement>('#authorpart');
  if (authorPart) {
    const clone = authorPart.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('sup').forEach((s) => s.remove());
    const authors = cleanText(clone.textContent)
      .split(/[,，;；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (authors.length > 0) return authors;
  }

  const scholarLinks = Array.from(doc.querySelectorAll<HTMLElement>('.author > span > a, .author a'));
  if (scholarLinks.length > 0) {
    return scholarLinks
      .map((a) => {
        const clone = a.cloneNode(true) as HTMLElement;
        clone.querySelectorAll('sup').forEach((s) => s.remove());
        return cleanText(clone.textContent);
      })
      .filter(Boolean);
  }

  return [];
}

function extractAbstract(doc: Document): string {
  const absEl = doc.querySelector('.abstract-text') || doc.querySelector('#ChDivSummary');
  if (!absEl) return '';

  const clone = absEl.cloneNode(true) as HTMLElement;
  clone
    .querySelectorAll('#ChDivSummaryMore, #ChDivSummaryReset, .more, script, style')
    .forEach((el) => el.remove());

  let text = cleanText(clone.textContent);
  text = text.replace(/AbstractFilter\s*\([^)]*\)/g, '');
  text = text.replace(/^摘要\s*[：:]\s*/, '');
  text = text.replace(/(?:\s*(?:更多|还原))+$/g, '');
  return cleanText(text);
}

function extractKeywords(doc: Document): string[] {
  const seen = new Set<string>();
  const pushUnique = (raw: string, out: string[]): void => {
    const cleaned = cleanText(raw).replace(/[;；,，\s]+$/g, '').trim();
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    out.push(cleaned);
  };

  const results: string[] = [];
  const primaryLinks = Array.from(doc.querySelectorAll<HTMLElement>('.keywords > a'));
  const kwLinks =
    primaryLinks.length > 0
      ? primaryLinks
      : Array.from(doc.querySelectorAll<HTMLElement>('#keyword_cn a'));

  if (kwLinks.length > 0) {
    for (const a of kwLinks) {
      pushUnique(a.textContent ?? '', results);
    }
    if (results.length > 0) return results;
  }

  const kwBox = doc.querySelector('.keywords');
  if (kwBox) {
    const raw = cleanText(kwBox.textContent).replace(/^关键词\s*[：:]?\s*/, '');
    for (const part of raw.split(/[;；]+/)) {
      pushUnique(part, results);
    }
  }

  return results;
}

function extractRowValue(rowtit: Element): string {
  const next = rowtit.nextElementSibling;
  if (next && !/^rowtit/i.test(next.className || '')) {
    return cleanText(next.textContent);
  }
  const parent = rowtit.parentElement;
  if (!parent) return '';
  const clone = parent.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('[class^="rowtit"]').forEach((el) => el.remove());
  return cleanText(clone.textContent);
}

/**
 * CNKI.js-aligned detail page DOM parser for TKA and bibliographic metadata.
 */
export function parseDetailDom(doc: Document, url: string): ParsedDetailMeta {
  const urlParams = extractUrlParams(url);

  const cnkiFilename = readInputOrText(doc, '#paramfilename') || urlParams.filename;
  const cnkiDbname = readInputOrText(doc, '#paramdbname') || urlParams.dbname;
  const rawDbcode = readInputOrText(doc, '#paramdbcode') || urlParams.dbcode;
  const cnkiDbcode = (rawDbcode || (cnkiDbname ? cnkiDbname.slice(0, 4) : '')).toUpperCase();
  const cnkiExportId = readInputOrText(doc, '#export-id');
  const itemType = mapDbcodeToItemType(cnkiDbcode || cnkiDbname);

  const title = extractTitle(doc);
  const authors = extractAuthors(doc);
  const abstract = extractAbstract(doc);
  const keywords = extractKeywords(doc);

  let source = '';
  let year = '';
  let publishDate = '';
  let volume = '';
  let issue = '';
  let pages = '';
  let doi = '';
  let issn = '';
  let fund = '';

  // Parse .top-tip for journal, year, volume, issue, pages
  const topTip = doc.querySelector('.top-tip');
  if (topTip) {
    const clone = topTip.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('.icon-shoufa, .head-time, .marktip, script, style').forEach((el) => {
      el.remove();
    });
    const rawTopTip = cleanText(clone.textContent);

    let match = rawTopTip.match(TOP_TIP_DOT_STRICT_RE) || rawTopTip.match(TOP_TIP_DOT_RE);
    if (!match || !match.groups?.year) {
      const tipLinks = Array.from(clone.querySelectorAll('a'))
        .map((a) => cleanText(a.textContent))
        .filter(Boolean);
      if (tipLinks.length >= 2 && /^\d{4}/.test(tipLinks[1])) {
        const joinedMatch = `${tipLinks[0]}. ${tipLinks[1]}`.match(TOP_TIP_DOT_STRICT_RE);
        if (joinedMatch) match = joinedMatch;
      }
    }
    if (!match || !match.groups?.year) {
      const spaceMatch = rawTopTip.match(TOP_TIP_SPACE_RE);
      if (spaceMatch) match = spaceMatch;
    }

    if (match?.groups) {
      source = cleanText(match.groups.pub);
      year = (match.groups.year || '').trim();
      volume = (match.groups.vol || '').trim();
      issue = (match.groups.iss || '').trim();
      pages = cleanText(match.groups.pages);
    } else if (rawTopTip) {
      const firstLink = cleanText(clone.querySelector('a')?.textContent);
      source = firstLink || rawTopTip;
    }
  }

  // Network First Publish (.icon-shoufa / .head-time)
  const headTimeEl = doc.querySelector('.head-time');
  if (doc.querySelector('.icon-shoufa') || headTimeEl) {
    const headTime = cleanText(headTimeEl?.textContent);
    if (headTime) {
      const dateMatch = headTime.match(/\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/)?.[0] || headTime;
      if (!publishDate) publishDate = dateMatch;
      if (!year) year = dateMatch.match(/\d{4}/)?.[0] || '';
    }
  }

  // Thesis: university from .top-tip a[href*="/knavi/"], year from #ndate
  if (itemType === 'thesis') {
    const uniLink = doc.querySelector('.top-tip a[href*="/knavi/"]');
    const uniText = cleanText(uniLink?.textContent);
    if (uniText) {
      source = uniText;
    }
    const ndate = readInputOrText(doc, '#ndate');
    if (ndate) {
      year = ndate.match(/\d{4}/)?.[0] || year;
      if (!publishDate) publishDate = ndate;
    }
  }

  // Scan key-value rows: .main .container [class^="rowtit"]
  let rowtits = Array.from(doc.querySelectorAll('.main .container [class^="rowtit"]'));
  if (rowtits.length === 0) {
    rowtits = Array.from(doc.querySelectorAll('[class^="rowtit"]'));
  }

  for (const rowtit of rowtits) {
    const label = cleanText(rowtit.textContent).replace(/[：:\s]+$/g, '');
    if (!label) continue;
    const val = extractRowValue(rowtit);
    if (!val) continue;

    if (/^DOI$/i.test(label)) {
      doi = val;
    } else if (/^ISSN$/i.test(label)) {
      issn = val;
    } else if (/基金资助|基金/.test(label)) {
      fund = val;
    } else if (/会议名称/.test(label)) {
      if (itemType === 'conferencePaper' || !source) {
        source = val;
      }
    } else if (/会议时间/.test(label)) {
      if (!publishDate) publishDate = val;
      if (!year) year = val.match(/\d{4}/)?.[0] || '';
    } else if (/页码/.test(label)) {
      if (!pages) pages = val;
    } else if (/发表时间|出版时间|网络首发时间|在线发表时间/.test(label)) {
      if (!publishDate) publishDate = val;
      if (!year) year = val.match(/\d{4}/)?.[0] || '';
    }
  }

  const citeEl =
    doc.querySelector('#RefAuthorArea .num') || doc.querySelector('#citations + span');
  const citationCount = cleanText(citeEl?.textContent).replace(/[^\d]/g, '');

  return {
    detailUrl: (url || '').trim(),
    cnkiFilename,
    cnkiDbname,
    cnkiDbcode,
    cnkiExportId,
    itemType,
    title,
    authors,
    year,
    publishDate,
    source,
    volume,
    issue,
    pages,
    doi,
    issn,
    fund,
    abstract,
    keywords,
    citationCount,
  };
}

function readMetricCtc(metrics: unknown): string {
  if (!metrics) return '';
  if (Array.isArray(metrics)) {
    for (const m of metrics) {
      if (m && typeof m === 'object') {
        const entry = m as { name?: unknown; value?: unknown };
        if (typeof entry.name === 'string' && entry.name.toUpperCase() === 'CTC' && entry.value != null) {
          return String(entry.value).trim();
        }
      }
    }
    return '';
  }
  if (typeof metrics === 'object') {
    const obj = metrics as Record<string, unknown>;
    const raw = obj.CTC ?? obj.ctc;
    if (raw != null && String(raw).trim()) {
      return String(raw).trim();
    }
  }
  return '';
}

export function parseQuotationMetrics(payload: unknown): {
  byKey: Record<string, string>;
  selfCitationCount?: string;
  referenceTotalCount?: number;
} {
  const byKey: Record<string, string> = {};
  let selfCitationCount: string | undefined;
  let referenceTotalCount: number | undefined;

  if (!payload || typeof payload !== 'object') {
    return { byKey };
  }

  const root = payload as Record<string, unknown>;
  const data = root.data ?? root;

  const inspectRecord = (rec: unknown): void => {
    if (!rec || typeof rec !== 'object') return;
    const obj = rec as Record<string, unknown>;

    // Capture declared total reference count from CNKI /quotations/metrics entries
    if (typeof obj.name === 'string' && obj.value != null) {
      const lowerName = obj.name.trim().toLowerCase();
      const valStr = String(obj.value).trim();
      if (
        (lowerName === 'references' ||
          lowerName === 'ref' ||
          lowerName === 'ckwx' ||
          obj.name.includes('参考文献')) &&
        /^\d+$/.test(valStr)
      ) {
        const parsed = Number(valStr);
        if (referenceTotalCount === undefined || parsed > referenceTotalCount) {
          referenceTotalCount = parsed;
        }
      }
    }

    const ctc =
      readMetricCtc(obj.metrics) ||
      (obj.CTC != null ? String(obj.CTC).trim() : '') ||
      (obj.ctc != null ? String(obj.ctc).trim() : '');
    if (!ctc) return;

    const key =
      (typeof obj.filename === 'string' && obj.filename.trim()) ||
      (typeof obj.fn === 'string' && obj.fn.trim()) ||
      (typeof obj.FN === 'string' && obj.FN.trim()) ||
      (typeof obj.id === 'string' && obj.id.trim()) ||
      '';
    if (key) {
      byKey[key] = ctc;
    } else if (!selfCitationCount) {
      selfCitationCount = ctc;
    }
  };

  if (Array.isArray(data)) {
    data.forEach(inspectRecord);
  } else if (data && typeof data === 'object') {
    const dataObj = data as Record<string, unknown>;
    if (Array.isArray(dataObj.data)) {
      dataObj.data.forEach(inspectRecord);
    } else if (Array.isArray(dataObj.list)) {
      dataObj.list.forEach(inspectRecord);
    } else {
      inspectRecord(dataObj);
      for (const [k, v] of Object.entries(dataObj)) {
        if (v && typeof v === 'object') {
          const ctc = readMetricCtc(v);
          if (ctc) byKey[k] = ctc;
        }
      }
    }
  }

  return {
    byKey,
    ...(selfCitationCount ? { selfCitationCount } : {}),
    ...(referenceTotalCount !== undefined ? { referenceTotalCount } : {}),
  };
}

export function extractCitationApiTotal(json: unknown): number | undefined {
  if (!json || typeof json !== 'object') return undefined;
  const root = json as Record<string, unknown>;
  const dataObj =
    root.data && typeof root.data === 'object'
      ? (root.data as Record<string, unknown>)
      : null;

  const candidates = [
    dataObj?.total,
    dataObj?.totalCount,
    dataObj?.count,
    dataObj?.recordCount,
    dataObj?.totalElements,
    dataObj?.allCount,
    dataObj?.totalNum,
    root.total,
    root.totalCount,
    root.count,
    root.recordCount,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0) {
      return candidate;
    }
    if (typeof candidate === 'string' && /^\d+$/.test(candidate.trim())) {
      return Number(candidate.trim());
    }
  }
  return undefined;
}

/**
 * Parses CNKI /citation-api/v1/literature/references JSON into ReferenceItem[].
 */
export function parseCitationApiResponse(
  json: unknown,
  externalMetrics?: Record<string, string>,
): ReferenceItem[] {
  if (!json || typeof json !== 'object') return [];
  const root = json as Record<string, unknown>;

  let rawList: unknown[] | null = null;
  if (root.data && typeof root.data === 'object') {
    if (Array.isArray(root.data)) {
      rawList = root.data;
    } else {
      const dataObj = root.data as Record<string, unknown>;
      if (Array.isArray(dataObj.data)) {
        rawList = dataObj.data;
      } else if (Array.isArray(dataObj.list)) {
        rawList = dataObj.list;
      }
    }
  } else if (Array.isArray(root.list)) {
    rawList = root.list;
  }

  if (!rawList || rawList.length === 0) return [];

  const items: ReferenceItem[] = [];

  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;

    // Flatten metadata[{ name, value }]
    const meta: Record<string, string> = {};
    if (Array.isArray(rec.metadata)) {
      for (const entry of rec.metadata) {
        if (!entry || typeof entry !== 'object') continue;
        const m = entry as { name?: unknown; value?: unknown };
        if (typeof m.name !== 'string' || m.value == null) continue;
        const val = Array.isArray(m.value)
          ? m.value.map((x) => String(x ?? '').trim()).filter(Boolean).join(';')
          : String(m.value).trim();
        if (val && !meta[m.name]) {
          meta[m.name] = val;
        }
      }
    }

    const sourceObj =
      rec.source && typeof rec.source === 'object'
        ? (rec.source as Record<string, unknown>)
        : null;
    const sourceTitle =
      (typeof sourceObj?.title === 'string' ? stripHtmlTags(sourceObj.title) : '') ||
      (typeof rec.source === 'string' ? stripHtmlTags(rec.source) : '');

    const title = stripHtmlTags(
      meta.TI || (typeof rec.title === 'string' ? rec.title : '') || sourceTitle,
    );
    if (!title) continue;

    // Authors: prefer authors[].name, fallback to meta.AU split by ; / ；
    let authors: string[] = [];
    if (Array.isArray(rec.authors)) {
      authors = rec.authors
        .map((a) => {
          if (typeof a === 'string') return cleanText(a);
          if (a && typeof a === 'object' && typeof (a as { name?: unknown }).name === 'string') {
            return cleanText((a as { name: string }).name);
          }
          return '';
        })
        .filter(Boolean);
    }
    if (authors.length === 0 && meta.AU) {
      authors = meta.AU.split(/[;；,，]+/)
        .map((s) => cleanText(s))
        .filter(Boolean);
    }

    const source = stripHtmlTags(meta.LY || sourceTitle || '');
    const date = meta.PD ? cleanText(meta.PD) : undefined;
    const year =
      meta.YE?.match(/\d{4}/)?.[0] ||
      date?.match(/\d{4}/)?.[0] ||
      (rec.year != null ? String(rec.year).match(/\d{4}/)?.[0] || '' : '');

    const type =
      meta.FLAG ||
      (typeof rec.resource === 'string' ? cleanText(rec.resource) : '') ||
      meta.TB ||
      undefined;

    const cnkiFilename =
      meta.FN || (typeof rec.filename === 'string' ? cleanText(rec.filename) : '') || undefined;

    const cnkiProduct =
      (typeof rec.product === 'string' ? cleanText(rec.product) : '') || meta.DB || undefined;

    let url: string | undefined;
    if (Array.isArray(rec.relations)) {
      const zkRel = rec.relations.find(
        (r) =>
          r &&
          typeof r === 'object' &&
          (r as { scope?: unknown }).scope === 'ZKABSTRACT' &&
          typeof (r as { url?: unknown }).url === 'string' &&
          (r as { url: string }).url.trim().length > 0,
      ) as { url: string } | undefined;
      if (zkRel) {
        const trimmed = zkRel.url.trim();
        url = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
      }
    }

    const citationCount =
      meta.CF ||
      readMetricCtc(rec.metrics) ||
      (cnkiFilename && externalMetrics ? externalMetrics[cnkiFilename] : '') ||
      undefined;

    const rawIndex =
      typeof rec.index === 'number'
        ? rec.index
        : typeof rec.seq === 'number'
          ? rec.seq
          : typeof rec.order === 'number'
            ? rec.order
            : meta.SEQ && /^\d+$/.test(meta.SEQ)
              ? Number(meta.SEQ)
              : undefined;

    const item: ReferenceItem = {
      title,
      authors,
      source,
      year,
    };

    if (rawIndex !== undefined && Number.isFinite(rawIndex)) item.refIndex = rawIndex;
    if (date) item.date = date;
    if (type) item.type = type;
    if (cnkiFilename) item.cnkiFilename = cnkiFilename;
    if (cnkiProduct) item.cnkiProduct = cnkiProduct;
    if (url) item.url = url;
    if (citationCount) item.citationCount = citationCount;

    items.push(item);
  }

  return items;
}

function extractExportParamsMeta(el: Element): {
  cnkiFilename?: string;
  cnkiProduct?: string;
} {
  let cnkiFilename: string | undefined;
  let cnkiProduct: string | undefined;

  const searchIdInput = el.querySelector<HTMLInputElement>('input.search-id');
  if (searchIdInput?.id?.trim()) {
    cnkiFilename = searchIdInput.id.trim();
  }

  const exportInput = el.querySelector<HTMLInputElement>('input.exportparams');
  const exportVal = exportInput?.value?.trim() || exportInput?.getAttribute('value')?.trim() || '';
  if (exportVal) {
    // Format: "CJFD2011!FSYJ201101006!1!0"
    const parts = exportVal.split('!');
    if (parts.length >= 2) {
      if (parts[0].trim()) cnkiProduct = parts[0].trim();
      if (!cnkiFilename && parts[1].trim()) cnkiFilename = parts[1].trim();
    }
  }

  return { cnkiFilename, cnkiProduct };
}

function isPureYearOrDate(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  return /^(?:19|20)\d{2}(?:\s*[(（]\d+[)）])?(?:\s*[:：]\s*[\d,\s-]+)?$/.test(t);
}

function splitAuthorAndSource(rawRest: string): {
  authors: string[];
  source: string;
  year: string;
} {
  const cleaned = rawRest.replace(/^[.。,\s]+/, '').replace(/[.。\s]+$/, '').trim();
  if (!cleaned) return { authors: [], source: '', year: '' };

  const year = cleaned.match(/(?:19|20)\d{2}/)?.[0] || '';
  if (isPureYearOrDate(cleaned)) {
    return { authors: [], source: '', year };
  }

  // Strip trailing year/issue suffix (handles both ",2019(7751)" and ".2025")
  const withoutYear = cleaned
    .replace(/[,，.。]\s*(?:19|20)\d{2}(?:\s*[(（][^)）]*[)）])?(?:\s*[:：]\s*[\d,\s-]+)?\s*$/, '')
    .replace(/[.。,\s]+$/, '')
    .trim();

  let authorPart = '';
  let srcPart = withoutYear || cleaned;

  // Case A: English author ending in initial dot followed by ".."
  // e.g. "Fatima Samar;Desouza Kevin C.;Dawson Gregory S..Economic Analysis and Policy"
  const doubleDotIdx = srcPart.indexOf('..');
  if (doubleDotIdx > 0 && doubleDotIdx <= 200) {
    authorPart = srcPart.slice(0, doubleDotIdx + 1).trim();
    srcPart = srcPart.slice(doubleDotIdx + 2).trim();
  } else {
    // Case B: Find the separator "." or "。" between authors and journal name.
    // Prefer the LAST dot that is NOT a single uppercase English initial (e.g. "J. Ignacio" or "Edgar A.")
    let splitIdx = -1;
    for (let idx = srcPart.length - 1; idx > 0; idx -= 1) {
      const ch = srcPart[idx];
      if (ch !== '.' && ch !== '。') continue;
      const before = srcPart.slice(0, idx).trim();
      const after = srcPart.slice(idx + 1).trim();
      if (!before || !after || isPureYearOrDate(before)) continue;
      // Skip single-letter English initial followed by whitespace (e.g. "J. Ignacio", "A. Ruvalcaba")
      if (ch === '.' && /(?:^|[\s;；,，])[A-Z]$/.test(before) && /^\s/.test(srcPart.slice(idx + 1))) {
        continue;
      }
      splitIdx = idx;
      break;
    }

    if (splitIdx > 0) {
      authorPart = srcPart.slice(0, splitIdx).trim();
      srcPart = srcPart.slice(splitIdx + 1).trim();
    }
  }

  const authors = authorPart
    ? authorPart
        .split(/[,，;；、]+/)
        .map((s) => cleanText(s))
        .filter((s) => s && !isPureYearOrDate(s))
    : [];

  let source = srcPart
    .split(/[,，.。]\s*(?=(?:19|20)\d{2})/)[0]
    .replace(/[.。,\s]+$/, '')
    .trim();
  if (isPureYearOrDate(source)) {
    source = '';
  }

  return { authors, source, year };
}

function parseSingleDomRefElement(
  el: Element,
  sectionFallbackType?: string,
): ReferenceItem | null {
  const rawText = cleanText(el.textContent);
  if (!rawText) return null;

  let refIndex: number | undefined;
  const idxMatch = rawText.match(/^\[(\d+)\]\s*/);
  if (idxMatch) {
    refIndex = Number(idxMatch[1]);
  } else {
    const idxText = cleanText(el.querySelector('.number, .index, em')?.textContent);
    const numMatch = idxText.match(/\d+/);
    if (numMatch) refIndex = Number(numMatch[0]);
  }

  const exportMeta = extractExportParamsMeta(el);
  let cnkiFilename = exportMeta.cnkiFilename;
  const cnkiProduct = exportMeta.cnkiProduct;

  const anchors = Array.from(el.querySelectorAll<HTMLAnchorElement>('a'));
  const docTitleAnchor = el.querySelector<HTMLAnchorElement>('a.document-title');
  const yearIssueAnchor = el.querySelector<HTMLAnchorElement>('a.year-issue');

  let linkEl: HTMLAnchorElement | null = docTitleAnchor;
  if (!linkEl) {
    for (const a of anchors) {
      if (a.classList.contains('year-issue')) continue;
      const t = cleanText(a.textContent);
      if (t.length >= 2 && !/^(?:下载|查看|全文|引文|收藏)$/.test(t)) {
        linkEl = a;
        break;
      }
    }
  }

  // Secondary journal/source anchor in CNKI #quoted-references <li> (e.g. <a title="法商研究">法商研究</a>)
  let sourceAnchor: HTMLAnchorElement | null = null;
  if (linkEl) {
    for (const a of anchors) {
      if (a === linkEl || a === yearIssueAnchor || a.classList.contains('year-issue')) {
        continue;
      }
      const t = cleanText(a.textContent);
      if (t.length >= 2 && !isPureYearOrDate(t) && !/^(?:下载|查看|全文|引文|收藏)$/.test(t)) {
        sourceAnchor = a;
        break;
      }
    }
  }

  let url: string | undefined;
  if (linkEl) {
    const href = (linkEl.getAttribute('href') || '').trim();
    if (href && !/^javascript:/i.test(href) && href !== '#') {
      url = href.startsWith('//') ? `https:${href}` : href;
      const params = extractUrlParams(
        url.startsWith('http') ? url : `https://kns.cnki.net${url.startsWith('/') ? '' : '/'}${url}`,
      );
      if (!cnkiFilename && params.filename) cnkiFilename = params.filename;
    }
    if (!cnkiFilename && linkEl.dataset.filename) {
      cnkiFilename = linkEl.dataset.filename.trim();
    }
  }

  const authorEl = el.querySelector('.author, .authors');
  const sourceEl = el.querySelector('.source, .journal');

  let title = '';
  let authors: string[] = [];
  let source = '';
  let year = '';
  let type: string | undefined;

  // Strip leading "[11]" and optional stray leading "." (seen in CNKI Standards: "[1] . 标准化工作指南[S]. 2002")
  const bodyNoIdx = rawText.replace(/^\[\d+\]\s*/, '').replace(/^[.。]\s*/, '').trim();

  if (yearIssueAnchor) {
    year = cleanText(yearIssueAnchor.textContent).match(/(?:19|20)\d{2}/)?.[0] || '';
  }

  if (authorEl || sourceEl) {
    const titleEl = el.querySelector('.title') || linkEl;
    title = cleanText(titleEl?.textContent);
    if (authorEl) {
      authors = cleanText(authorEl.textContent)
        .split(/[,，;；、]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
    if (sourceEl) {
      const srcRaw = cleanText(sourceEl.textContent);
      if (!year) year = srcRaw.match(/(?:19|20)\d{2}/)?.[0] || '';
      source = srcRaw.split(/[,，]\s*(?=(?:19|20)\d{2})/)[0].replace(/[.。]+$/, '').trim();
    }
  } else if (linkEl) {
    const linkText = cleanText(linkEl.textContent);
    const pos = bodyNoIdx.indexOf(linkText);
    title = linkText;
    if (pos !== -1) {
      let rest = bodyNoIdx.slice(pos + linkText.length).trim();
      const typePrefix = rest.match(/^\[([A-Z]{1,2}(?:\/[A-Z]{2})?)\]/);
      if (typePrefix) {
        type = typePrefix[1];
        rest = rest.slice(typePrefix[0].length).trim();
      }
      rest = rest.replace(/^[.。]\s*/, '').trim();

      if (sourceAnchor) {
        source = cleanText(sourceAnchor.textContent);
        const srcIdx = rest.indexOf(source);
        if (srcIdx > 0) {
          const between = rest.slice(0, srcIdx).replace(/[.。,\s]+$/, '').trim();
          if (between && !isPureYearOrDate(between)) {
            authors = between
              .split(/[,，;；、]+/)
              .map((s) => s.trim())
              .filter(Boolean);
          }
        }
        if (!year) {
          year = rest.match(/(?:19|20)\d{2}/)?.[0] || '';
        }
      } else {
        const parsedRest = splitAuthorAndSource(rest);
        authors = parsedRest.authors;
        source = parsedRest.source;
        if (!year) year = parsedRest.year;
      }
    }
  } else {
    // Plain-text entry (e.g. CNKI 国际期刊 WWJDREF / Book CBBDREF with NO <a> tag):
    // "The Theory of Economic Regulation[J]. Stigler George J..The Bell Journal of Economics and Management Science,1971(1)"
    // "Rethink government with AI.[J]. Margetts Helen;Dorobantu Cosmina.Nature,2019(7751)"
    const bracketTypeMatch = bodyNoIdx.match(/^(.+?)\[([A-Z]{1,2}(?:\/[A-Z]{2})?)\]\s*[.。]?\s*(.*)$/);
    if (bracketTypeMatch) {
      title = bracketTypeMatch[1].replace(/[.。]+$/, '').trim();
      type = bracketTypeMatch[2];
      const parsedRest = splitAuthorAndSource(bracketTypeMatch[3]);
      authors = parsedRest.authors;
      source = parsedRest.source;
      if (!year) year = parsedRest.year;
    } else {
      const segments = bodyNoIdx
        .split(/\s*[.。]\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (segments.length > 0) {
        title = segments[0];
      }
      if (segments.length >= 2) {
        const parsedRest = splitAuthorAndSource(segments.slice(1).join('. '));
        authors = parsedRest.authors;
        source = parsedRest.source;
        if (!year) year = parsedRest.year;
      }
    }
  }

  // Strip trailing [J]/[S]/[D]/etc. if still attached to title
  const trailingType = title.match(/\[([A-Z]{1,2}(?:\/[A-Z]{2})?)\]$/);
  if (trailingType) {
    if (!type) type = trailingType[1];
    title = title.slice(0, title.length - trailingType[0].length).trim();
  }

  if (!title) return null;
  if (!year) {
    year = rawText.match(/(?:19|20)\d{2}/)?.[0] || '';
  }
  if (!type && sectionFallbackType) {
    type = sectionFallbackType;
  }

  const item: ReferenceItem = {
    title,
    authors,
    source,
    year,
    rawText,
  };
  if (refIndex !== undefined && Number.isFinite(refIndex)) item.refIndex = refIndex;
  if (type) item.type = type;
  if (cnkiFilename) item.cnkiFilename = cnkiFilename;
  if (cnkiProduct) item.cnkiProduct = cnkiProduct;
  if (url) item.url = url;

  return item;
}

function isBoxHidden(el: Element): boolean {
  const styleAttr = (el.getAttribute('style') || '').toLowerCase();
  if (/display\s*:\s*none/.test(styleAttr)) return true;
  if (el instanceof HTMLElement && el.style?.display === 'none') return true;
  return false;
}

function getBoxSectionType(box: Element): string | undefined {
  const typeAttr = (box.getAttribute('type') || '').trim();
  if (typeAttr) return typeAttr;
  const dbTitle = cleanText(
    box.querySelector('.dbTitle')?.childNodes?.[0]?.textContent ||
      box.querySelector('.dbTitle')?.textContent,
  ).replace(/共\s*\d+\s*条.*/, '').trim();
  return dbTitle || undefined;
}

const QUOTED_REF_SECTION_SELECTOR =
  '[id^="nxgp-kcms-data-ref-references-"], .essayBox, [type$="REF"]';

function getVisibleQuotedRefSections(doc: Document): Element[] {
  const quotedRefs = doc.querySelector('#quoted-references');
  if (!quotedRefs || isBoxHidden(quotedRefs)) return [];
  const raw = Array.from(quotedRefs.querySelectorAll(QUOTED_REF_SECTION_SELECTOR));
  const seen = new Set<Element>();
  const out: Element[] = [];
  for (const box of raw) {
    if (seen.has(box) || isBoxHidden(box)) continue;
    seen.add(box);
    out.push(box);
  }
  return out;
}

function extractRc1DeclaredCount(doc: Document): number | undefined {
  const rc1 = cleanText(doc.querySelector('#quoted-refcountpart #rc1, #rc1')?.textContent);
  const rcMatch = rc1.match(/\d+/);
  if (!rcMatch) return undefined;
  const val = Number(rcMatch[0]);
  return Number.isFinite(val) && val >= 0 ? val : undefined;
}

/**
 * Sum of declared pcount across all currently visible & populated sub-sections in #quoted-references.
 * Comparing this against #rc1 tells us whether additional categories (国际期刊 / 标准 / 博硕士 / 图书 / 外文题录)
 * are still loading asynchronously!
 */
function extractLoadedSectionPcountSum(doc: Document): number {
  const boxes = getVisibleQuotedRefSections(doc);
  let sum = 0;
  for (const box of boxes) {
    const liCount = box.querySelectorAll('ul.ebBd > li, ul > li, ol > li').length;
    if (liCount === 0) continue;
    const pcountText = cleanText(box.querySelector('span[name="pcount"]')?.textContent);
    if (/^\d+$/.test(pcountText)) {
      sum += Math.max(Number(pcountText), liCount);
    } else {
      sum += liCount;
    }
  }
  return sum;
}

/**
 * Extracts total declared reference count from CNKI's #quoted-refcountpart #rc1
 * (e.g. `<span id="rc1">(14)</span>`) or sum of visible pcount badges inside #quoted-references.
 */
export function extractDomReferenceTotalCount(doc: Document): number | undefined {
  const rc1 = extractRc1DeclaredCount(doc);
  if (rc1 !== undefined) return rc1;

  const boxes = getVisibleQuotedRefSections(doc);
  if (boxes.length > 0) {
    let sum = 0;
    let foundAny = false;
    for (const box of boxes) {
      const pcountText = cleanText(box.querySelector('span[name="pcount"]')?.textContent);
      if (/^\d+$/.test(pcountText)) {
        sum += Number(pcountText);
        foundAny = true;
      }
    }
    if (foundAny) return sum;
  }

  return undefined;
}

const NON_REF_CONTAINER_SELECTOR = [
  '#literature-recommend',
  '#book-recommend',
  '[id*="recommend" i]',
  '[id*="similar" i]',
  '[id^="kcms-data-similar"]',
  '[id^="kcms-data-reader"]',
  '[id^="kcms-related-"]',
  '[id^="kcms-associated-"]',
  '[id^="doc-list-"]',
  '[class*="recommend" i]',
  '[class*="similar" i]',
  '.mianbaoxian',
].join(', ');

const NON_REF_ID_OR_CLASS_RE =
  /recommend|similar|book-?list|similar-?book|kcms-data-book|tushu|reader-?rec|related-?fund|associated-?author|video-?list|mianbaoxian/i;

const NON_REF_HEADING_RE =
  /相关文献|相似文献|相似图书|相关图书|图书推荐|读者推荐|相关基金|关联作者|相关视频|相关法规|引证文献|共引文献|同被引|猜你喜欢|相关推荐|延伸阅读/;

const POSITIVE_REF_ANCESTOR_SELECTOR =
  '#quoted-references, #div-literatureRef, #refpartdiv, .references, [data-id="references"]';

function getImmediateSectionHeading(container: Element): string {
  for (const child of Array.from(container.children)) {
    const tag = child.tagName.toLowerCase();
    if (
      tag === 'h2' ||
      tag === 'h3' ||
      tag === 'h4' ||
      tag === 'h5' ||
      child.classList.contains('module-title') ||
      child.classList.contains('ebTit') ||
      child.classList.contains('dbTitle') ||
      child.classList.contains('title')
    ) {
      const text = cleanText(child.textContent);
      if (text) return text;
    }
  }
  return '';
}

function isInsideNonReferenceContainer(el: Element): boolean {
  // Real CNKI references live strictly inside #quoted-references; never flag its own sub-sections
  // (e.g. #nxgp-kcms-data-ref-references-book for 图书参考文献) as non-reference.
  const quotedPanel = el.closest('[id^="quoted-"]');
  if (quotedPanel) {
    return quotedPanel.id !== 'quoted-references';
  }

  if (el.closest(NON_REF_CONTAINER_SELECTOR)) return true;

  // Walk ALL ancestors up to body (no arbitrary depth cap) checking id/class & section headings
  let cur: Element | null = el;
  while (cur && cur.tagName.toLowerCase() !== 'body') {
    const idAndClass = `${cur.id || ''} ${typeof cur.className === 'string' ? cur.className : ''}`;
    if (NON_REF_ID_OR_CLASS_RE.test(idAndClass)) {
      return true;
    }

    const heading = getImmediateSectionHeading(cur);
    if (
      heading &&
      NON_REF_HEADING_RE.test(heading) &&
      !/参考文献|references/i.test(heading)
    ) {
      return true;
    }

    const prevSib = cur.previousElementSibling;
    if (prevSib) {
      const prevTag = prevSib.tagName.toLowerCase();
      if (
        prevTag === 'h2' ||
        prevTag === 'h3' ||
        prevTag === 'h4' ||
        prevTag === 'h5' ||
        prevSib.classList.contains('module-title') ||
        prevSib.classList.contains('ebTit')
      ) {
        const prevHeading = cleanText(prevSib.textContent);
        if (
          prevHeading &&
          NON_REF_HEADING_RE.test(prevHeading) &&
          !/参考文献|references/i.test(prevHeading)
        ) {
          return true;
        }
      }
    }

    cur = cur.parentElement;
  }

  return false;
}

function hasPositiveReferenceAncestor(el: Element): boolean {
  if (el.closest(POSITIVE_REF_ANCESTOR_SELECTOR)) {
    return true;
  }
  let cur: Element | null = el;
  while (cur && cur.tagName.toLowerCase() !== 'body') {
    const heading = getImmediateSectionHeading(cur);
    if (/参考文献|references/i.test(heading)) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

function isPositiveReferenceEssayBox(box: Element): boolean {
  if (isBoxHidden(box)) return false;
  if (isInsideNonReferenceContainer(box)) return false;

  if (box.closest('#quoted-references, #div-literatureRef, #refpartdiv')) {
    return true;
  }

  const heading = cleanText(
    box.querySelector('.ebTit, .title, h3, h4, .dbTitle, p.title')?.textContent,
  );
  return /参考文献|references/i.test(heading);
}

/**
 * Extracts ALL reference sub-sections rendered in CNKI DOM:
 * 1. Primary: `#quoted-references` (iterates every visible `.essayBox` sub-section:
 *    期刊, 国际期刊, 博士, 硕士, 会议, 年鉴, 报纸, 图书, 专利, 标准, 外文题录)
 * 2. Modern list: `div.lists div.list_item` — on full CNKI detail pages (`.wx-tit` / `#refpartdiv` present),
 *    STRICTLY requires a positive reference ancestor so 相似图书推荐 / 相关文献推荐 can NEVER leak in!
 * 3. Legacy standalone `.essayBox` — ONLY when positively identified as 参考文献.
 */
export function parseCitationDomFallback(doc: Document): ReferenceItem[] {
  const results: ReferenceItem[] = [];
  const seenElements = new Set<Element>();

  // 1. Live CNKI multi-section #quoted-references container (ALL visible categories:
  //    期刊 / 国际期刊 / 标准 / 博士 / 硕士 / 会议 / 年鉴 / 报纸 / 图书 / 专利 / 外文题录)
  const quotedRefs = doc.querySelector('#quoted-references');
  const visibleQuotedBoxes = getVisibleQuotedRefSections(doc);
  for (const box of visibleQuotedBoxes) {
    const sectionType = getBoxSectionType(box);
    const listItems = Array.from(box.querySelectorAll('ul.ebBd > li, ul > li, ol > li'));
    for (const li of listItems) {
      if (seenElements.has(li)) continue;
      seenElements.add(li);
      const item = parseSingleDomRefElement(li, sectionType);
      if (item) results.push(item);
    }
  }

  // 2. Modern `div.lists div.list_item`
  //    On any real CNKI detail page (.wx-tit / .main-scholar / #paramfilename / #refpartdiv present),
  //    ONLY accept div.lists that positively belong to a 参考文献 container (blocks 相似图书推荐 widgets!).
  const isFullDetailDoc = Boolean(
    doc.querySelector('.wx-tit, .main-scholar, #paramfilename, #refpartdiv, #literature-recommend'),
  );
  const listItemNodes = Array.from(doc.querySelectorAll('div.lists div.list_item'));
  for (const node of listItemNodes) {
    if (seenElements.has(node)) continue;
    if (isInsideNonReferenceContainer(node)) continue;
    if (isFullDetailDoc && !hasPositiveReferenceAncestor(node)) continue;
    seenElements.add(node);
    const item = parseSingleDomRefElement(node);
    if (item) results.push(item);
  }

  // 3. Standalone legacy `.essayBox` (only when #quoted-references was not present AND positively a reference box)
  if (!quotedRefs && results.length === 0) {
    const essayBoxes = Array.from(doc.querySelectorAll('.essayBox')).filter(
      isPositiveReferenceEssayBox,
    );
    for (const box of essayBoxes) {
      const sectionType = getBoxSectionType(box);
      for (const li of Array.from(box.querySelectorAll('ul.ebBd > li, ul > li'))) {
        if (seenElements.has(li)) continue;
        seenElements.add(li);
        const item = parseSingleDomRefElement(li, sectionType);
        if (item) results.push(item);
      }
    }
  }

  return results;
}

/**
 * Deduplicates references by `normalizeTitle(title) + year`, merging richer optional fields.
 */
export function deduplicateReferences(refs: ReferenceItem[]): ReferenceItem[] {
  const seen = new Map<string, ReferenceItem>();
  const out: ReferenceItem[] = [];

  for (const ref of refs) {
    const norm = normalizeTitle(ref.title);
    if (!norm) continue;
    const key = `${norm}::${(ref.year || '').trim()}`;

    const existing = seen.get(key);
    if (!existing) {
      const copy: ReferenceItem = {
        ...ref,
        authors: [...(ref.authors || [])],
      };
      seen.set(key, copy);
      out.push(copy);
    } else {
      if (existing.authors.length === 0 && ref.authors?.length) {
        existing.authors = [...ref.authors];
      }
      if (!existing.source && ref.source) existing.source = ref.source;
      if (!existing.date && ref.date) existing.date = ref.date;
      if (!existing.type && ref.type) existing.type = ref.type;
      if (!existing.cnkiFilename && ref.cnkiFilename) existing.cnkiFilename = ref.cnkiFilename;
      if (!existing.cnkiProduct && ref.cnkiProduct) existing.cnkiProduct = ref.cnkiProduct;
      if (!existing.url && ref.url) existing.url = ref.url;
      if (!existing.citationCount && ref.citationCount) existing.citationCount = ref.citationCount;
      if (existing.refIndex === undefined && ref.refIndex !== undefined) {
        existing.refIndex = ref.refIndex;
      }
      if (!existing.rawText && ref.rawText) existing.rawText = ref.rawText;
    }
  }

  return out;
}

function isElementVisible(el: HTMLElement, win: Window): boolean {
  let cur: HTMLElement | null = el;
  while (cur) {
    if (cur.hasAttribute('hidden')) return false;
    if (cur.style?.display === 'none' || cur.style?.visibility === 'hidden') return false;
    try {
      const style = win.getComputedStyle(cur);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        return false;
      }
    } catch {
      // Ignore getComputedStyle issues
    }
    cur = cur.parentElement;
  }
  return true;
}

function isButtonDisabled(el: HTMLElement): boolean {
  const cls = (el.className || '').toLowerCase();
  if (
    el.classList.contains('disabled') ||
    el.classList.contains('disable') ||
    cls.includes('disabled') ||
    cls.includes('layui-disabled')
  ) {
    return true;
  }
  if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return true;
  if (el.parentElement?.classList.contains('disabled')) return true;
  return false;
}

function isNonReferenceSection(el: HTMLElement): boolean {
  if (isInsideNonReferenceContainer(el)) return true;
  const heading = cleanText(
    el.querySelector('.ebTit, .title, h3, h4, .dbTitle, p.title, .tab-cur, .active')?.textContent,
  );
  if (!heading) return false;
  if (/参考文献|references/i.test(heading)) return false;
  return NON_REF_HEADING_RE.test(heading);
}

function collectReferenceScopeContainers(doc: Document, win: Window): HTMLElement[] {
  const seen = new Set<HTMLElement>();
  const scopes: HTMLElement[] = [];

  const pushScope = (el: HTMLElement | null): void => {
    if (!el || seen.has(el) || el === doc.body || el === doc.documentElement) return;
    if (!isElementVisible(el, win)) return;
    if (isNonReferenceSection(el)) return;
    seen.add(el);
    scopes.push(el);
  };

  // 1. Explicit reference section containers (skip bare <li> tab headers with no list/pager inside)
  const explicit = Array.from(
    doc.querySelectorAll<HTMLElement>(
      `${REF_CONTAINER_SELECTOR}, .quote-r, .refer-box, .citation-list, .reference-list, .essayBox`,
    ),
  );
  for (const el of explicit) {
    if (el.tagName.toLowerCase() === 'li' && !el.querySelector('div.lists, ul, a, button')) {
      continue;
    }
    pushScope(el);
  }

  // 2. Dynamically anchor from actual rendered citation list nodes (div.lists / div.list_item)
  //    and walk up 1-3 ancestors to include sibling pagination bars (.pageBar / .pages / .pagination)
  const listNodes = Array.from(doc.querySelectorAll<HTMLElement>('div.lists'));
  for (const listNode of listNodes) {
    if (!isElementVisible(listNode, win)) continue;
    pushScope(listNode);
    let anc: HTMLElement | null = listNode.parentElement;
    for (let depth = 0; depth < 3 && anc && anc !== doc.body; depth += 1) {
      pushScope(anc);
      if (anc.querySelector('[class*="page"], .pages, .pageBar, .pagination, .layui-laypage')) {
        break;
      }
      anc = anc.parentElement;
    }
  }

  return scopes;
}

function findPagerButtonInContainer(
  container: HTMLElement,
  win: Window,
  nextPageNum?: number,
): HTMLElement | null {
  // Priority 1: Explicit next-page selectors (prefer a.next before numeric data-page buttons)
  const explicitCandidates = Array.from(
    container.querySelectorAll<HTMLElement>(
      [
        'a.next:not(.disabled)',
        'button.next:not(:disabled)',
        'a.page-next:not(.disabled)',
        'a.layui-laypage-next:not(.layui-disabled)',
        'li.next:not(.disabled) > a',
        'li.next:not(.disabled) > button',
        'a[title*="下一页"]',
        'a[title*="下页"]',
        'button[title*="下一页"]',
        'span.next:not(.disabled)',
        '[class*="page"][class*="next"]:not([class*="disabled"])',
        '[class*="next-page"]:not([class*="disabled"])',
      ].join(', '),
    ),
  );
  for (const btn of explicitCandidates) {
    if (!isButtonDisabled(btn) && isElementVisible(btn, win)) {
      return btn;
    }
  }

  // Priority 1B: Explicit data-page target (CNKI pageBar numeric page link)
  if (nextPageNum !== undefined && nextPageNum >= 2) {
    const dataPageBtn = container.querySelector<HTMLElement>(
      `a[data-page="${nextPageNum}"]:not(.disabled), button[data-page="${nextPageNum}"]:not(:disabled)`,
    );
    if (dataPageBtn && !isButtonDisabled(dataPageBtn) && isElementVisible(dataPageBtn, win)) {
      return dataPageBtn;
    }
  }

  // Priority 2: Text-based "下一页" / "下页" / ">" / "›" / "»" / "展开更多" / "加载更多"
  const clickables = Array.from(
    container.querySelectorAll<HTMLElement>('a, button, span, li'),
  );
  for (const btn of clickables) {
    if (btn.children.length > 1) continue;
    const txt = cleanText(btn.textContent);
    if (
      /^(?:下一页|下页|>|›|»|展开更多|加载更多|查看更多|更多参考文献)$/.test(txt) &&
      !isButtonDisabled(btn) &&
      isElementVisible(btn, win)
    ) {
      return btn;
    }
  }

  // Priority 3: Numbered page button matching `String(nextPageNum)` inside a pager bar
  if (typeof nextPageNum === 'number' && nextPageNum >= 2) {
    const pagerBars = Array.from(
      container.querySelectorAll<HTMLElement>(
        '[class*="page"], .pages, .pageBar, .pagination, .layui-laypage',
      ),
    );
    const searchRoots = pagerBars.length > 0 ? pagerBars : [container];
    const targetLabel = String(nextPageNum);
    for (const bar of searchRoots) {
      const nums = Array.from(bar.querySelectorAll<HTMLElement>('a, button, li'));
      for (const btn of nums) {
        if (btn.children.length > 0) continue;
        const txt = cleanText(btn.textContent);
        if (
          txt === targetLabel &&
          !isButtonDisabled(btn) &&
          !btn.classList.contains('active') &&
          !btn.classList.contains('cur') &&
          !btn.classList.contains('current') &&
          isElementVisible(btn, win)
        ) {
          return btn;
        }
      }
    }
  }

  return null;
}

export function findVisibleNextPageButton(
  doc: Document = document,
  win: Window = window,
  nextPageNum?: number,
): HTMLElement | null {
  const scopes = collectReferenceScopeContainers(doc, win);
  for (const scope of scopes) {
    const found = findPagerButtonInContainer(scope, win, nextPageNum);
    if (found) return found;
  }

  // Broad fallback: visible pagination container anywhere in document (outside non-ref panels)
  const fallbackPagers = Array.from(
    doc.querySelectorAll<HTMLElement>(
      '.pageBar, .pages, .pagination, .layui-laypage, [class*="page-box"], [class*="pagebox"]',
    ),
  );
  for (const pager of fallbackPagers) {
    if (!isElementVisible(pager, win)) continue;
    const parentBox = pager.closest<HTMLElement>('.essayBox, section, [class*="box"]');
    if (parentBox && isNonReferenceSection(parentBox)) continue;
    const found = findPagerButtonInContainer(pager, win, nextPageNum);
    if (found) return found;
  }

  return null;
}

function getDomRefListSignature(doc: Document): string {
  const quotedRefs = doc.querySelector('#quoted-references');
  let items: Element[] = [];
  let sectionSig = '';
  if (quotedRefs && !isBoxHidden(quotedRefs)) {
    const boxes = getVisibleQuotedRefSections(doc);
    const boxTags: string[] = [];
    for (const box of boxes) {
      const lis = Array.from(box.querySelectorAll('ul.ebBd > li, ul > li, ol > li'));
      if (lis.length > 0) {
        boxTags.push(`${box.id || box.getAttribute('type') || 'sec'}:${lis.length}`);
        items.push(...lis);
      }
    }
    sectionSig = boxTags.join(',');
  } else {
    const isFullDetailDoc = Boolean(
      doc.querySelector('.wx-tit, .main-scholar, #paramfilename, #refpartdiv, #literature-recommend'),
    );
    const listItems = Array.from(
      doc.querySelectorAll('div.lists div.list_item'),
    ).filter(
      (el) =>
        !isInsideNonReferenceContainer(el) &&
        (!isFullDetailDoc || hasPositiveReferenceAncestor(el)),
    );
    if (listItems.length > 0) {
      items = listItems;
    } else {
      const refBoxes = Array.from(doc.querySelectorAll('.essayBox')).filter(
        isPositiveReferenceEssayBox,
      );
      items = refBoxes.flatMap((box) =>
        Array.from(box.querySelectorAll('ul.ebBd > li, ul > li, ol > li')),
      );
    }
  }
  if (items.length === 0) return '';
  const first = cleanText(items[0].textContent).slice(0, 60);
  const last = cleanText(items[items.length - 1].textContent).slice(0, 60);
  return `${sectionSig}|${items.length}|${first}|${last}`;
}

function requestPageFromMainWorld(
  win: Window,
  baseRequest: TapRequestMeta,
  pageNum: number,
  pageSize: number,
  timeoutMs = 4500,
): Promise<{ ok: boolean; payload?: unknown; error?: string }> {
  return new Promise((resolve) => {
    const requestId = `cnki_hv_pg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    let settled = false;

    const cleanup = (): void => {
      win.removeEventListener('message', onReply);
      clearTimeout(timer);
    };

    const onReply = (event: MessageEvent): void => {
      if (event.source !== win && event.source !== null) return;
      const data = event.data as {
        source?: unknown;
        requestId?: unknown;
        ok?: unknown;
        payload?: unknown;
        error?: unknown;
      } | null;
      if (!data || data.source !== TAP_REPLY_SOURCE || data.requestId !== requestId) {
        return;
      }
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        ok: Boolean(data.ok),
        payload: data.payload,
        error: typeof data.error === 'string' ? data.error : undefined,
      });
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ok: false, error: 'MAIN world page replay timeout' });
    }, timeoutMs);

    win.addEventListener('message', onReply);

    try {
      win.postMessage(
        {
          source: TAP_CMD_SOURCE,
          action: 'FETCH_REF_PAGE',
          requestId,
          baseRequest,
          pageNum,
          pageSize,
        },
        '*',
      );
    } catch (err) {
      if (!settled) {
        settled = true;
        cleanup();
        resolve({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  });
}

export interface HarvestOptions {
  doc?: Document;
  win?: Window;
  buffer?: DetailNetBuffer;
  /** When false (e.g. CSSCI partial paper already has references), skip waiting/paginating references */
  needReferences?: boolean;
  /**
   * When false (default in real Chrome), harvest Page 1 across ALL visible reference sub-sections
   * (期刊 / 国际期刊 / 标准 / 博硕士 / 会议 / 图书 / 专利 etc.) without clicking Page 2,
   * avoiding CNKI's Page-2 reference CAPTCHA wall.
   */
  paginateReferences?: boolean;
  autoLoginTimeoutMs?: number;
  pollIntervalMs?: number;
  apiQuietMs?: number;
  apiMaxWaitMs?: number;
  pageIntervalMs?: number;
  maxPages?: number;
}

async function waitForApiQuiet(
  buffer: DetailNetBuffer,
  doc: Document,
  win: Window,
  quietMs: number,
  maxWaitMs: number,
  minPackets = 1,
  initialDomSig?: string,
): Promise<void> {
  const start = Date.now();
  const poll = Math.min(100, Math.max(20, Math.floor(quietMs / 4)));
  let lastDomSig = getDomRefListSignature(doc);
  let lastDomChangeAt = lastDomSig ? start : 0;
  let lastQuotedHeight = doc.querySelector<HTMLElement>('#quoted-references')?.scrollHeight ?? 0;
  let postContentSweepDone = false;
  let lastSweepAt = 0;

  const sweepQuotedBottom = (quotedRefs: HTMLElement | null): void => {
    if (!quotedRefs) return;
    try {
      if (typeof quotedRefs.scrollIntoView === 'function') {
        quotedRefs.scrollIntoView({ behavior: 'instant' as ScrollBehavior, block: 'end' });
      }
      if (typeof quotedRefs.getBoundingClientRect === 'function') {
        const rect = quotedRefs.getBoundingClientRect();
        const bottomY = Math.max(0, Math.round(rect.bottom + (win.scrollY || 0) - 320));
        if (bottomY > 0) {
          win.scrollTo(0, bottomY);
        }
      }
      if (typeof Event === 'function' && typeof win.dispatchEvent === 'function') {
        win.dispatchEvent(new Event('scroll'));
      }
    } catch {
      // Ignore scroll errors in restricted contexts
    }
  };

  while (Date.now() - start < maxWaitMs) {
    if (detectPageAnomaly(doc, win.location?.href || '', win) === 'CAPTCHA') {
      return;
    }
    const now = Date.now();
    const elapsed = now - start;
    const curSig = getDomRefListSignature(doc);
    if (curSig !== lastDomSig) {
      lastDomSig = curSig;
      lastDomChangeAt = now;
    }

    const quotedRefs = doc.querySelector<HTMLElement>('#quoted-references');
    const hasRefCountPart = Boolean(doc.querySelector('#quoted-refcountpart'));
    const rc1 = extractRc1DeclaredCount(doc);
    const loadedPcountSum = quotedRefs ? extractLoadedSectionPcountSum(doc) : 0;

    // Progressive scroll sweep: whenever #quoted-references expands in height (e.g. 10 tall 期刊 rows
    // push 国际期刊 WWJDREF below the 780px viewport fold!), scroll down to reveal remaining categories!
    if (quotedRefs && rc1 !== 0) {
      const curHeight = quotedRefs.scrollHeight || 0;
      const heightGrew = curHeight > lastQuotedHeight + 40;
      if (heightGrew) {
        lastQuotedHeight = curHeight;
      }
      const needInitialSweep =
        !postContentSweepDone &&
        Boolean(curSig) &&
        elapsed >= Math.min(250, Math.floor(quietMs / 2));
      const needFollowUpSweep =
        (heightGrew || (rc1 !== undefined && rc1 > 0 && loadedPcountSum < rc1)) &&
        now - lastSweepAt >= Math.min(700, Math.max(250, Math.floor(quietMs / 2)));

      if (needInitialSweep || needFollowUpSweep) {
        postContentSweepDone = true;
        lastSweepAt = now;
        sweepQuotedBottom(quotedRefs);
        // Give newly triggered AJAX / IntersectionObserver a tick before considering DOM quiet
        lastDomChangeAt = Math.max(lastDomChangeAt, now - Math.floor(quietMs / 2));
      }
    }

    const sinceLastApi = buffer.lastEventAt > 0 ? now - buffer.lastEventAt : Infinity;
    const sinceLastDom = lastDomChangeAt > 0 ? now - lastDomChangeAt : Infinity;

    // Guarantee 1: Never exit while CNKI has active HTML reference XHR/fetch calls in flight!
    if (buffer.inFlightRefCount > 0) {
      await sleep(poll);
      continue;
    }

    // Wait briefly if #quoted-refcountpart exists but #rc1 counter hasn't populated yet
    if (
      quotedRefs &&
      hasRefCountPart &&
      rc1 === undefined &&
      elapsed < Math.min(1800, Math.floor(maxWaitMs / 2))
    ) {
      await sleep(poll);
      continue;
    }

    // Fast exit when CNKI explicitly declares 0 references in #rc1
    if (
      quotedRefs &&
      rc1 === 0 &&
      sinceLastApi >= Math.min(quietMs, 400) &&
      elapsed >= Math.min(quietMs, 350)
    ) {
      return;
    }

    // Guarantee 2: When #rc1 declares more references than currently loaded sub-sections account for
    // (e.g. 期刊 pcount=19 arrived first while 国际期刊 pcount=17 / 标准 / 外文题录 are still loading),
    // keep waiting until ALL declared categories render or maxWaitMs expires!
    const awaitingMoreSubSections =
      Boolean(quotedRefs) &&
      rc1 !== undefined &&
      rc1 > 0 &&
      loadedPcountSum < rc1;

    if (awaitingMoreSubSections) {
      await sleep(poll);
      continue;
    }

    if (
      buffer.references.length >= minPackets &&
      sinceLastApi >= quietMs &&
      sinceLastDom >= Math.min(quietMs, 400) &&
      elapsed >= Math.min(quietMs, 300)
    ) {
      return;
    }

    const domReady =
      Boolean(curSig) &&
      (initialDomSig === undefined || curSig !== initialDomSig) &&
      sinceLastDom >= quietMs &&
      sinceLastApi >= quietMs &&
      elapsed >= Math.min(quietMs, 350);

    if (domReady) {
      return;
    }

    await sleep(poll);
  }
}

/**
 * Full detail page harvest workflow triggered strictly on HARVEST_DETAIL command.
 */
export async function harvestDetailPage(options?: HarvestOptions): Promise<HarvestOutcome> {
  const doc = options?.doc ?? document;
  const win = options?.win ?? window;
  const buffer = options?.buffer ?? globalNetBuffer;
  const needReferences = options?.needReferences ?? true;
  const paginateReferences = options?.paginateReferences ?? false;
  const autoLoginTimeoutMs = options?.autoLoginTimeoutMs ?? 6000;
  const pollIntervalMs = options?.pollIntervalMs ?? 200;
  const apiQuietMs = options?.apiQuietMs ?? 1200;
  const apiMaxWaitMs = options?.apiMaxWaitMs ?? 12000;
  const pageIntervalMs = options?.pageIntervalMs ?? 500;
  const maxPages = options?.maxPages ?? 25;

  const getUrl = (): string => win.location?.href || '';

  // Step 1: Immediate anomaly check + up to 6s wait for auto-login / main DOM
  let anomaly = detectPageAnomaly(doc, getUrl());
  if (anomaly === 'CAPTCHA') {
    return { outcome: 'CAPTCHA_REQUIRED', currentUrl: getUrl() };
  }

  const deadline = Date.now() + autoLoginTimeoutMs;
  while (
    (anomaly === 'AUTO_LOGIN' || !doc.querySelector('.wx-tit, .main-scholar')) &&
    Date.now() < deadline
  ) {
    if (anomaly === 'EXPIRED') {
      return { outcome: 'EXPIRED_OR_INVALID_URL', reason: '页面提示暂无数据或链接已失效' };
    }
    await sleep(pollIntervalMs);
    anomaly = detectPageAnomaly(doc, getUrl());
    if (anomaly === 'CAPTCHA') {
      return { outcome: 'CAPTCHA_REQUIRED', currentUrl: getUrl() };
    }
    if (anomaly === 'OK' && doc.querySelector('.wx-tit, .main-scholar')) {
      break;
    }
  }

  anomaly = detectPageAnomaly(doc, getUrl());
  if (anomaly === 'CAPTCHA') {
    return { outcome: 'CAPTCHA_REQUIRED', currentUrl: getUrl() };
  }
  if (anomaly === 'EXPIRED') {
    return { outcome: 'EXPIRED_OR_INVALID_URL', reason: '页面提示暂无数据或链接已失效' };
  }
  if (!doc.querySelector('.wx-tit, .main-scholar')) {
    return { outcome: 'PARSE_ERROR', reason: '未检测到正文标题节点(.wx-tit/.main-scholar)' };
  }

  // Step 2: Parse TKA metadata from DOM
  const meta = parseDetailDom(doc, getUrl());
  if (!meta.title) {
    return { outcome: 'PARSE_ERROR', reason: '未能解析文献标题' };
  }

  const confirmedEmptyFields: ConfirmableSlot[] = [];
  if (!meta.abstract.trim()) {
    confirmedEmptyFields.push('abstract');
  }
  if (meta.keywords.length === 0) {
    confirmedEmptyFields.push('keywords');
  }

  // Fast-path for partial papers that ALREADY have references populated (e.g. from CSSCI import):
  // Skip scrolling, citation-api waiting, and multi-page clicking completely!
  if (!needReferences) {
    const detail: HarvestedDetailPayload = {
      ...meta,
      references: null,
      ...(confirmedEmptyFields.length > 0 ? { confirmedEmptyFields } : {}),
    };
    return { outcome: 'SUCCESS', detail };
  }

  // Step 3: Bring reference section squarely into the viewport so ALL lazy-loaded
  //         sub-sections (期刊 / 国际期刊 / 标准 / 博硕士 / 图书 / 外文题录) trigger!
  try {
    const refAnchor = doc.querySelector<HTMLElement>(
      `#refpartdiv, #quoted-references, ${REF_CONTAINER_SELECTOR}, div.lists`,
    );
    if (refAnchor && typeof refAnchor.scrollIntoView === 'function') {
      refAnchor.scrollIntoView({ behavior: 'instant' as ScrollBehavior, block: 'start' });
    }
    const targetY =
      refAnchor && typeof refAnchor.getBoundingClientRect === 'function'
        ? Math.max(0, Math.round(refAnchor.getBoundingClientRect().top + (win.scrollY || 0) - 80))
        : doc.body?.scrollHeight || 0;
    win.scrollTo(0, targetY);
    if (typeof Event === 'function' && typeof win.dispatchEvent === 'function') {
      win.dispatchEvent(new Event('scroll'));
    }
  } catch {
    // JSDOM or restricted viewports may throw on scrollTo/scrollIntoView
  }

  await waitForApiQuiet(buffer, doc, win, apiQuietMs, apiMaxWaitMs, 1);

  if (detectPageAnomaly(doc, getUrl(), win) === 'CAPTCHA') {
    return { outcome: 'CAPTCHA_REQUIRED', currentUrl: getUrl() };
  }

  // Collect Page-1 DOM snapshot across ALL visible sub-sections (期刊 / 国际期刊 / 标准 / 博硕士 / 会议 etc.)
  const domCollectedRefs: ReferenceItem[] = parseCitationDomFallback(doc);

  // Step 4A (Engine A): Enhanced Multi-Page Reference Pagination (enabled when user toggles 增强模式 ON)
  let domPagesClicked = 0;
  let currentPageNum = 1;
  if (paginateReferences) {
    const quotedSectionBoxes = getVisibleQuotedRefSections(doc);

    if (quotedSectionBoxes.length > 0) {
      // Multi-section per-category pagination (期刊 p2..N -> 国际期刊 p2..N -> 博硕士/标准/图书 p2..N)
      const getBoxSignature = (box: Element): string => {
        const lis = Array.from(box.querySelectorAll('ul.ebBd > li, ul > li, ol > li'));
        if (lis.length === 0) return '';
        const first = cleanText(lis[0].textContent).slice(0, 60);
        const last = cleanText(lis[lis.length - 1].textContent).slice(0, 60);
        return `${lis.length}|${first}|${last}`;
      };

      for (const sectionBox of quotedSectionBoxes) {
        const boxId = sectionBox.id;
        for (let nextPage = 2; nextPage <= maxPages; nextPage += 1) {
          // Re-query box by id in case CNKI replaces inner DOM on page flip
          const activeBox = (boxId ? doc.getElementById(boxId) : sectionBox) ?? sectionBox;
          if (!activeBox || isBoxHidden(activeBox)) break;

          const nextBtn = findPagerButtonInContainer(activeBox as HTMLElement, win, nextPage);
          if (!nextBtn) break;

          const prevBoxSig = getBoxSignature(activeBox);
          const prevPackets = buffer.references.length;

          try {
            if (typeof nextBtn.scrollIntoView === 'function') {
              nextBtn.scrollIntoView({ behavior: 'instant' as ScrollBehavior, block: 'center' });
            }
          } catch {
            // Ignore scroll errors
          }

          nextBtn.click();
          await sleep(pageIntervalMs);

          if (detectPageAnomaly(doc, getUrl(), win) === 'CAPTCHA') {
            return { outcome: 'CAPTCHA_REQUIRED', currentUrl: getUrl() };
          }

          // Wait for this specific section's list DOM to update and any in-flight ref XHR to finish
          const pageWaitDeadline = Date.now() + Math.min(apiMaxWaitMs, 4000);
          const pollStep = Math.min(100, Math.max(20, Math.floor(apiQuietMs / 4)));
          let updatedBoxSig = getBoxSignature((boxId ? doc.getElementById(boxId) : activeBox) ?? activeBox);
          while (Date.now() < pageWaitDeadline) {
            if (detectPageAnomaly(doc, getUrl(), win) === 'CAPTCHA') {
              return { outcome: 'CAPTCHA_REQUIRED', currentUrl: getUrl() };
            }
            const refreshed = (boxId ? doc.getElementById(boxId) : activeBox) ?? activeBox;
            updatedBoxSig = getBoxSignature(refreshed);
            const domFlipped = Boolean(updatedBoxSig && updatedBoxSig !== prevBoxSig);
            const apiFlipped = buffer.references.length > prevPackets;
            if ((domFlipped || apiFlipped) && buffer.inFlightRefCount === 0) {
              break;
            }
            await sleep(pollStep);
          }

          if (detectPageAnomaly(doc, getUrl(), win) === 'CAPTCHA') {
            return { outcome: 'CAPTCHA_REQUIRED', currentUrl: getUrl() };
          }

          const refreshedBox = (boxId ? doc.getElementById(boxId) : activeBox) ?? activeBox;
          const gotNewApi = buffer.references.length > prevPackets;
          const gotNewBoxDom = Boolean(updatedBoxSig && updatedBoxSig !== prevBoxSig);

          if (gotNewBoxDom && refreshedBox) {
            const sectionType = getBoxSectionType(refreshedBox);
            for (const li of Array.from(refreshedBox.querySelectorAll('ul.ebBd > li, ul > li, ol > li'))) {
              const item = parseSingleDomRefElement(li, sectionType);
              if (item) domCollectedRefs.push(item);
            }
          }

          if (!gotNewApi && !gotNewBoxDom) {
            break;
          }

          domPagesClicked += 1;
          currentPageNum = Math.max(currentPageNum, nextPage);
        }
      }
    } else {
      // Legacy single-container pagination fallback
      for (let page = 1; page < maxPages; page++) {
        const nextBtn = findVisibleNextPageButton(doc, win, page + 1);
        if (!nextBtn) break;

        const prevPackets = buffer.references.length;
        const prevDomSig = getDomRefListSignature(doc);
        nextBtn.click();
        await sleep(pageIntervalMs);

        if (detectPageAnomaly(doc, getUrl(), win) === 'CAPTCHA') {
          return { outcome: 'CAPTCHA_REQUIRED', currentUrl: getUrl() };
        }

        await waitForApiQuiet(
          buffer,
          doc,
          win,
          apiQuietMs,
          Math.min(apiMaxWaitMs, 3500),
          prevPackets + 1,
          prevDomSig,
        );

        if (detectPageAnomaly(doc, getUrl(), win) === 'CAPTCHA') {
          return { outcome: 'CAPTCHA_REQUIRED', currentUrl: getUrl() };
        }

        const nextDomSig = getDomRefListSignature(doc);
        const gotNewApi = buffer.references.length > prevPackets;
        const gotNewDom = Boolean(nextDomSig && nextDomSig !== prevDomSig);

        if (gotNewDom) {
          domCollectedRefs.push(...parseCitationDomFallback(doc));
        }

        if (!gotNewApi && !gotNewDom) {
          break;
        }

        domPagesClicked += 1;
        currentPageNum = page + 1;
      }
    }
  }

  // Compute current totals + unique count from metrics & buffered API packets
  const extractCurrentApiSummary = () => {
    const metricsMap: Record<string, string> = {};
    let selfCite: string | undefined;
    let totalCount: number | undefined;

    for (const mEntry of buffer.metrics) {
      const parsed = parseQuotationMetrics(mEntry.payload);
      Object.assign(metricsMap, parsed.byKey);
      if (!selfCite && parsed.selfCitationCount) {
        selfCite = parsed.selfCitationCount;
      }
      if (
        parsed.referenceTotalCount !== undefined &&
        (totalCount === undefined || parsed.referenceTotalCount > totalCount)
      ) {
        totalCount = parsed.referenceTotalCount;
      }
    }

    const items: ReferenceItem[] = [];
    for (const rEntry of buffer.references) {
      const total = extractCitationApiTotal(rEntry.payload);
      if (total !== undefined && (totalCount === undefined || total > totalCount)) {
        totalCount = total;
      }
      items.push(...parseCitationApiResponse(rEntry.payload, metricsMap));
    }

    return {
      metricsMap,
      selfCite,
      totalCount,
      items,
      unique: deduplicateReferences(items),
    };
  };

  let summary = extractCurrentApiSummary();

  // Step 4B (Engine B): Optional MAIN-World Signed Request Replay (disabled by default to avoid CNKI Page-2 CAPTCHA)
  if (paginateReferences) {
    const baseRequest = buffer.references.find((e) => Boolean(e.request))?.request;
    const firstPacketCount =
      buffer.references.length > 0
        ? parseCitationApiResponse(buffer.references[0].payload).length
        : 0;

    const shouldReplayRemainingPages =
      Boolean(baseRequest) &&
      ((summary.totalCount !== undefined && summary.unique.length < summary.totalCount) ||
        (domPagesClicked === 0 && firstPacketCount >= 10));

    if (shouldReplayRemainingPages && baseRequest) {
      const inferredPageSize = Math.max(firstPacketCount, 10);
      let pageToFetch = currentPageNum + 1;

      while (pageToFetch <= maxPages) {
        if (detectPageAnomaly(doc, getUrl()) === 'CAPTCHA') {
          return { outcome: 'CAPTCHA_REQUIRED', currentUrl: getUrl() };
        }
        if (summary.totalCount !== undefined && summary.unique.length >= summary.totalCount) {
          break;
        }

        const beforeUniqueCount = summary.unique.length;
        const replayRes = await requestPageFromMainWorld(
          win,
          baseRequest,
          pageToFetch,
          inferredPageSize,
        );

        if (!replayRes.ok || !replayRes.payload) {
          break;
        }

        // Allow the message listener a tick to ingest emitTap (or push directly if not yet buffered)
        await sleep(Math.min(pageIntervalMs, 450));
        const alreadyBuffered = buffer.references.some(
          (entry) => entry.payload === replayRes.payload,
        );
        if (!alreadyBuffered) {
          buffer.references.push({
            url: baseRequest.url,
            payload: replayRes.payload,
            receivedAt: Date.now(),
          });
        }

        summary = extractCurrentApiSummary();
        if (summary.unique.length <= beforeUniqueCount) {
          // Reached the real end (or API returned duplicate page) -> stop cleanly
          break;
        }

        pageToFetch += 1;
      }
    }
  }

  // Step 5: ALWAYS union API items + ALL visible DOM reference sub-sections (期刊 + 国际期刊 + 标准 + ...)
  // Never discard DOM sub-sections when citation-api returns only one category!
  const latestDomRefs = parseCitationDomFallback(doc);
  const rawRefs = [...summary.items, ...domCollectedRefs, ...latestDomRefs];
  const references = deduplicateReferences(rawRefs).map((ref, idx) => ({
    ...ref,
    refIndex: idx + 1,
  }));
  if (references.length === 0) {
    confirmedEmptyFields.push('references');
  }

  const citationCount = meta.citationCount || summary.selfCite || '';
  const domTotalCount = extractDomReferenceTotalCount(doc);
  const mergedTotalCount =
    summary.totalCount !== undefined && domTotalCount !== undefined
      ? Math.max(summary.totalCount, domTotalCount)
      : (summary.totalCount ?? domTotalCount);

  const detail: HarvestedDetailPayload = {
    ...meta,
    citationCount,
    references,
    ...(confirmedEmptyFields.length > 0 ? { confirmedEmptyFields } : {}),
  };
  if (mergedTotalCount !== undefined) {
    detail.referenceTotalCount = mergedTotalCount;
  }

  return { outcome: 'SUCCESS', detail };
}

const PDF_BTN_EXPLICIT_SELECTOR = [
  'a#pdfDown',
  '#pdfDown',
  'a.btn-dlpdf',
  'li.btn-dlpdf > a',
  'a[name="pdfDown"]',
  '.operate-btn a[id*="pdf" i]',
  '.operate-left a[id*="pdf" i]',
  '#DownLoadParts a[id*="pdf" i]',
].join(', ');

const PDF_BTN_TEXT_RE = /^(?:整本\s*)?pdf\s*下载$|^下载\s*pdf$/i;
const NON_PDF_BTN_RE = /caj|分章|试读|在线阅读|html|epub|手机阅读/i;

/**
 * Locate the CNKI PDF download button strictly (never matches CAJ / HTML / online-read buttons).
 */
export function findPdfDownloadButton(
  doc: Document = document,
  win: Window = window,
): HTMLElement | null {
  const explicit = Array.from(
    doc.querySelectorAll<HTMLElement>(PDF_BTN_EXPLICIT_SELECTOR),
  );
  for (const el of explicit) {
    if (!isElementVisible(el, win) || isButtonDisabled(el)) continue;
    const txt = cleanText(el.textContent);
    if (txt && NON_PDF_BTN_RE.test(txt)) continue;
    return el;
  }

  const scopes = Array.from(
    doc.querySelectorAll<HTMLElement>(
      '.operate-btn, .operate-left, #DownLoadParts, .download-btns, .btn-dl, .brief, .doc-top',
    ),
  );
  const candidates =
    scopes.length > 0
      ? scopes.flatMap((s) => Array.from(s.querySelectorAll<HTMLElement>('a, button')))
      : Array.from(doc.querySelectorAll<HTMLElement>('a, button'));

  for (const el of candidates) {
    if (!isElementVisible(el, win) || isButtonDisabled(el)) continue;
    const txt = cleanText(el.textContent);
    if (!txt || NON_PDF_BTN_RE.test(txt)) continue;
    if (PDF_BTN_TEXT_RE.test(txt)) {
      return el;
    }
  }

  return null;
}

export interface PdfDownloadTriggerOptions {
  doc?: Document;
  win?: Window;
  autoLoginTimeoutMs?: number;
  pollIntervalMs?: number;
  postClickCheckMs?: number;
}

/**
 * Wait for detail DOM readiness, extract permanent CNKI locator triple, and click the PDF button.
 * Returns NO_PDF when only CAJ / online reading is available.
 */
export async function triggerPdfDownloadOnPage(
  options?: PdfDownloadTriggerOptions,
): Promise<PdfDownloadTriggerOutcome> {
  const doc = options?.doc ?? document;
  const win = options?.win ?? window;
  const autoLoginTimeoutMs = options?.autoLoginTimeoutMs ?? 6000;
  const pollIntervalMs = options?.pollIntervalMs ?? 200;
  const postClickCheckMs = options?.postClickCheckMs ?? 450;

  const getUrl = (): string => win.location?.href || '';

  let anomaly = detectPageAnomaly(doc, getUrl(), win);
  if (anomaly === 'CAPTCHA') {
    return { outcome: 'CAPTCHA_REQUIRED', currentUrl: getUrl() };
  }

  const deadline = Date.now() + autoLoginTimeoutMs;
  while (
    (anomaly === 'AUTO_LOGIN' || !doc.querySelector('.wx-tit, .main-scholar')) &&
    Date.now() < deadline
  ) {
    if (anomaly === 'EXPIRED') {
      return { outcome: 'EXPIRED_OR_INVALID_URL', reason: '页面提示暂无数据或链接已失效' };
    }
    await sleep(pollIntervalMs);
    anomaly = detectPageAnomaly(doc, getUrl(), win);
    if (anomaly === 'CAPTCHA') {
      return { outcome: 'CAPTCHA_REQUIRED', currentUrl: getUrl() };
    }
    if (anomaly === 'OK' && doc.querySelector('.wx-tit, .main-scholar')) {
      break;
    }
  }

  anomaly = detectPageAnomaly(doc, getUrl(), win);
  if (anomaly === 'CAPTCHA') {
    return { outcome: 'CAPTCHA_REQUIRED', currentUrl: getUrl() };
  }
  if (anomaly === 'EXPIRED') {
    return { outcome: 'EXPIRED_OR_INVALID_URL', reason: '页面提示暂无数据或链接已失效' };
  }
  if (!doc.querySelector('.wx-tit, .main-scholar')) {
    return { outcome: 'PARSE_ERROR', reason: '未检测到正文标题节点(.wx-tit/.main-scholar)' };
  }

  const parsed = parseDetailDom(doc, getUrl());
  const meta = {
    title: parsed.title,
    cnkiFilename: parsed.cnkiFilename,
    cnkiDbcode: parsed.cnkiDbcode,
    cnkiDbname: parsed.cnkiDbname,
    detailUrl: getUrl(),
  };

  // Allow up to 1.5s for CNKI download action bar to finish rendering if needed
  let pdfBtn = findPdfDownloadButton(doc, win);
  if (!pdfBtn) {
    const btnDeadline = Date.now() + Math.min(1500, autoLoginTimeoutMs);
    while (!pdfBtn && Date.now() < btnDeadline) {
      await sleep(pollIntervalMs);
      if (detectPageAnomaly(doc, getUrl(), win) === 'CAPTCHA') {
        return { outcome: 'CAPTCHA_REQUIRED', currentUrl: getUrl() };
      }
      pdfBtn = findPdfDownloadButton(doc, win);
    }
  }

  if (!pdfBtn) {
    return {
      outcome: 'NO_PDF',
      reason: '该文献无 PDF 下载入口（可能仅支持 CAJ 或无全文）',
      meta,
    };
  }

  const rawHref = (pdfBtn.getAttribute('href') || '').trim();
  const pdfUrl =
    rawHref && !/^javascript:/i.test(rawHref) && rawHref !== '#'
      ? rawHref.startsWith('//')
        ? `https:${rawHref}`
        : rawHref
      : undefined;

  pdfBtn.click();
  await sleep(postClickCheckMs);

  if (detectPageAnomaly(doc, getUrl(), win) === 'CAPTCHA') {
    return { outcome: 'CAPTCHA_REQUIRED', currentUrl: getUrl() };
  }

  return { outcome: 'CLICKED', pdfUrl, meta };
}

export interface DetailExtractorInitOptions {
  doc?: Document;
  win?: Window;
  buffer?: DetailNetBuffer;
  registerChromeListener?: boolean;
}

export function initDetailExtractor(options?: DetailExtractorInitOptions): () => void {
  const doc = options?.doc ?? document;
  const win = options?.win ?? window;
  const buffer = options?.buffer ?? globalNetBuffer;

  const onMessage = (event: MessageEvent): void => {
    if (event.source !== win && event.source !== null) return;
    buffer.pushMessage(event.data);
  };

  win.addEventListener('message', onMessage);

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
      if (message && message.type === 'HARVEST_DETAIL') {
        void harvestDetailPage({
          doc,
          win,
          buffer,
          needReferences: message.needReferences ?? true,
        }).then(
          (outcome) => sendResponse(outcome),
          (err) =>
            sendResponse({
              outcome: 'PARSE_ERROR',
              reason: err instanceof Error ? err.message : String(err),
            } satisfies HarvestOutcome),
        );
        return true;
      }
      if (message && message.type === 'TRIGGER_PDF_DOWNLOAD') {
        void triggerPdfDownloadOnPage({ doc, win }).then(
          (outcome) => sendResponse(outcome),
          (err) =>
            sendResponse({
              outcome: 'PARSE_ERROR',
              reason: err instanceof Error ? err.message : String(err),
            } satisfies PdfDownloadTriggerOutcome),
        );
        return true;
      }
      return undefined;
    };
    chrome.runtime.onMessage.addListener(chromeListener);
  }

  return () => {
    win.removeEventListener('message', onMessage);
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
  const extWin = window as DetailExtractorWindow;
  if (!extWin.__CNKI_HV_DETAIL_EXTRACTOR_INIT__) {
    extWin.__CNKI_HV_DETAIL_EXTRACTOR_INIT__ = true;
    initDetailExtractor();
  }
}
