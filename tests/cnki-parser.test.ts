// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  applyKnownBadges,
  extractRowSummary,
  findBestTitleMatch,
  initSearchWatcher,
  lookupTitleInSearchPage,
} from '../src/content/search-watcher';
import {
  classifyTapUrl,
  installNetTap,
  TAP_SOURCE,
  type NetTapMessage,
} from '../src/content/detail-net-tap';
import {
  createNetTapBuffer,
  deduplicateReferences,
  detectPageAnomaly,
  extractCitationApiTotal,
  extractDomReferenceTotalCount,
  findPdfDownloadButton,
  findVisibleNextPageButton,
  harvestDetailPage,
  mapDbcodeToItemType,
  parseCitationApiResponse,
  parseCitationDomFallback,
  parseDetailDom,
  parseQuotationMetrics,
  triggerPdfDownloadOnPage,
} from '../src/content/detail-extractor';
import type { ExtRequest, KnownBadgeInfo } from '../src/shared/types';
import { CNKI_SEARCH_KNS8S_HTML } from './fixtures/cnki-search-kns8s';
import { CNKI_DETAIL_JOURNAL_HTML } from './fixtures/cnki-detail-journal';
import { CITATION_API_FIXTURE } from './fixtures/citation-api-pages';

function parseHtmlDoc(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html');
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.documentElement.innerHTML = '<head></head><body></body>';
});

describe('1. KNS8S Search Row Parsing & uniplatform=NZKPT Normalization', () => {
  it('parses KNS8S result rows, strips marktips/publish tags, extracts permanent IDs, and normalizes uniplatform=NZKPT', () => {
    const doc = parseHtmlDoc(CNKI_SEARCH_KNS8S_HTML);
    const rows = Array.from(
      doc.querySelectorAll<HTMLTableRowElement>('table.result-table-list > tbody > tr'),
    );
    expect(rows).toHaveLength(3);

    // Row 1: Journal article with .marktip, trailing 优先出版, CHKJ -> NZKPT
    const row1 = extractRowSummary(rows[0], 'https://kns.cnki.net');
    expect(row1).not.toBeNull();
    expect(row1).toEqual({
      title: '基于深度学习的引文网络分析研究',
      detailUrl:
        'https://kns.cnki.net/kcms2/article/abstract?v=abc123token&uniplatform=NZKPT&language=CHS',
      cnkiExportId: 'CJFDLAST2024!JSJX202403012!1!0',
      cnkiFilename: 'JSJX202403012',
      cnkiDbname: 'CJFDLAST2024',
      cnkiDbcode: 'CJFD',
      authors: ['张三', '李四'],
      source: '计算机学报',
      year: '2024',
      publishDate: '2024-03-15 10:20',
      citationCount: '42',
      downloadCount: '1280',
      itemType: 'journalArticle',
    });

    // Row 2: Doctoral thesis with plain-text authors & KNS8S -> NZKPT
    const row2 = extractRowSummary(rows[1], 'https://kns.cnki.net');
    expect(row2).not.toBeNull();
    expect(row2?.title).toBe('面向大规模知识图谱的检索增强生成方法研究');
    expect(row2?.detailUrl).toBe(
      'https://kns.cnki.net/kcms2/article/abstract?v=def456token&uniplatform=NZKPT&language=CHS',
    );
    expect(row2?.cnkiFilename).toBe('1024001234.nh');
    expect(row2?.cnkiDbname).toBe('CDFDLAST2024');
    expect(row2?.cnkiDbcode).toBe('CDFD');
    expect(row2?.authors).toEqual(['王五', '赵六', '孙七']);
    expect(row2?.source).toBe('清华大学');
    expect(row2?.year).toBe('2023');
    expect(row2?.itemType).toBe('thesis');

    // Row 3: Conference paper with [免费] stripped and '-' quote normalized to ''
    const row3 = extractRowSummary(rows[2], 'https://kns.cnki.net');
    expect(row3?.title).toBe('跨学科引文图谱构建与核心文献发现');
    expect(row3?.citationCount).toBe('');
    expect(row3?.cnkiDbcode).toBe('CPFD');
    expect(row3?.itemType).toBe('conferencePaper');
  });

  it('finds best title matches for FIND_TITLE_MATCH_IN_SEARCH (exact + containment)', () => {
    const doc = parseHtmlDoc(CNKI_SEARCH_KNS8S_HTML);

    const exact = findBestTitleMatch(
      doc,
      '基于深度学习的引文网络分析研究！',
      'https://kns.cnki.net',
    );
    expect(exact?.cnkiFilename).toBe('JSJX202403012');

    const partial = findBestTitleMatch(
      doc,
      '大规模知识图谱的检索增强生成方法',
      'https://kns.cnki.net',
    );
    expect(partial?.cnkiFilename).toBe('1024001234.nh');

    const miss = findBestTitleMatch(doc, '完全不存在的论文标题', 'https://kns.cnki.net');
    expect(miss).toBeNull();
  });

  it('renders isolated .cnki-hv-badge status capsules cleanly without duplication', () => {
    const doc = parseHtmlDoc(CNKI_SEARCH_KNS8S_HTML);
    const rows = Array.from(
      doc.querySelectorAll<HTMLTableRowElement>('table.result-table-list > tbody > tr'),
    );
    const rowMap = new Map<string, HTMLTableRowElement>([
      ['r0', rows[0]],
      ['r1', rows[1]],
      ['r2', rows[2]],
    ]);
    const statusMap: Record<string, KnownBadgeInfo> = {
      r0: { uid: 'u1', status: 'done', refCount: 32 },
      r1: { uid: 'u2', status: 'pending', refCount: null },
      r2: { uid: 'u3', status: 'failed', refCount: null },
    };

    applyKnownBadges(rowMap, statusMap, doc);
    applyKnownBadges(rowMap, statusMap, doc);

    expect(doc.getElementById('cnki-hv-badge-style')).not.toBeNull();
    expect(rows[0].querySelectorAll('.cnki-hv-badge')).toHaveLength(1);
    expect(rows[0].querySelector('.cnki-hv-badge')?.textContent).toBe('已齐 ✓ (引文 32)');
    expect(rows[1].querySelector('.cnki-hv-badge')?.textContent).toBe('待抓');
    expect(rows[2].querySelector('.cnki-hv-badge')?.textContent).toBe('失败');
  });
});

describe('2. #selectCheckAll1 80ms Batch Sync & Individual Checkbox Delegation', () => {
  it('captures all imperatively checked rows in a single UPSERT_CHECKED_ITEMS batch 80ms after #selectCheckAll1 click', () => {
    vi.useFakeTimers();

    document.documentElement.innerHTML = CNKI_SEARCH_KNS8S_HTML;
    const sentMessages: ExtRequest[] = [];
    const sendSpy = vi.fn(async (msg: ExtRequest) => {
      sentMessages.push(msg);
      return {};
    });

    const cleanup = initSearchWatcher({
      doc: document,
      win: window,
      sendMessage: sendSpy,
      registerChromeListener: false,
      batchScanDelayMs: 80,
      badgeDebounceMs: 200,
    });

    // Simulate CNKI's native #selectCheckAll1 behavior: sets .cbItem.checked = true WITHOUT firing individual change events
    const selectAll = document.getElementById('selectCheckAll1') as HTMLInputElement;
    const itemBoxes = Array.from(document.querySelectorAll<HTMLInputElement>('input.cbItem'));
    selectAll.addEventListener('click', () => {
      itemBoxes.forEach((cb) => {
        cb.checked = selectAll.checked;
      });
    });

    selectAll.click();

    // Before 80ms elapsed, batch upsert must NOT have fired yet
    vi.advanceTimersByTime(50);
    expect(sentMessages.filter((m) => m.type === 'UPSERT_CHECKED_ITEMS')).toHaveLength(0);

    // At 80ms elapsed, ONE single batch UPSERT_CHECKED_ITEMS with all 3 rows is emitted
    vi.advanceTimersByTime(35);
    const upserts = sentMessages.filter((m) => m.type === 'UPSERT_CHECKED_ITEMS');
    expect(upserts).toHaveLength(1);
    if (upserts[0].type === 'UPSERT_CHECKED_ITEMS') {
      expect(upserts[0].items).toHaveLength(3);
      expect(upserts[0].items.map((x) => x.cnkiFilename)).toEqual([
        'JSJX202403012',
        '1024001234.nh',
        'ZGTU202310008',
      ]);
    }

    // Individual uncheck fires UNCHECK_ITEM
    itemBoxes[0].checked = false;
    itemBoxes[0].dispatchEvent(new Event('change', { bubbles: true }));
    const unchecks = sentMessages.filter((m) => m.type === 'UNCHECK_ITEM');
    expect(unchecks).toHaveLength(1);
    expect(unchecks[0]).toEqual({
      type: 'UNCHECK_ITEM',
      cnkiFilename: 'JSJX202403012',
      title: '基于深度学习的引文网络分析研究',
    });

    cleanup();
  });
});

describe('3. Anti-Crawl Iron Law (Hidden "拼图" Text Must NOT Trigger CAPTCHA) & Detail DOM Parsing', () => {
  it('returns OK (not CAPTCHA) on a normal CNKI detail page containing hidden "拼图" text', () => {
    const doc = parseHtmlDoc(CNKI_DETAIL_JOURNAL_HTML);
    expect(doc.body.textContent).toContain('拼图');

    const anomaly = detectPageAnomaly(
      doc,
      'https://kns.cnki.net/kcms2/article/abstract?v=abc123&uniplatform=NZKPT',
    );
    expect(anomaly).toBe('OK');

    // Regression: paper titles containing "验证" (e.g. 实证验证 / 模型验证 / 安全验证机制) MUST NOT trigger CAPTCHA!
    const verifyInTitleDoc = parseHtmlDoc(`
      <html>
        <head><title>基于情境实验的AI政务服务模型实证验证研究 - 中国知网</title></head>
        <body><div class="wx-tit"><h1>基于情境实验的AI政务服务模型实证验证研究</h1></div></body>
      </html>
    `);
    expect(
      detectPageAnomaly(
        verifyInTitleDoc,
        'https://kns.cnki.net/kcms2/article/abstract?v=normal_paper&uniplatform=NZKPT',
      ),
    ).toBe('OK');
  });

  it('extracts full CNKI.js-aligned TKA metadata (title, sup/sub, colon fix, authors, abstract, keywords, top-tip, rowtit, citationCount)', () => {
    const url = 'https://kns.cnki.net/kcms2/article/abstract?v=abc123&uniplatform=NZKPT';
    const doc = parseHtmlDoc(CNKI_DETAIL_JOURNAL_HTML);
    const meta = parseDetailDom(doc, url);

    expect(meta).toEqual({
      detailUrl: url,
      cnkiFilename: 'JSJX202403012',
      cnkiDbname: 'CJFDLAST2024',
      cnkiDbcode: 'CJFD',
      cnkiExportId: 'CJFDLAST2024!JSJX202403012!1!0',
      itemType: 'journalArticle',
      title: '碳中和背景下CO2捕集：机理与103倍增速进展',
      authors: ['张三', '李四'],
      year: '2024',
      publishDate: '',
      source: '计算机学报',
      volume: '47',
      issue: '3',
      pages: '512-528',
      doi: '10.11897/SP.J.1016.2024.00512',
      issn: '0254-4164',
      fund: '国家自然科学基金（62172001）；国家重点研发计划（2022YFB3100100）',
      abstract: '本文系统梳理了碳中和背景下CO2捕集材料与工艺机制。',
      keywords: ['碳中和', 'CO2捕集', '深度学习'],
      citationCount: '86',
    });
  });

  it('supports thesis (.top-tip a[href*="/knavi/"] + #ndate), network-first-publish (.icon-shoufa + .head-time), and dbcode mapping', () => {
    expect(mapDbcodeToItemType('CJFD')).toBe('journalArticle');
    expect(mapDbcodeToItemType('CMFD')).toBe('thesis');
    expect(mapDbcodeToItemType('CPFD')).toBe('conferencePaper');
    expect(mapDbcodeToItemType('CCND')).toBe('newspaperArticle');
    expect(mapDbcodeToItemType('SCPD')).toBe('patent');
    expect(mapDbcodeToItemType('CISD')).toBe('standard');
    expect(mapDbcodeToItemType('SNAD')).toBe('report');
    expect(mapDbcodeToItemType('UNKNOWN')).toBe('other');

    const thesisDoc = parseHtmlDoc(`
      <html><head><title>学位论文</title></head><body>
        <input type="hidden" id="paramfilename" value="1024001234.nh" />
        <input type="hidden" id="paramdbcode" value="CDFD" />
        <input type="hidden" id="paramdbname" value="CDFDLAST2024" />
        <input type="hidden" id="ndate" value="2023-06-15" />
        <div class="top-tip"><a href="/knavi/univ/THU">清华大学</a></div>
        <div class="wx-tit"><h1>大规模图神经网络优化研究</h1></div>
        <div id="authorpart">王五, 赵六</div>
        <span id="citations"></span><span>24</span>
      </body></html>
    `);
    const thesisMeta = parseDetailDom(thesisDoc, 'https://kns.cnki.net/kcms2/article/abstract?v=1');
    expect(thesisMeta.itemType).toBe('thesis');
    expect(thesisMeta.source).toBe('清华大学');
    expect(thesisMeta.year).toBe('2023');
    expect(thesisMeta.publishDate).toBe('2023-06-15');
    expect(thesisMeta.authors).toEqual(['王五', '赵六']);
    expect(thesisMeta.citationCount).toBe('24');

    const shoufaDoc = parseHtmlDoc(`
      <html><head><title>网络首发</title></head><body>
        <input type="hidden" id="paramdbcode" value="CAPJ" />
        <div class="top-tip">
          <a href="/knavi/j/RJXB">软件学报</a>
          <span class="icon-shoufa">网络首发</span>
          <span class="head-time">2025-01-12 09:30</span>
        </div>
        <div class="wx-tit"><h1>面向边缘计算的推理加速框架</h1></div>
      </body></html>
    `);
    const shoufaMeta = parseDetailDom(shoufaDoc, 'https://kns.cnki.net/kcms2/article/abstract?v=2');
    expect(shoufaMeta.itemType).toBe('journalArticle');
    expect(shoufaMeta.source).toBe('软件学报');
    expect(shoufaMeta.year).toBe('2025');
    expect(shoufaMeta.publishDate).toBe('2025-01-12');
  });
});

describe('4. Real /verify/ URL & 知网节超时验证 Trigger CAPTCHA_REQUIRED', () => {
  it('detects CAPTCHA on /verify/ URL, captcha URL, and 知网节超时验证 title, plus AUTO_LOGIN & EXPIRED', async () => {
    const emptyDoc = parseHtmlDoc('<html><head><title>中国知网</title></head><body></body></html>');
    expect(detectPageAnomaly(emptyDoc, 'https://kns.cnki.net/verify/home?ret=1')).toBe('CAPTCHA');
    expect(detectPageAnomaly(emptyDoc, 'https://kns.cnki.net/captcha/check')).toBe('CAPTCHA');

    const timeoutCaptchaDoc = parseHtmlDoc(
      '<html><head><title>知网节超时验证</title></head><body><p>请完成验证</p></body></html>',
    );
    expect(
      detectPageAnomaly(timeoutCaptchaDoc, 'https://kns.cnki.net/kcms2/article/abstract?v=xyz'),
    ).toBe('CAPTCHA');

    // End-to-end harvestDetailPage returns CAPTCHA_REQUIRED immediately
    const fakeWin = {
      location: { href: 'https://kns.cnki.net/kcms2/article/abstract?v=xyz' },
      scrollTo: vi.fn(),
      getComputedStyle: window.getComputedStyle.bind(window),
    } as unknown as Window;

    const captchaOutcome = await harvestDetailPage({
      doc: timeoutCaptchaDoc,
      win: fakeWin,
      buffer: createNetTapBuffer(),
      autoLoginTimeoutMs: 50,
    });
    expect(captchaOutcome).toEqual({
      outcome: 'CAPTCHA_REQUIRED',
      currentUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=xyz',
    });

    const autoLoginDoc = parseHtmlDoc(
      '<html><head><title>自动登录 - 中国知网</title></head><body><div class="wx-tit"><h1>自动登录</h1></div></body></html>',
    );
    expect(detectPageAnomaly(autoLoginDoc, 'https://kns.cnki.net/kcms2/article/abstract')).toBe(
      'AUTO_LOGIN',
    );

    const expiredDoc = parseHtmlDoc(
      '<html><head><title>中国知网</title></head><body><div class="tip">抱歉，暂无数据，参数错误或链接已过期</div></body></html>',
    );
    expect(detectPageAnomaly(expiredDoc, 'https://kns.cnki.net/kcms2/article/abstract')).toBe(
      'EXPIRED',
    );

    // Search-page lookup also returns CAPTCHA_REQUIRED on /verify/
    const searchCaptchaWin = {
      location: { href: 'https://kns.cnki.net/verify/home', origin: 'https://kns.cnki.net' },
    } as unknown as Window;
    const searchLookupOutcome = await lookupTitleInSearchPage('任意标题', {
      doc: emptyDoc,
      win: searchCaptchaWin,
      maxWaitMs: 50,
    });
    expect(searchLookupOutcome).toEqual({
      outcome: 'CAPTCHA_REQUIRED',
      currentUrl: 'https://kns.cnki.net/verify/home',
    });

    // AUTO_LOGIN waits and succeeds once real article DOM appears
    const transientDoc = parseHtmlDoc(
      '<html><head><title>自动登录</title></head><body><div class="wx-tit"><h1>自动登录</h1></div></body></html>',
    );
    setTimeout(() => {
      transientDoc.title = '恢复后的正文标题 - 中国知网';
      transientDoc.body.innerHTML = `<div class="wx-tit"><h1>恢复后的正文标题</h1></div>`;
    }, 30);

    const recoveredOutcome = await harvestDetailPage({
      doc: transientDoc,
      win: fakeWin,
      buffer: createNetTapBuffer(),
      autoLoginTimeoutMs: 500,
      pollIntervalMs: 15,
      apiQuietMs: 15,
      apiMaxWaitMs: 40,
    });
    expect(recoveredOutcome.outcome).toBe('SUCCESS');
    if (recoveredOutcome.outcome === 'SUCCESS') {
      expect(recoveredOutcome.detail.title).toBe('恢复后的正文标题');
      expect(recoveredOutcome.detail.references).toEqual([]);
    }
  });
});

describe('5. Multi-Page citation-api JSON Merge, Deduplication & Net-Tap Hook', () => {
  it('parses multi-page citation-api JSON with metrics enrichment and deduplicates by normalizeTitle(title) + year', () => {
    const { byKey } = parseQuotationMetrics(CITATION_API_FIXTURE.metrics);
    expect(byKey).toEqual({
      WWJD20170001: '99999',
      RJXB202401009: '12',
    });

    expect(extractCitationApiTotal(CITATION_API_FIXTURE.page1)).toBe(4);

    const page1Refs = parseCitationApiResponse(CITATION_API_FIXTURE.page1, byKey);
    const page2Refs = parseCitationApiResponse(CITATION_API_FIXTURE.page2, byKey);

    expect(page1Refs).toHaveLength(3);
    expect(page2Refs).toHaveLength(2);

    // Verify field flattening on page 1
    expect(page1Refs[0]).toEqual({
      refIndex: 1,
      title: '面向大模型的检索增强生成综述',
      authors: ['张三', '李四'],
      source: '计算机学报',
      year: '2023',
      date: '2023-06-15',
      type: 'J',
      cnkiFilename: 'JSJX202306001',
      cnkiProduct: 'CJFD',
      url: 'https://kns.cnki.net/kcms2/article/abstract?filename=JSJX202306001&uniplatform=NZKPT',
      citationCount: '58',
    });

    // Item 2 uses AU fallback + resource/TB + metrics.CTC
    expect(page1Refs[1].authors).toEqual(['王五', '赵六']);
    expect(page1Refs[1].citationCount).toBe('19');
    expect(page1Refs[1].type).toBe('THESIS');

    // Item 3 uses source.title fallback for TI & LY + external metrics enrichment
    expect(page1Refs[2].title).toBe('Attention Is All You Need');
    expect(page1Refs[2].source).toBe('Attention Is All You Need');
    expect(page1Refs[2].authors).toEqual(['Vaswani A', 'Shazeer N']);
    expect(page1Refs[2].citationCount).toBe('99999');

    // Merge & deduplicate page 1 + page 2:
    // - "引文网络与知识发现：方法及应用" (2022) vs "引文网络与知识发现: 方法及应用" (2022) -> deduplicated into 1, enriched with url from page 2!
    // - "面向大模型的检索增强生成综述" (2023) vs (2024) -> different years, BOTH kept!
    const merged = deduplicateReferences([...page1Refs, ...page2Refs]);
    expect(merged).toHaveLength(4);

    const dedupedThesis = merged.find((r) => r.cnkiFilename === '1022008899.nh');
    expect(dedupedThesis?.url).toBe('https://kns.cnki.net/kcms2/article/abstract?filename=1022008899.nh');
    expect(dedupedThesis?.citationCount).toBe('19');

    const sameTitleYears = merged
      .filter((r) => r.title === '面向大模型的检索增强生成综述')
      .map((r) => r.year);
    expect(sameTitleYears).toEqual(['2023', '2024']);
  });

  it('paginates visible next-page button during harvestDetailPage and merges multi-page tapped responses', async () => {
    const doc = parseHtmlDoc(CNKI_DETAIL_JOURNAL_HTML);
    const refPanel = doc.createElement('div');
    refPanel.id = 'refpartdiv';
    refPanel.innerHTML = `<div class="pages"><a class="next" title="下一页" href="javascript:void(0)">下一页</a></div>`;
    doc.body.appendChild(refPanel);

    const buffer = createNetTapBuffer();
    // Simulate page 1 buffered at document_start BEFORE HARVEST_DETAIL arrives
    buffer.pushMessage({
      source: TAP_SOURCE,
      kind: 'REFERENCES',
      url: 'https://kns.cnki.net/citation-api/v1/literature/references?page=1',
      payload: CITATION_API_FIXTURE.page1,
    });
    buffer.pushMessage({
      source: TAP_SOURCE,
      kind: 'METRICS',
      url: 'https://kns.cnki.net/citation-api/v1/literature/quotations/metrics',
      payload: CITATION_API_FIXTURE.metrics,
    });

    const nextBtn = findVisibleNextPageButton(doc, window);
    expect(nextBtn).not.toBeNull();

    // Clicking next button emits page 2 into buffer and disables button
    nextBtn!.addEventListener('click', () => {
      buffer.pushMessage({
        source: TAP_SOURCE,
        kind: 'REFERENCES',
        url: 'https://kns.cnki.net/citation-api/v1/literature/references?page=2',
        payload: CITATION_API_FIXTURE.page2,
      });
      nextBtn!.classList.add('disabled');
    });

    const fakeWin = {
      location: { href: 'https://kns.cnki.net/kcms2/article/abstract?v=abc123&uniplatform=NZKPT' },
      scrollTo: vi.fn(),
      getComputedStyle: window.getComputedStyle.bind(window),
    } as unknown as Window;

    const outcome = await harvestDetailPage({
      doc,
      win: fakeWin,
      buffer,
      paginateReferences: true,
      apiQuietMs: 25,
      apiMaxWaitMs: 120,
      pageIntervalMs: 20,
    });

    expect(outcome.outcome).toBe('SUCCESS');
    if (outcome.outcome === 'SUCCESS') {
      expect(outcome.detail.references).toHaveLength(4);
      expect(outcome.detail.referenceTotalCount).toBe(4);
      expect(fakeWin.scrollTo).toHaveBeenCalledTimes(1);
    }
  });

  it('installs MAIN-world net-tap idempotently and forwards matching fetch & XHR responses via postMessage', async () => {
    expect(classifyTapUrl('https://kns.cnki.net/citation-api/v1/literature/references?p=1')).toBe(
      'REFERENCES',
    );
    expect(
      classifyTapUrl('https://kns.cnki.net/citation-api/v1/literature/quotations/metrics?fn=1'),
    ).toBe('METRICS');
    expect(classifyTapUrl('https://kns.cnki.net/other/api')).toBeNull();

    const posted: NetTapMessage[] = [];
    const mockFetchPayload = { code: 200, data: { data: [] } };
    const mockXhrPayload = { code: 200, data: [{ fn: 'X1', CTC: '7' }] };

    const origFetch = vi.fn(async () => ({
      url: 'https://kns.cnki.net/citation-api/v1/literature/references?page=1',
      clone: () => ({ json: async () => mockFetchPayload }),
    }));

    class FakeXHR extends EventTarget {
      status = 200;
      responseType = '';
      responseText = JSON.stringify(mockXhrPayload);
      response: unknown = null;
      responseURL = '';
      open(_method: string, url: string): void {
        this.responseURL = url;
      }
      send(): void {
        this.dispatchEvent(new Event('load'));
      }
    }

    const fakeWin = {
      fetch: origFetch,
      XMLHttpRequest: FakeXHR,
      postMessage: (msg: NetTapMessage) => posted.push(msg),
    } as unknown as Window;

    expect(installNetTap(fakeWin)).toBe(true);
    expect(installNetTap(fakeWin)).toBe(false); // idempotent guard

    await fakeWin.fetch('https://kns.cnki.net/citation-api/v1/literature/references?page=1');
    await Promise.resolve();
    await Promise.resolve();

    const xhr = new FakeXHR();
    xhr.open('GET', 'https://kns.cnki.net/citation-api/v1/literature/quotations/metrics?fn=X1');
    xhr.send();

    expect(origFetch).toHaveBeenCalledTimes(1);
    expect(posted).toHaveLength(2);
    expect(posted[0]).toMatchObject({
      source: TAP_SOURCE,
      kind: 'REFERENCES',
      url: 'https://kns.cnki.net/citation-api/v1/literature/references?page=1',
      payload: mockFetchPayload,
      request: {
        method: 'GET',
        url: 'https://kns.cnki.net/citation-api/v1/literature/references?page=1',
      },
    });
    expect(posted[1]).toMatchObject({
      source: TAP_SOURCE,
      kind: 'METRICS',
      url: 'https://kns.cnki.net/citation-api/v1/literature/quotations/metrics?fn=X1',
      payload: mockXhrPayload,
    });
  });
});

describe('6. DOM Fallback Reference Extraction & Explicit 0-Ref [] Distinction', () => {
  it('extracts references via parseCitationDomFallback for both div.lists div.list_item and .essayBox ul > li', () => {
    const modernDoc = parseHtmlDoc(`
      <html><body>
        <div class="lists">
          <div class="list_item">
            [1] <a href="/kcms2/article/abstract?filename=QBXB20230101">基于图神经网络的科技文献推荐[J]</a>. 张三, 李四. 情报学报, 2023, 42(1): 12-24.
          </div>
          <div class="list_item">
            [2] 引文索引理论与方法研究. 王五; 赵六. 中国图书馆学报, 2021(4): 55-68.
          </div>
        </div>
      </body></html>
    `);

    const modernRefs = parseCitationDomFallback(modernDoc);
    expect(modernRefs).toHaveLength(2);
    expect(modernRefs[0]).toMatchObject({
      refIndex: 1,
      title: '基于图神经网络的科技文献推荐',
      authors: ['张三', '李四'],
      source: '情报学报',
      year: '2023',
      type: 'J',
      cnkiFilename: 'QBXB20230101',
    });
    expect(modernRefs[1]).toMatchObject({
      refIndex: 2,
      title: '引文索引理论与方法研究',
      authors: ['王五', '赵六'],
      source: '中国图书馆学报',
      year: '2021',
    });

    const classicDoc = parseHtmlDoc(`
      <html><body>
        <div class="essayBox">
          <div class="ebTit">参考文献</div>
          <ul>
            <li><em>[1]</em> <a href="/kcms2/article/abstract?filename=RJXB202005">大规模预训练语言模型综述</a>[J]. 陈一, 刘二. 软件学报, 2020, 31(5): 100-120.</li>
          </ul>
        </div>
        <div class="essayBox">
          <div class="ebTit">引证文献</div>
          <ul>
            <li><em>[1]</em> <a>不应混入的引证文献</a>. 某人. 某刊, 2024.</li>
          </ul>
        </div>
      </body></html>
    `);

    const classicRefs = parseCitationDomFallback(classicDoc);
    expect(classicRefs).toHaveLength(1);
    expect(classicRefs[0]).toMatchObject({
      refIndex: 1,
      title: '大规模预训练语言模型综述',
      authors: ['陈一', '刘二'],
      source: '软件学报',
      year: '2020',
      type: 'J',
      cnkiFilename: 'RJXB202005',
    });
  });

  it('returns explicit references: [] (NOT null) on a valid article detail page that has 0 references', async () => {
    const doc = parseHtmlDoc(CNKI_DETAIL_JOURNAL_HTML);
    const buffer = createNetTapBuffer(); // 0 API captures, and 0 DOM fallback items

    const fakeWin = {
      location: { href: 'https://kns.cnki.net/kcms2/article/abstract?v=zero_ref&uniplatform=NZKPT' },
      scrollTo: vi.fn(),
      getComputedStyle: window.getComputedStyle.bind(window),
    } as unknown as Window;

    const outcome = await harvestDetailPage({
      doc,
      win: fakeWin,
      buffer,
      apiQuietMs: 20,
      apiMaxWaitMs: 60,
      pageIntervalMs: 10,
    });

    expect(outcome.outcome).toBe('SUCCESS');
    if (outcome.outcome === 'SUCCESS') {
      expect(outcome.detail.title).toBe('碳中和背景下CO2捕集：机理与103倍增速进展');
      expect(Array.isArray(outcome.detail.references)).toBe(true);
      expect(outcome.detail.references).toEqual([]);
      expect(outcome.detail.references).not.toBeNull();
    }
  });

  it('Engine A: finds numbered page button / pager bar anchored from div.lists outside legacy #refpartdiv', () => {
    const doc = parseHtmlDoc(`
      <html><body>
        <ul><li data-id="references" class="active">参考文献</li></ul>
        <div class="quote-content">
          <div class="lists">
            <div class="list_item">[1] <a>示例引文1</a>. 作者. 期刊, 2023.</div>
          </div>
          <div class="pageBar">
            <a class="cur">1</a>
            <a>2</a>
            <a>3</a>
          </div>
        </div>
      </body></html>
    `);

    const btn = findVisibleNextPageButton(doc, window, 2);
    expect(btn).not.toBeNull();
    expect(btn?.textContent?.trim()).toBe('2');
  });

  it('Engine B: replays signed citation-api page 2..3 from MAIN world when Page 1 returns 10 items with NO DOM pager button', async () => {
    const doc = parseHtmlDoc(CNKI_DETAIL_JOURNAL_HTML);
    const buffer = createNetTapBuffer();

    const makePagePayload = (startIdx: number, count: number, total: number) => ({
      code: 1,
      data: {
        total,
        data: Array.from({ length: count }, (_, i) => {
          const n = startIdx + i;
          return {
            metadata: [
              { name: 'TI', value: `自动翻页引文条目 ${n}` },
              { name: 'AU', value: `作者${n}` },
              { name: 'LY', value: '管理世界' },
              { name: 'YE', value: '2022' },
              { name: 'FN', value: `GLSJ20220${n}` },
            ],
          };
        }),
      },
    });

    const page1Url =
      'https://kns.cnki.net/restapi/citation-api/v1/literature/references?vv=SIGNED_TOKEN&clientId=CID_123&pageNum=1&pageSize=10';

    const listeners: Array<(ev: MessageEvent) => void> = [];
    const fetchedUrls: string[] = [];

    const fakeWin = {
      location: {
        href: 'https://kns.cnki.net/kcms2/article/abstract?v=replay_test&uniplatform=NZKPT',
        origin: 'https://kns.cnki.net',
      },
      scrollTo: vi.fn(),
      dispatchEvent: vi.fn(),
      getComputedStyle: window.getComputedStyle.bind(window),
      addEventListener: (_type: string, fn: (ev: MessageEvent) => void) => {
        listeners.push(fn);
      },
      removeEventListener: (_type: string, fn: (ev: MessageEvent) => void) => {
        const idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      },
      postMessage: (data: unknown) => {
        const ev = { source: fakeWin, data } as unknown as MessageEvent;
        queueMicrotask(() => {
          for (const fn of [...listeners]) {
            fn(ev);
          }
        });
      },
      fetch: vi.fn(async (input: RequestInfo | URL) => {
        const u = String(input);
        fetchedUrls.push(u);
        const parsed = new URL(u);
        const p = Number(parsed.searchParams.get('pageNum') || '1');
        const payload =
          p === 1
            ? makePagePayload(1, 10, 25)
            : p === 2
              ? makePagePayload(11, 10, 25)
              : p === 3
                ? makePagePayload(21, 5, 25)
                : makePagePayload(26, 0, 25);
        return {
          ok: true,
          status: 200,
          url: u,
          clone() {
            return { json: async () => payload };
          },
          json: async () => payload,
        };
      }),
    } as unknown as Window;

    installNetTap(fakeWin);
    fakeWin.addEventListener('message', (ev) => {
      buffer.pushMessage(ev.data);
    });

    // Simulate CNKI's own page script fetching Page 1 (10 items out of 25)
    await fakeWin.fetch(page1Url, {
      method: 'GET',
      headers: { 'X-Custom-Token': 'abc' },
    });
    await new Promise((r) => setTimeout(r, 20));

    const outcome = await harvestDetailPage({
      doc,
      win: fakeWin,
      buffer,
      paginateReferences: true,
      apiQuietMs: 20,
      apiMaxWaitMs: 120,
      pageIntervalMs: 15,
    });

    expect(outcome.outcome).toBe('SUCCESS');
    if (outcome.outcome === 'SUCCESS') {
      expect(outcome.detail.references).toHaveLength(25);
      expect(outcome.detail.referenceTotalCount).toBe(25);
    }
    expect(fetchedUrls.some((u) => u.includes('pageNum=2') && u.includes('vv=SIGNED_TOKEN'))).toBe(true);
    expect(fetchedUrls.some((u) => u.includes('pageNum=3') && u.includes('clientId=CID_123'))).toBe(true);
  });

  it('fast-path: skips reference waiting/pagination when needReferences is false (CSSCI partial paper)', async () => {
    const doc = parseHtmlDoc(CNKI_DETAIL_JOURNAL_HTML);
    const buffer = createNetTapBuffer();
    const scrollSpy = vi.fn();

    const fakeWin = {
      location: { href: 'https://kns.cnki.net/kcms2/article/abstract?v=fast_tka&uniplatform=NZKPT' },
      scrollTo: scrollSpy,
      getComputedStyle: window.getComputedStyle.bind(window),
    } as unknown as Window;

    const start = Date.now();
    const outcome = await harvestDetailPage({
      doc,
      win: fakeWin,
      buffer,
      needReferences: false,
      apiMaxWaitMs: 5000,
    });
    const elapsed = Date.now() - start;

    expect(outcome.outcome).toBe('SUCCESS');
    expect(elapsed).toBeLessThan(1000);
    expect(scrollSpy).not.toHaveBeenCalled();
    if (outcome.outcome === 'SUCCESS') {
      expect(outcome.detail.abstract.length).toBeGreaterThan(10);
      expect(outcome.detail.references).toBeNull();
    }
  });

  it('harvests ALL visible #quoted-references sub-sections (期刊 + 国际期刊 WWJDREF + 标准 SCSDREF) and unions with citation-api without discarding DOM sections', async () => {
    const doc = parseHtmlDoc(CNKI_DETAIL_JOURNAL_HTML);
    const refPart = doc.createElement('div');
    refPart.id = 'refpartdiv';
    refPart.innerHTML = `
      <div id="quoted-refcountpart">
        <div class="ckwx"><a id="references">参考文献</a><span id="rc1">(14)</span></div>
        <div class="yzwx"><a id="citations">引证文献</a><span id="rc3">(9)</span></div>
      </div>
      <div id="div-literatureRef">
        <div id="quoted-references" data-id="references">
          <div id="nxgp-kcms-data-ref-references-journal" class="quotation-journal dis-show essayBox" type="CJFDREF">
            <div class="dbTitle">期刊 <span name="pcount">10</span></div>
            <ul class="ebBd">
              <li>
                <em>[1]</em>
                <a class="document-title" href="/kcms2/article/abstract?v=x1&filename=FSYJ201101006">论民法典的体系化功能[J]</a>.
                许中缘.<a title="法商研究">法商研究</a>.<a class="year-issue">2011(01)</a>
                <input type="hidden" class="exportparams" value="CJFD2011!FSYJ201101006!1!0" />
                <input type="hidden" id="FSYJ201101006" class="search-id" />
              </li>
            </ul>
          </div>
          <div id="nxgp-kcms-data-ref-references-wwjd" class="essayBox" type="WWJDREF">
            <div class="dbTitle">国际期刊 <span name="pcount">2</span></div>
            <ul class="ebBd">
              <li>
                <em>[1]</em>
                The Theory of Economic Regulation[J]. Stigler George J..The Bell Journal of Economics and Management Science,1971(1)
              </li>
              <li>
                <em>[2]</em>
                Governing Artificial Intelligence[J]. Floridi Luciano; Cowls Josh..Nature Machine Intelligence,2023(5)
              </li>
            </ul>
          </div>
          <div id="nxgp-kcms-data-ref-references-standard" class="essayBox" type="SCSDREF">
            <div class="dbTitle">标准 <span name="pcount">1</span></div>
            <ul class="ebBd">
              <li>
                <em>[1]</em>
                . <a class="document-title" href="/kcms2/article/abstract?v=s1&filename=GB2002001">信息安全技术 信息系统安全等级保护基本要求[S]</a>. 2002
              </li>
            </ul>
          </div>
          <div id="nxgp-kcms-data-ref-references-patent" class="essayBox" type="SCPDREF" style="display: none">
            <div class="dbTitle">专利 <span name="pcount">0</span></div>
            <ul class="ebBd">
              <li><em>[1]</em> 不应采集的隐藏分区文献[P]. 2020</li>
            </ul>
          </div>
        </div>
        <div id="quoted-citations" data-id="citations" style="display: none">
          <div class="essayBox">
            <ul class="ebBd">
              <li><em>[1]</em> 不应采集的引证文献[J]. 某人. 2025</li>
            </ul>
          </div>
        </div>
      </div>
    `;
    doc.body.appendChild(refPart);

    // 1. Direct DOM extraction & total count check
    expect(extractDomReferenceTotalCount(doc)).toBe(14);
    const domRefs = parseCitationDomFallback(doc);
    expect(domRefs).toHaveLength(4);
    expect(domRefs[0]).toMatchObject({
      title: '论民法典的体系化功能',
      authors: ['许中缘'],
      source: '法商研究',
      year: '2011',
      cnkiFilename: 'FSYJ201101006',
    });
    expect(domRefs[1]).toMatchObject({
      title: 'The Theory of Economic Regulation',
      authors: ['Stigler George J.'],
      source: 'The Bell Journal of Economics and Management Science',
      year: '1971',
      type: 'J',
    });
    expect(domRefs[2]).toMatchObject({
      title: 'Governing Artificial Intelligence',
      authors: ['Floridi Luciano', 'Cowls Josh.'],
      source: 'Nature Machine Intelligence',
      year: '2023',
      type: 'J',
    });
    expect(domRefs[3]).toMatchObject({
      title: '信息安全技术 信息系统安全等级保护基本要求',
      source: '',
      year: '2002',
      type: 'S',
      cnkiFilename: 'GB2002001',
    });

    // 2. Even when citation-api returns ONLY 期刊 items, harvestDetailPage MUST union DOM 国际期刊 + 标准!
    const buffer = createNetTapBuffer();
    buffer.pushMessage({
      source: TAP_SOURCE,
      kind: 'REFERENCES',
      url: 'https://kns.cnki.net/citation-api/v1/literature/references?page=1',
      payload: {
        code: 1,
        data: {
          total: 10,
          data: [
            {
              metadata: [
                { name: 'TI', value: '论民法典的体系化功能' },
                { name: 'AU', value: '许中缘' },
                { name: 'LY', value: '法商研究' },
                { name: 'YE', value: '2011' },
                { name: 'FN', value: 'FSYJ201101006' },
              ],
            },
          ],
        },
      },
    });

    const fakeWin = {
      location: { href: 'https://kns.cnki.net/kcms2/article/abstract?v=multi_sec&uniplatform=NZKPT' },
      scrollTo: vi.fn(),
      getComputedStyle: window.getComputedStyle.bind(window),
    } as unknown as Window;

    const outcome = await harvestDetailPage({
      doc,
      win: fakeWin,
      buffer,
      apiQuietMs: 20,
      apiMaxWaitMs: 120,
    });

    expect(outcome.outcome).toBe('SUCCESS');
    if (outcome.outcome === 'SUCCESS') {
      expect(outcome.detail.references).toHaveLength(4);
      expect(outcome.detail.references!.map((r) => r.refIndex)).toEqual([1, 2, 3, 4]);
      expect(outcome.detail.references!.map((r) => r.title)).toEqual([
        '论民法典的体系化功能',
        'The Theory of Economic Regulation',
        'Governing Artificial Intelligence',
        '信息安全技术 信息系统安全等级保护基本要求',
      ]);
      expect(outcome.detail.referenceTotalCount).toBe(14);
    }
  });

  it('STRICTLY excludes #literature-recommend (相关文献推荐 / #kcms-data-similar) and 相似图书推荐 when #quoted-references is absent', async () => {
    const doc = parseHtmlDoc(CNKI_DETAIL_JOURNAL_HTML);
    const recommend = doc.createElement('div');
    recommend.innerHTML = `
      <div id="literature-recommend" class="dis-show">
        <h5 class="module-title">
          <span><b>相关文献推荐</b></span>
          <input type="hidden" id="param-filename" value="DZZW20261117001">
        </h5>
        <ul class="module-tab" id="Literature-tab">
          <li data-id="kcms-data-similar" class="cur">相似文献</li>
          <li data-id="kcms-data-reader-recommend">读者推荐</li>
        </ul>
        <div id="kcms-data-similar" class="mianbaoxian essayBox" isrequest="1">
          <ul class="ebBd">
            <li><span class="number">[1] </span><a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=sim1">基于几何复杂度编码的3D场景隐式重建方法</a>. 贺超远;王庆栋.<a title="测绘科学">测绘科学</a>,<a class="year-issue">2025(07)</a></li>
            <li><span class="number">[2] </span><a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=sim2">基因与细胞图共驱动的协同自编码插补算法</a>. 潘祥;丁龙珍.<a title="东南大学学报(自然科学版)">东南大学学报(自然科学版)</a>,<a class="year-issue">2025(02)</a></li>
          </ul>
        </div>
      </div>
      <div id="book-recommend" class="dis-show">
        <h5 class="module-title"><span><b>相似图书推荐</b></span></h5>
        <div class="essayBox">
          <ul class="ebBd">
            <li><span class="number">[1] </span><a>信息、算法与编码</a>. 陆宏. 南京大学出版社</li>
            <li><span class="number">[2] </span><a>企业数据治理那些事</a>. 段效亮.</li>
          </ul>
        </div>
      </div>
      <div class="unrelated-panel">
        <div class="essayBox">
          <ul>
            <li>[1] <a>无标题推荐区块不应被当成参考文献</a>. 某作者. 某出版社</li>
          </ul>
        </div>
      </div>
      <div class="outer-book-module">
        <h5 class="module-title"><span>相似图书推荐</span></h5>
        <div class="inner-wrapper">
          <div class="lists">
            <div class="list_item">[1] <a>信息、算法与编码</a>. 陆宏. 南京大学出版社</div>
            <div class="list_item">[2] <a>人工智能社会的治理研究</a>. 谢瑜主编. 中国社会科学出版社 <span>纸</span></div>
          </div>
        </div>
      </div>
      <div id="kcms-book-widget">
        <div class="lists">
          <div class="list_item">[1] <a>住院病案首页主要诊断及手术操作填写与编码实操</a>. 吕陟;宋守君;王骏生. 山东科学技术出版社</div>
        </div>
      </div>
    `;
    doc.body.appendChild(recommend);

    // Direct DOM fallback MUST return 0 items (NEVER mistake recommendations for references!)
    expect(parseCitationDomFallback(doc)).toEqual([]);

    const fakeWin = {
      location: { href: 'https://kns.cnki.net/kcms2/article/abstract?v=rec_only&uniplatform=NZKPT' },
      scrollTo: vi.fn(),
      getComputedStyle: window.getComputedStyle.bind(window),
    } as unknown as Window;

    const outcome = await harvestDetailPage({
      doc,
      win: fakeWin,
      buffer: createNetTapBuffer(),
      apiQuietMs: 20,
      apiMaxWaitMs: 60,
    });

    expect(outcome.outcome).toBe('SUCCESS');
    if (outcome.outcome === 'SUCCESS') {
      expect(outcome.detail.references).toEqual([]);
      expect(outcome.detail.confirmedEmptyFields).toContain('references');
    }
  });

  it('waits for asynchronously arriving 国际期刊 (WWJDREF) and 标准 (SCSDREF) sub-sections when #rc1 > loaded 期刊 pcount', async () => {
    const doc = parseHtmlDoc(CNKI_DETAIL_JOURNAL_HTML);
    const refPart = doc.createElement('div');
    refPart.id = 'refpartdiv';
    refPart.innerHTML = `
      <div id="quoted-refcountpart">
        <div class="ckwx"><a id="references">参考文献</a><span id="rc1">(14)</span></div>
      </div>
      <div id="div-literatureRef">
        <div id="quoted-references" data-id="references">
          <div id="nxgp-kcms-data-ref-references-journal" class="quotation-journal dis-show essayBox" type="CJFDREF">
            <div class="dbTitle">期刊<b class="titleTotle">共<span name="pcount">12</span>条</b></div>
            <ul class="ebBd">
              <li><span class="number">[1] </span> <a class="document-title" href="/kcms2/article/abstract?filename=FSYJ201101006">论违反公法规定对法律行为效力的影响</a>[J]. 许中缘.<a title="法商研究">法商研究</a>,<a class="year-issue">2011(01)</a></li>
            </ul>
          </div>
          <div id="nxgp-kcms-data-ref-references-journal-w" class="quotation-journal-w dis-show" style="display: none" type="WWJDREF"></div>
          <div id="nxgp-kcms-data-ref-references-stand" class="quotation-stand dis-show" style="display: none" type="SCSDREF"></div>
        </div>
      </div>
    `;
    doc.body.appendChild(refPart);

    // Simulate CNKI staggered AJAX: 国际期刊 arrives at 65ms, 标准 arrives at 120ms
    setTimeout(() => {
      const wwjd = doc.getElementById('nxgp-kcms-data-ref-references-journal-w')!;
      wwjd.setAttribute('style', '');
      wwjd.classList.add('essayBox');
      wwjd.innerHTML = `
        <div class="dbTitle">国际期刊<b class="titleTotle">共<span name="pcount">1</span>条</b></div>
        <ul class="ebBd">
          <li><span class="number">[1] </span> The Theory of Economic Regulation[J]. Stigler George J..The Bell Journal of Economics and Management Science,1971(1)</li>
        </ul>
      `;
    }, 65);

    setTimeout(() => {
      const stand = doc.getElementById('nxgp-kcms-data-ref-references-stand')!;
      stand.setAttribute('style', '');
      stand.classList.add('essayBox');
      stand.innerHTML = `
        <div class="dbTitle">标准<b class="titleTotle">共<span name="pcount">1</span>条</b></div>
        <ul class="ebBd">
          <li><span class="number">[1] </span> . <a class="document-title" href="/kcms2/article/abstract?filename=GB2002">标准化工作指南 第1部分：标准化和相关活动的通用词汇</a>[S]. 2002</li>
        </ul>
      `;
    }, 120);

    const fakeWin = {
      location: { href: 'https://kns.cnki.net/kcms2/article/abstract?v=staggered&uniplatform=NZKPT' },
      scrollTo: vi.fn(),
      dispatchEvent: vi.fn(),
      scrollY: 0,
      getComputedStyle: window.getComputedStyle.bind(window),
    } as unknown as Window;

    // Even with short apiQuietMs (30ms), waitForApiQuiet MUST NOT exit early when only 期刊 (12 < 14) is loaded!
    const outcome = await harvestDetailPage({
      doc,
      win: fakeWin,
      buffer: createNetTapBuffer(),
      apiQuietMs: 30,
      apiMaxWaitMs: 600,
    });

    expect(outcome.outcome).toBe('SUCCESS');
    if (outcome.outcome === 'SUCCESS') {
      expect(outcome.detail.references).toHaveLength(3);
      expect(outcome.detail.references!.map((r) => r.title)).toEqual([
        '论违反公法规定对法律行为效力的影响',
        'The Theory of Economic Regulation',
        '标准化工作指南 第1部分：标准化和相关活动的通用词汇',
      ]);
      expect(outcome.detail.referenceTotalCount).toBe(14);
    }
  });

  it('parses real CNKI DOM #2 (10 Chinese CJFDREF + 10 English WWJDREF = 20 items) AND holds waitForApiQuiet while REF_NET XHR is in-flight', async () => {
    const doc = parseHtmlDoc(CNKI_DETAIL_JOURNAL_HTML);
    const divLit = doc.createElement('div');
    divLit.id = 'div-literatureRef';
    divLit.innerHTML = `
      <div id="quoted-references" data-id="references">
        <div id="nxgp-kcms-data-ref-references-journal" class="quotation-journal dis-show essayBox" type="CJFDREF">
          <div class="dbTitle">期刊<b class="titleTotle">共<span name="pcount" id="pc_JOURNAL">19</span>条</b></div>
          <ul class="ebBd">
            <li><span class="number">[1] </span> <a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=1">中国人工智能伦理治理的政策规制：图景与逻辑</a>[J]. 褚松燕;孙幼龄.<a title="中国行政管理">中国行政管理</a>,<a class="year-issue">2026(04)</a><input class="exportparams" type="hidden" value="CJFDLAST2026!ZXGL202604004!1!0"><input id="ZXGL202604004" class="search-id" type="hidden"></li>
            <li><span class="number">[2] </span> <a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=2">“善用”与“善治”并举  推进“人工智能+教育”</a>[J]. 梅兵.<a title="教育研究">教育研究</a>,<a class="year-issue">2026(03)</a><input class="exportparams" type="hidden" value="CJFDLAST2026!JYYJ202603005!1!0"><input id="JYYJ202603005" class="search-id" type="hidden"></li>
            <li><span class="number">[3] </span> <a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=3">统还是分？地方政府生成式人工智能本地化部署的模式选择与影响机制</a>[J]. 孙宗锋;林婧淇.<a title="电子政务">电子政务</a>,<a class="year-issue">2026(09)</a><input class="exportparams" type="hidden" value="CJFDLAST2026!DZZW202609003!1!0"><input id="DZZW202609003" class="search-id" type="hidden"></li>
            <li><span class="number">[4] </span> <a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=4">权力网络与话语结构的竞争协同：人工智能全球治理政策的战略叙事研究</a>[J]. 陈虹;张文青.<a title="新闻与传播研究">新闻与传播研究</a>,<a class="year-issue">2026(02)</a><input class="exportparams" type="hidden" value="CJFDLAST2026!YANJ202602002!1!0"><input id="YANJ202602002" class="search-id" type="hidden"></li>
            <li><span class="number">[5] </span> <a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=5">生成式人工智能教育应用的情感伦理危机及其化解</a>[J]. 谌舒山.<a title="苏州大学学报(教育科学版)">苏州大学学报(教育科学版)</a>,<a class="year-issue">2026(01)</a><input class="exportparams" type="hidden" value="CJFDLAST2026!SZJK202601007!1!0"><input id="SZJK202601007" class="search-id" type="hidden"></li>
            <li><span class="number">[6] </span> <a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=6">教育与人工智能的双向定义——兼论教育如何为技术赋魂和启蒙</a>[J]. 李政涛.<a title="教育研究">教育研究</a>,<a class="year-issue">2025(09)</a><input class="exportparams" type="hidden" value="CJFDLAST2025!JYYJ202509004!1!0"><input id="JYYJ202509004" class="search-id" type="hidden"></li>
            <li><span class="number">[7] </span> <a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=7">我国人工智能教育政策的演进、问题与建议——基于2000—2025年政策文本的分析</a>[J]. 滕飞;孙英.<a title="教育科学研究">教育科学研究</a>,<a class="year-issue">2025(06)</a><input class="exportparams" type="hidden" value="CJFDLAST2025!JYKY202506006!1!0"><input id="JYKY202506006" class="search-id" type="hidden"></li>
            <li><span class="number">[8] </span> <a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=8">发展优先：地方人工智能治理政策话语中的政府角色定位与时空特征</a>[J]. 范梓腾;宁晶.<a title="电子政务">电子政务</a>,<a class="year-issue">2025(06)</a><input class="exportparams" type="hidden" value="CJFDLAST2025!DZZW202506005!1!0"><input id="DZZW202506005" class="search-id" type="hidden"></li>
            <li><span class="number">[9] </span> <a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=9">欧美国家人工智能治理话语的计算分析：主题特征与演化趋势</a>[J]. 李佐文;张一凡.<a title="外语学刊">外语学刊</a>,<a class="year-issue">2025(05)</a><input class="exportparams" type="hidden" value="CJFDLAST2025!OUTL202505002!1!0"><input id="OUTL202505002" class="search-id" type="hidden"></li>
            <li><span class="number">[10] </span> <a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=10">政策再生产的嬗变与超越：概念演进、过程模型与影响因素</a>[J]. 钱蕾;余思玉;龚宏龄.<a title="公共管理与政策评论">公共管理与政策评论</a>,<a class="year-issue">2025(02)</a><input class="exportparams" type="hidden" value="CJFDLAST2025!GGZC202502005!1!0"><input id="GGZC202502005" class="search-id" type="hidden"></li>
          </ul>
        </div>
        <div id="nxgp-kcms-data-ref-references-journal-w" class="quotation-journal-w dis-show" style="display: none" type="WWJDREF"></div>
      </div>
    `;
    doc.body.appendChild(divLit);

    // Simulate an in-flight CNKI WWJDREF HTML XHR with NO #rc1 element on page:
    const buffer = createNetTapBuffer();
    buffer.pushMessage({
      source: TAP_SOURCE,
      kind: 'REF_NET',
      phase: 'start',
      url: 'https://kns.cnki.net/nxgp/kcms/detail/frame/list.aspx?RefType=WWJDREF',
      payload: null,
    });

    setTimeout(() => {
      const wwjd = doc.getElementById('nxgp-kcms-data-ref-references-journal-w')!;
      wwjd.setAttribute('style', '');
      wwjd.classList.add('essayBox');
      wwjd.innerHTML = `
        <div class="dbTitle">国际期刊<b class="titleTotle">共<span name="pcount" id="pc_JOURNAL">17</span>条</b></div>
        <ul class="ebBd">
          <li><span class="number">[1] </span> <a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=w1">Bringing in horizontal strategic interactions: Blame avoidance and local governments' bandwagon strategy in prioritizing E-participation</a>[J]. Ziteng Fan;Yijia Jing;Shaowei Chen.Government Information Quarterly.2025</li>
          <li><span class="number">[2] </span> <a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=w2">Approaches to policy framing: deepening a conversation across perspectives</a>[J]. Dodge Jennifer;Metze Tamara.Policy Sciences.2024</li>
          <li><span class="number">[3] </span> <a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=w3">Emerging technology for economic competitiveness or societal challenges? Framing purpose in Artificial Intelligence policy</a>[J]. Ulnicane Inga.Global Public Policy and Governance.2022</li>
          <li><span class="number">[4] </span> <a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=w4">What explains governments interest in artificial intelligence? A signaling theory approach</a>[J]. Fatima Samar;Desouza Kevin C.;Denford James S.;Dawson Gregory S..Economic Analysis and Policy.2021</li>
          <li><span class="number">[5] </span> <a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=w5">Framing governance for a contested emerging technology:insights from AI policy</a>[J]. Ulnicane Inga;Knight William;Leach Tonii;Stahl Bernd Carsten;Wanjiku Winter Gladys.Policy and Society.2021</li>
          <li><span class="number">[6] </span> <a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=w6">Governance of artificial intelligence</a>[J]. Taeihagh Araz.Policy and Society.2021</li>
          <li><span class="number">[7] </span> <a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=w7">Steering the governance of artificial intelligence: national strategies in perspective</a>[J]. Radu Roxana.Policy and Society.2021</li>
          <li><span class="number">[8] </span> <a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=w8">Assessing the public policy-cycle framework in the age of artificial intelligence: From agenda-setting to policy evaluation</a>[J]. David Valle-Cruz;;J. Ignacio Criado;;Rodrigo Sandoval-Almazán;;Edgar A. Ruvalcaba-Gomez.Government Information Quarterly.2020</li>
          <li><span class="number">[9] </span> <a class="document-title" href="https://kns.cnki.net/kcms2/article/abstract?v=w9">Economic Policy for Artificial Intelligence</a>[J]. Ajay  Agrawal;Joshua  Gans;Avi  Goldfarb.Innovation Policy and the Economy.2019</li>
          <li><span class="number">[10] </span> Rethink government with AI.[J]. Margetts Helen;Dorobantu Cosmina.Nature,2019(7751)</li>
        </ul>
      `;
      buffer.pushMessage({
        source: TAP_SOURCE,
        kind: 'REF_NET',
        phase: 'end',
        url: 'https://kns.cnki.net/nxgp/kcms/detail/frame/list.aspx?RefType=WWJDREF',
        payload: null,
      });
    }, 90);

    const fakeWin = {
      location: { href: 'https://kns.cnki.net/kcms2/article/abstract?v=dom2&uniplatform=NZKPT' },
      scrollTo: vi.fn(),
      dispatchEvent: vi.fn(),
      scrollY: 0,
      getComputedStyle: window.getComputedStyle.bind(window),
    } as unknown as Window;

    const outcome = await harvestDetailPage({
      doc,
      win: fakeWin,
      buffer,
      apiQuietMs: 30,
      apiMaxWaitMs: 600,
    });

    expect(outcome.outcome).toBe('SUCCESS');
    if (outcome.outcome === 'SUCCESS') {
      expect(outcome.detail.references).toHaveLength(20);
      expect(outcome.detail.referenceTotalCount).toBe(36);
      // Verify English WWJDREF parsing quality (no .2025 leaked into source, initials & ;; authors clean!)
      const en1 = outcome.detail.references![10];
      expect(en1).toMatchObject({
        title: "Bringing in horizontal strategic interactions: Blame avoidance and local governments' bandwagon strategy in prioritizing E-participation",
        authors: ['Ziteng Fan', 'Yijia Jing', 'Shaowei Chen'],
        source: 'Government Information Quarterly',
        year: '2025',
        type: 'J',
      });
      const en4 = outcome.detail.references![13];
      expect(en4).toMatchObject({
        authors: ['Fatima Samar', 'Desouza Kevin C.', 'Denford James S.', 'Dawson Gregory S.'],
        source: 'Economic Analysis and Policy',
        year: '2021',
      });
      const en8 = outcome.detail.references![17];
      expect(en8).toMatchObject({
        authors: ['David Valle-Cruz', 'J. Ignacio Criado', 'Rodrigo Sandoval-Almazán', 'Edgar A. Ruvalcaba-Gomez'],
        source: 'Government Information Quarterly',
        year: '2020',
      });
      const en10 = outcome.detail.references![19];
      expect(en10).toMatchObject({
        title: 'Rethink government with AI',
        authors: ['Margetts Helen', 'Dorobantu Cosmina'],
        source: 'Nature',
        year: '2019',
        type: 'J',
      });
    }
  });

  it('Enhanced Mode: paginates Page 2 across BOTH 期刊 and 国际期刊 sub-sections inside #quoted-references', async () => {
    const doc = parseHtmlDoc(CNKI_DETAIL_JOURNAL_HTML);
    const divLit = doc.createElement('div');
    divLit.id = 'div-literatureRef';
    divLit.innerHTML = `
      <div id="quoted-refcountpart"><span id="rc1">(4)</span></div>
      <div id="quoted-references" data-id="references">
        <div id="nxgp-kcms-data-ref-references-journal" class="essayBox" type="CJFDREF">
          <div class="dbTitle">期刊<b class="titleTotle">共<span name="pcount">2</span>条</b></div>
          <ul class="ebBd">
            <li><span class="number">[1] </span> <a class="document-title" href="/kcms2/article/abstract?v=c1">中文第一页引文</a>[J]. 甲.<a title="电子政务">电子政务</a>,<a class="year-issue">2025(01)</a></li>
          </ul>
          <div class="pageBar"><span class="active">1</span><a href="javascript:;" data-page="2">2</a><a href="javascript:;" class="next">下一页</a></div>
        </div>
        <div id="nxgp-kcms-data-ref-references-journal-w" class="essayBox" type="WWJDREF">
          <div class="dbTitle">国际期刊<b class="titleTotle">共<span name="pcount">2</span>条</b></div>
          <ul class="ebBd">
            <li><span class="number">[1] </span> <a class="document-title" href="/kcms2/article/abstract?v=e1">English Page One Ref</a>[J]. Smith John.Policy Sciences.2024</li>
          </ul>
          <div class="pageBar"><span class="active">1</span><a href="javascript:;" data-page="2">2</a><a href="javascript:;" class="next">下一页</a></div>
        </div>
      </div>
    `;
    doc.body.appendChild(divLit);

    // Wire page-2 click handlers on BOTH sub-sections
    const cnNext = doc.querySelector<HTMLElement>('#nxgp-kcms-data-ref-references-journal a.next')!;
    cnNext.addEventListener('click', () => {
      const box = doc.getElementById('nxgp-kcms-data-ref-references-journal')!;
      box.querySelector('ul.ebBd')!.innerHTML = `
        <li><span class="number">[2] </span> <a class="document-title" href="/kcms2/article/abstract?v=c2">中文第二页引文</a>[J]. 乙.<a title="管理世界">管理世界</a>,<a class="year-issue">2024(03)</a></li>
      `;
      box.querySelector('.pageBar')!.innerHTML = `<a href="javascript:;" class="prev">上一页</a><span class="active">2</span>`;
    });

    const enNext = doc.querySelector<HTMLElement>('#nxgp-kcms-data-ref-references-journal-w a.next')!;
    enNext.addEventListener('click', () => {
      const box = doc.getElementById('nxgp-kcms-data-ref-references-journal-w')!;
      box.querySelector('ul.ebBd')!.innerHTML = `
        <li><span class="number">[2] </span> <a class="document-title" href="/kcms2/article/abstract?v=e2">English Page Two Ref</a>[J]. Doe Jane.Nature.2023</li>
      `;
      box.querySelector('.pageBar')!.innerHTML = `<a href="javascript:;" class="prev">上一页</a><span class="active">2</span>`;
    });

    const fakeWin = {
      location: { href: 'https://kns.cnki.net/kcms2/article/abstract?v=enh&uniplatform=NZKPT' },
      scrollTo: vi.fn(),
      dispatchEvent: vi.fn(),
      scrollY: 0,
      getComputedStyle: window.getComputedStyle.bind(window),
    } as unknown as Window;

    const outcome = await harvestDetailPage({
      doc,
      win: fakeWin,
      buffer: createNetTapBuffer(),
      paginateReferences: true,
      apiQuietMs: 25,
      apiMaxWaitMs: 300,
      pageIntervalMs: 15,
    });

    expect(outcome.outcome).toBe('SUCCESS');
    if (outcome.outcome === 'SUCCESS') {
      expect(outcome.detail.references).toHaveLength(4);
      expect(outcome.detail.references!.map((r) => r.title)).toEqual([
        '中文第一页引文',
        'English Page One Ref',
        '中文第二页引文',
        'English Page Two Ref',
      ]);
    }
  });

  it('Enhanced Mode: immediately returns CAPTCHA_REQUIRED when Page-2 click opens an in-page verification modal (while ignoring hidden captcha DOM)', async () => {
    const doc = parseHtmlDoc(CNKI_DETAIL_JOURNAL_HTML);
    const divLit = doc.createElement('div');
    divLit.id = 'div-literatureRef';
    divLit.innerHTML = `
      <div id="quoted-refcountpart"><span id="rc1">(12)</span></div>
      <div id="quoted-references" data-id="references">
        <div id="nxgp-kcms-data-ref-references-journal" class="essayBox" type="CJFDREF">
          <div class="dbTitle">期刊<b class="titleTotle">共<span name="pcount">12</span>条</b></div>
          <ul class="ebBd">
            <li><span class="number">[1] </span> <a class="document-title" href="/kcms2/article/abstract?v=c1">中文第一页引文</a>[J]. 甲.<a title="电子政务">电子政务</a>,<a class="year-issue">2025(01)</a></li>
          </ul>
          <div class="pageBar"><span class="active">1</span><a href="javascript:;" class="next">下一页</a></div>
        </div>
      </div>
      <!-- Hidden captcha template present on normal pages MUST NOT false-trigger -->
      <div class="verifybox" style="display: none">请完成安全验证，向右滑动完成拼图</div>
    `;
    doc.body.appendChild(divLit);

    // Verify hidden captcha modal does NOT trigger before clicking Page 2
    expect(
      detectPageAnomaly(
        doc,
        'https://kns.cnki.net/kcms2/article/abstract?v=modal_test&uniplatform=NZKPT',
        window,
      ),
    ).toBe('OK');

    // Clicking Page 2 makes the in-page slider captcha modal VISIBLE (URL stays unchanged!)
    const cnNext = doc.querySelector<HTMLElement>('#nxgp-kcms-data-ref-references-journal a.next')!;
    cnNext.addEventListener('click', () => {
      const modal = doc.querySelector<HTMLElement>('.verifybox')!;
      modal.setAttribute('style', 'display: block');
    });

    const fakeWin = {
      location: { href: 'https://kns.cnki.net/kcms2/article/abstract?v=modal_test&uniplatform=NZKPT' },
      scrollTo: vi.fn(),
      dispatchEvent: vi.fn(),
      scrollY: 0,
      getComputedStyle: window.getComputedStyle.bind(window),
    } as unknown as Window;

    const outcome = await harvestDetailPage({
      doc,
      win: fakeWin,
      buffer: createNetTapBuffer(),
      paginateReferences: true,
      apiQuietMs: 20,
      apiMaxWaitMs: 300,
      pageIntervalMs: 15,
    });

    expect(outcome).toEqual({
      outcome: 'CAPTCHA_REQUIRED',
      currentUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=modal_test&uniplatform=NZKPT',
    });
  });

  it('PDF Download Trigger: clicks #pdfDown strictly, returns NO_PDF when only CAJ exists, and catches CAPTCHA modal on click', async () => {
    // 1. Page with both CAJ and PDF -> strictly picks PDF button
    const pdfDoc = parseHtmlDoc(`
      <html><head><title>测试PDF下载 - 中国知网</title></head><body>
        <input type="hidden" id="paramfilename" value="DZZW202509001" />
        <input type="hidden" id="paramdbcode" value="CJFD" />
        <input type="hidden" id="paramdbname" value="CJFDLAST2025" />
        <div class="wx-tit"><h1>测试PDF下载论文</h1></div>
        <div class="operate-btn">
          <a id="cajDown" href="https://kns.cnki.net/download?type=caj">CAJ下载</a>
          <a id="pdfDown" href="https://kns.cnki.net/download?type=pdf">PDF下载</a>
        </div>
      </body></html>
    `);
    let pdfClicked = false;
    let cajClicked = false;
    pdfDoc.getElementById('pdfDown')!.addEventListener('click', () => {
      pdfClicked = true;
    });
    pdfDoc.getElementById('cajDown')!.addEventListener('click', () => {
      cajClicked = true;
    });

    const fakeWin = {
      location: { href: 'https://kns.cnki.net/kcms2/article/abstract?v=pdf1' },
      getComputedStyle: window.getComputedStyle.bind(window),
    } as unknown as Window;

    expect(findPdfDownloadButton(pdfDoc, fakeWin)?.id).toBe('pdfDown');
    const res1 = await triggerPdfDownloadOnPage({
      doc: pdfDoc,
      win: fakeWin,
      postClickCheckMs: 10,
      pollIntervalMs: 10,
    });
    expect(pdfClicked).toBe(true);
    expect(cajClicked).toBe(false);
    expect(res1.outcome).toBe('CLICKED');
    if (res1.outcome === 'CLICKED') {
      expect(res1.meta).toMatchObject({
        title: '测试PDF下载论文',
        cnkiFilename: 'DZZW202509001',
        cnkiDbcode: 'CJFD',
        cnkiDbname: 'CJFDLAST2025',
      });
    }

    // 2. CAJ-only page (no PDF button) -> MUST return NO_PDF and NEVER click CAJ
    const cajOnlyDoc = parseHtmlDoc(`
      <html><head><title>仅CAJ论文 - 中国知网</title></head><body>
        <input type="hidden" id="paramfilename" value="OLD199801001" />
        <input type="hidden" id="paramdbcode" value="CJFD" />
        <div class="wx-tit"><h1>仅CAJ论文</h1></div>
        <div class="operate-btn">
          <a id="cajDown" href="https://kns.cnki.net/download?type=caj">CAJ下载</a>
          <a id="onlineRead" href="#">在线阅读</a>
        </div>
      </body></html>
    `);
    let cajOnlyClicked = false;
    cajOnlyDoc.getElementById('cajDown')!.addEventListener('click', () => {
      cajOnlyClicked = true;
    });
    const res2 = await triggerPdfDownloadOnPage({
      doc: cajOnlyDoc,
      win: fakeWin,
      autoLoginTimeoutMs: 40,
      pollIntervalMs: 10,
      postClickCheckMs: 10,
    });
    expect(cajOnlyClicked).toBe(false);
    expect(res2.outcome).toBe('NO_PDF');
  });
});
