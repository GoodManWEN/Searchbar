import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildCitationGraph, exportPapersAs } from '../src/exporters/export';
import {
  decodeFileBuffer,
  importExternalFiles,
  parseExternalText,
} from '../src/importers';
import { parseTitleListTxt } from '../src/importers/title-list';
import {
  buildUid,
  cleanTitleDisplay,
  editDistance,
  getPaperSlotSummary,
  matchTitle,
  needsFetch,
  normalizeTitle,
  recomputeRecordStatus,
} from '../src/shared/normalize';
import type {
  CheckedRowSummary,
  HarvestedDetailPayload,
  PaperRecord,
} from '../src/shared/types';
import {
  applyHarvestFailure,
  applyHarvestSuccess,
  clearDownloadTasks,
  clearPapers,
  deleteDownloadTask,
  deletePaper,
  enqueueDownloadTitles,
  exportTitleIndexBackup,
  getNextPendingDownloadTask,
  getNextPendingPaper,
  getQueueStats,
  getTitleIndexCount,
  importTitleIndexBackupText,
  listAllPapers,
  listAllTitleIndex,
  listDownloadTasks,
  lookupTitleIndex,
  markPaperFetching,
  mergeImportedPapers,
  queryKnownStatuses,
  recomputeAllStatuses,
  removePendingIfPureCheckbox,
  resetDatabaseForTest,
  resetStuckFetchingToPending,
  retryFailedDownloadTasks,
  retryFailedPapers,
  updateDownloadTaskResult,
  upsertCheckedSummaries,
} from '../src/storage/db';

function toUtf8Buffer(text: string, withBom = false): ArrayBuffer {
  const encoded = new TextEncoder().encode(text);
  if (!withBom) {
    return encoded.buffer.slice(
      encoded.byteOffset,
      encoded.byteOffset + encoded.byteLength,
    );
  }
  const out = new Uint8Array(3 + encoded.length);
  out[0] = 0xef;
  out[1] = 0xbb;
  out[2] = 0xbf;
  out.set(encoded, 3);
  return out.buffer;
}

/**
 * Helper to mix ASCII strings and explicit GB18030 byte arrays into a real GB18030 ArrayBuffer.
 */
function buildGb18030Buffer(parts: Array<string | number[]>): ArrayBuffer {
  const bytes: number[] = [];
  for (const part of parts) {
    if (typeof part === 'string') {
      for (let i = 0; i < part.length; i += 1) {
        bytes.push(part.charCodeAt(i));
      }
    } else {
      bytes.push(...part);
    }
  }
  return new Uint8Array(bytes).buffer;
}

// Verified GB2312/GB18030 byte pairs for Chinese words
const GB_ZHONG_WEN = [0xd6, 0xd0, 0xce, 0xc4]; // 中文
const GB_ZHI_WANG = [0xd6, 0xaa, 0xcd, 0xf8]; // 知网
const GB_ZHAI_YAO = [0xd5, 0xaa, 0xd2, 0xaa]; // 摘要
const GB_ZHANG_SAN = [0xd5, 0xc5, 0xc8, 0xfd]; // 张三
const GB_LI_SI = [0xc0, 0xee, 0xcb, 0xc4]; // 李四
const GB_SHEN_DU_XUE_XI = [0xc9, 0xee, 0xb6, 0xc8, 0xd1, 0xa7, 0xcf, 0xb0]; // 深度学习
const GB_ZHENG = [0xd5, 0xfd]; // 正
const GB_YAN_JIU = [0xd1, 0xd0, 0xbe, 0xbf]; // 研究

function makePaperRecord(overrides: Partial<PaperRecord> = {}): PaperRecord {
  const title = overrides.title ?? '默认测试论文';
  const normKey = overrides.normKey ?? normalizeTitle(title);
  const cnkiFilename = overrides.cnkiFilename ?? '';
  return {
    uid: overrides.uid ?? buildUid(cnkiFilename || undefined, normKey),
    normKey,
    cnkiFilename,
    cnkiDbname: '',
    cnkiDbcode: '',
    cnkiExportId: '',
    detailUrl: '',
    itemType: 'Journal Article',
    title,
    authors: ['张三'],
    year: '2024',
    publishDate: '2024-01-01',
    source: '计算机学报',
    volume: '47',
    issue: '1',
    pages: '1-10',
    doi: '',
    issn: '',
    fund: '',
    abstract: '这是一段完整摘要。',
    keywords: ['深度学习'],
    citationCount: '10',
    downloadCount: '100',
    references: null,
    status: 'pending',
    dataSources: ['external_import'],
    retryCount: 0,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe('DataEngine Core', () => {
  beforeEach(async () => {
    await resetDatabaseForTest();
  });

  // =========================================================================
  // 1. Cross-source title normalization & merge + primary key upgrade
  // =========================================================================
  describe('1. Cross-source title normalization, alignment & non-destructive merge', () => {
    it('normalizes CNKI badges, sup/sub HTML tags, full-width ASCII, punctuation, and whitespace', () => {
      expect(
        cleanTitleDisplay('  基于  深度学习的检索研究   网络首发  增强出版 '),
      ).toBe('基于 深度学习的检索研究');
      expect(cleanTitleDisplay('碳中和路径分析[优先出版] 免费')).toBe(
        '碳中和路径分析',
      );

      const t1 = '基于ＡＩ（２０２４）：CO<sub>2</sub>捕集技术<sup>*</sup>——综述！ 网络首发';
      const t2 = '基于 AI(2024): CO2捕集技术 综述';
      expect(normalizeTitle(t1)).toBe(normalizeTitle(t2));
      expect(normalizeTitle(t1)).toBe('基于ai2024co2捕集技术综述');

      expect(buildUid('jsjx202401001', 'abc')).toBe('cnki:JSJX202401001');
      expect(buildUid('  ', 'abc')).toBe('norm:abc');
    });

    it('aligns external_import with cnki_checkbox by normalized title, upgrades norm: uid to cnki:, and preserves priority', async () => {
      // First: external import without cnkiFilename (creates norm:... uid)
      const importRes = await mergeImportedPapers(
        [
          {
            title: '基于ＡＩ（２０２４）：CO2捕集技术综述',
            authors: ['张三', '李四'],
            year: '2024',
            source: '计算机学报',
            doi: 'https://doi.org/10.11897/SP.J.1016.2024.0001',
            abstract: '来自外部导入的完整高质量摘要',
            keywords: ['人工智能', 'CO2捕集'],
          },
        ],
        'full',
      );
      expect(importRes).toEqual({
        merged: 0,
        inserted: 1,
        skippedDone: 0,
        ignoredUnmatched: 0,
      });

      const beforeList = await listAllPapers();
      expect(beforeList).toHaveLength(1);
      expect(beforeList[0].uid).toBe('norm:基于ai2024co2捕集技术综述');
      expect(beforeList[0].doi).toBe('10.11897/sp.j.1016.2024.0001');

      // Second: CNKI search page checkbox row with different punctuation, <sub> tag, badge, and cnkiFilename
      const checkedRow: CheckedRowSummary = {
        title: '基于 AI(2024): CO<sub>2</sub>捕集技术综述 网络首发',
        detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?filename=JSJX202401001',
        cnkiExportId: 'CJFQ202401001',
        cnkiFilename: 'JSJX202401001',
        cnkiDbname: 'CJFD2024',
        cnkiDbcode: 'CJFQ',
        authors: ['张三'], // lower-priority source should NOT overwrite richer external_import authors
        source: '计算机学报(网络版)',
        year: '2024',
        publishDate: '2024-02-10',
        citationCount: '42',
        downloadCount: '1280',
      };

      const stats = await upsertCheckedSummaries([checkedRow], 'full');
      expect(stats.total).toBe(1);

      const afterList = await listAllPapers();
      expect(afterList).toHaveLength(1);
      const merged = afterList[0];

      // Seamless PK upgrade: norm:... -> cnki:JSJX202401001
      expect(merged.uid).toBe('cnki:JSJX202401001');
      expect(merged.cnkiFilename).toBe('JSJX202401001');
      expect(merged.detailUrl).toContain('JSJX202401001');
      expect(merged.citationCount).toBe('42');
      expect(merged.downloadCount).toBe('1280');

      // Higher-priority external_import fields preserved over cnki_checkbox
      expect(merged.abstract).toBe('来自外部导入的完整高质量摘要');
      expect(merged.authors).toEqual(['张三', '李四']);
      expect(merged.source).toBe('计算机学报');
      expect(merged.keywords).toEqual(['人工智能', 'CO2捕集']);
      expect(merged.dataSources).toEqual(['external_import', 'cnki_checkbox']);

      // Query known statuses via rowId
      const badges = await queryKnownStatuses([
        {
          rowId: 'row-1',
          cnkiFilename: 'JSJX202401001',
          title: checkedRow.title,
        },
        {
          rowId: 'row-2',
          cnkiFilename: '',
          title: '不存在的文献',
        },
      ]);
      expect(badges['row-1']).toEqual({
        uid: 'cnki:JSJX202401001',
        status: 'partial',
        refCount: null,
      });
      expect(badges['row-2']).toBeUndefined();
    });

    it('aligns records by lowercase DOI even when titles differ, and allows cnki_detail to override lower sources', async () => {
      await mergeImportedPapers(
        [
          {
            title: 'Title Variant A',
            doi: '10.1000/XYZ.2024.01',
            abstract: 'Short abstract',
            fund: '国家自然科学基金',
          },
        ],
        'full',
      );

      // Merge via DOI with uppercase prefix
      const res = await mergeImportedPapers(
        [
          {
            title: 'Title Variant B',
            doi: 'DOI: 10.1000/xyz.2024.01',
            keywords: ['KW1', 'KW2'],
          },
        ],
        'full',
      );
      expect(res.merged).toBe(1);
      expect(res.inserted).toBe(0);

      const [paper] = await listAllPapers();
      expect(paper.title).toBe('Title Variant A');
      expect(paper.keywords).toEqual(['KW1', 'KW2']);

      // Now cnki_detail harvests it and upgrades non-empty fields without wiping fund
      const detail: HarvestedDetailPayload = {
        detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?filename=DOI001',
        cnkiFilename: 'DOI001',
        cnkiDbname: 'CJFD2024',
        cnkiDbcode: 'CJFQ',
        cnkiExportId: 'EXP001',
        itemType: 'Journal Article',
        title: 'Official CNKI Title',
        authors: ['作者甲'],
        year: '2024',
        publishDate: '2024-05-01',
        source: '软件学报',
        volume: '35',
        issue: '5',
        pages: '1-15',
        doi: '10.1000/xyz.2024.01',
        issn: '1000-9825',
        fund: '', // empty on detail page -> must NOT wipe existing fund!
        abstract: 'CNKI 详情页完整摘要',
        keywords: ['图神经网络'],
        citationCount: '15',
        references: [
          {
            refIndex: 1,
            title: '引文A',
            authors: ['李四'],
            source: '计算机研究与发展',
            year: '2021',
          },
        ],
      };

      const updated = await applyHarvestSuccess(paper.uid, detail, 'full');
      expect(updated.uid).toBe('cnki:DOI001');
      expect(updated.title).toBe('Official CNKI Title');
      expect(updated.abstract).toBe('CNKI 详情页完整摘要');
      expect(updated.fund).toBe('国家自然科学基金');
      expect(updated.references).toHaveLength(1);
      expect(updated.status).toBe('done');
    });
  });

  // =========================================================================
  // 2. full vs tka_only status recomputation & auto-skip
  // =========================================================================
  describe('2. full vs tka_only status recomputation & auto-skip', () => {
    it('auto-skips TKA-complete imports in tka_only mode and flips back to pending when switching to full mode', async () => {
      const importSummary = await mergeImportedPapers(
        [
          {
            title: '基于知识图谱的科技文献检索方法研究',
            abstract: '这段摘要在 tka_only 模式下已经足够完备。',
            keywords: ['检索'],
          },
          {
            title: '面向边缘计算的低延迟推理加速框架',
            abstract: '',
          },
        ],
        'tka_only',
      );

      expect(importSummary).toEqual({
        merged: 0,
        inserted: 2,
        skippedDone: 1,
        ignoredUnmatched: 0,
      });

      const statsTka = await getQueueStats();
      expect(statsTka).toEqual({
        total: 2,
        pending: 1,
        partial: 0,
        fetching: 0,
        done: 1,
        failed: 0,
      });

      const nextInTka = await getNextPendingPaper('tka_only');
      expect(nextInTka?.title).toBe('面向边缘计算的低延迟推理加速框架');

      // Switch to 'full' mode -> the paper with abstract+keywords but references: null flips to 'partial'
      const statsFull = await recomputeAllStatuses('full');
      expect(statsFull).toEqual({
        total: 2,
        pending: 1,
        partial: 1,
        fetching: 0,
        done: 0,
        failed: 0,
      });

      const nextInFull = await getNextPendingPaper('full');
      expect(nextInFull?.title).toBe('基于知识图谱的科技文献检索方法研究');

      // Switch back to 'tka_only' -> flips back to 'done'
      const statsTkaAgain = await recomputeAllStatuses('tka_only');
      expect(statsTkaAgain.done).toBe(1);
      expect(statsTkaAgain.pending).toBe(1);
    });

    it('preserves fetching/failed status during recomputation when fetch is still needed, and supports retry & stuck reset', async () => {
      await mergeImportedPapers(
        [{ title: '待抓论文1' }, { title: '待抓论文2' }],
        'full',
      );
      const papers = await listAllPapers();
      const [p1, p2] = papers.sort((a, b) => a.createdAt - b.createdAt);

      await markPaperFetching(p1.uid);
      await applyHarvestFailure(p2.uid, '网络超时');

      const statsBefore = await recomputeAllStatuses('full');
      expect(statsBefore).toEqual({
        total: 2,
        pending: 0,
        partial: 0,
        fetching: 1,
        done: 0,
        failed: 1,
      });

      const stuckReset = await resetStuckFetchingToPending();
      expect(stuckReset).toBe(1);

      const retried = await retryFailedPapers('full');
      expect(retried).toBe(1);

      const statsAfter = await getQueueStats();
      expect(statsAfter.pending).toBe(2);
      expect(statsAfter.failed).toBe(0);
      expect(statsAfter.fetching).toBe(0);

      const refreshed = await listAllPapers();
      const p2After = refreshed.find((r) => r.uid === p2.uid)!;
      expect(p2After.retryCount).toBe(1);
      expect(p2After.errorMsg).toBeUndefined();
    });
  });

  // =========================================================================
  // 3. references: [] vs null no-refetch guarantee
  // =========================================================================
  describe('3. references: [] vs null no-refetch guarantee', () => {
    it('distinguishes references: null (needs fetch) from references: [] (confirmed 0 refs, never refetch)', async () => {
      const recNull = makePaperRecord({
        title: '未抓引文论文',
        abstract: '有摘要',
        references: null,
        status: 'pending',
      });
      const recEmpty = makePaperRecord({
        title: '确认零引文论文',
        abstract: '有摘要',
        references: [],
        status: 'pending',
      });

      expect(needsFetch(recNull, 'full')).toBe(true);
      expect(needsFetch(recEmpty, 'full')).toBe(false);
      expect(recomputeRecordStatus(recEmpty, 'full').status).toBe('done');

      // Simulate crawling a CNKI detail page that has genuinely 0 references AND empty abstract
      await upsertCheckedSummaries(
        [
          {
            title: '期刊卷首语无摘要零引文',
            detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?filename=ZERO001',
            cnkiExportId: '',
            cnkiFilename: 'ZERO001',
            cnkiDbname: 'CJFD2024',
            cnkiDbcode: 'CJFQ',
            authors: ['编辑部'],
            source: '情报学报',
            year: '2024',
            publishDate: '2024-01-01',
            citationCount: '0',
            downloadCount: '50',
          },
        ],
        'full',
      );

      const pending = await getNextPendingPaper('full');
      expect(pending?.uid).toBe('cnki:ZERO001');
      expect(pending?.references).toBeNull();

      await markPaperFetching(pending!.uid);
      const harvested = await applyHarvestSuccess(
        pending!.uid,
        {
          detailUrl: pending!.detailUrl,
          cnkiFilename: 'ZERO001',
          cnkiDbname: 'CJFD2024',
          cnkiDbcode: 'CJFQ',
          cnkiExportId: '',
          itemType: 'Journal Article',
          title: '期刊卷首语无摘要零引文',
          authors: ['编辑部'],
          year: '2024',
          publishDate: '2024-01-01',
          source: '情报学报',
          volume: '43',
          issue: '1',
          pages: '1',
          doi: '',
          issn: '',
          fund: '',
          abstract: '', // genuinely empty on CNKI detail page
          keywords: [],
          citationCount: '0',
          references: [], // confirmed 0 references
          referenceTotalCount: 0,
        },
        'full',
      );

      expect(harvested.references).toEqual([]);
      expect(harvested.status).toBe('done');
      expect(harvested.dataSources).toContain('cnki_detail');
      expect(needsFetch(harvested, 'full')).toBe(false);

      // Recomputing statuses must NEVER put it back into pending
      const statsAfterRecompute = await recomputeAllStatuses('full');
      expect(statsAfterRecompute.done).toBe(1);
      expect(statsAfterRecompute.pending).toBe(0);
      expect(await getNextPendingPaper('full')).toBeNull();

      // Re-importing EndNote metadata (references: undefined) must NOT overwrite [] back to null
      await mergeImportedPapers(
        [
          {
            title: '期刊卷首语无摘要零引文',
            doi: '10.3772/j.zero.001',
          },
        ],
        'full',
      );
      const [afterReimport] = await listAllPapers();
      expect(afterReimport.references).toEqual([]);
      expect(afterReimport.status).toBe('done');
      expect(afterReimport.doi).toBe('10.3772/j.zero.001');
    });
  });

  // =========================================================================
  // 4. Non-destructive removePendingIfPureCheckbox
  // =========================================================================
  describe('4. Non-destructive removePendingIfPureCheckbox', () => {
    it('deletes ONLY pending pure-checkbox records and preserves merged, external, done, fetching, and failed records', async () => {
      // 1. Pure checkbox pending -> SHOULD DELETE
      await upsertCheckedSummaries(
        [
          {
            title: '纯勾选待抓文献',
            detailUrl: 'https://kns.cnki.net/a',
            cnkiExportId: '',
            cnkiFilename: 'PURE001',
            cnkiDbname: 'CJFD2024',
            cnkiDbcode: 'CJFQ',
            authors: ['张三'],
            source: '期刊A',
            year: '2024',
            publishDate: '',
            citationCount: '1',
            downloadCount: '10',
          },
        ],
        'full',
      );

      // 2. Merged (external_import + cnki_checkbox) pending -> MUST PRESERVE
      await mergeImportedPapers(
        [{ title: '混合来源待抓文献', abstract: '摘要已导入' }],
        'full',
      );
      await upsertCheckedSummaries(
        [
          {
            title: '混合来源待抓文献',
            detailUrl: 'https://kns.cnki.net/b',
            cnkiExportId: '',
            cnkiFilename: 'MIXED001',
            cnkiDbname: 'CJFD2024',
            cnkiDbcode: 'CJFQ',
            authors: ['李四'],
            source: '期刊B',
            year: '2024',
            publishDate: '',
            citationCount: '2',
            downloadCount: '20',
          },
        ],
        'full',
      );

      // 3. Done record (cnki_checkbox + cnki_detail) -> MUST PRESERVE
      await upsertCheckedSummaries(
        [
          {
            title: '已完成抓取文献',
            detailUrl: 'https://kns.cnki.net/c',
            cnkiExportId: '',
            cnkiFilename: 'DONE001',
            cnkiDbname: 'CJFD2024',
            cnkiDbcode: 'CJFQ',
            authors: ['王五'],
            source: '期刊C',
            year: '2024',
            publishDate: '',
            citationCount: '3',
            downloadCount: '30',
          },
        ],
        'full',
      );
      await applyHarvestSuccess(
        'cnki:DONE001',
        {
          detailUrl: 'https://kns.cnki.net/c',
          cnkiFilename: 'DONE001',
          cnkiDbname: 'CJFD2024',
          cnkiDbcode: 'CJFQ',
          cnkiExportId: '',
          itemType: 'Journal Article',
          title: '已完成抓取文献',
          authors: ['王五'],
          year: '2024',
          publishDate: '',
          source: '期刊C',
          volume: '',
          issue: '',
          pages: '',
          doi: '',
          issn: '',
          fund: '',
          abstract: '已完成摘要',
          keywords: [],
          citationCount: '3',
          references: [],
        },
        'full',
      );

      // 4. Failed pure checkbox record -> MUST PRESERVE
      await upsertCheckedSummaries(
        [
          {
            title: '失败状态勾选文献',
            detailUrl: 'https://kns.cnki.net/d',
            cnkiExportId: '',
            cnkiFilename: 'FAIL001',
            cnkiDbname: 'CJFD2024',
            cnkiDbcode: 'CJFQ',
            authors: ['赵六'],
            source: '期刊D',
            year: '2024',
            publishDate: '',
            citationCount: '0',
            downloadCount: '5',
          },
        ],
        'full',
      );
      await applyHarvestFailure('cnki:FAIL001', '验证码拦截');

      // Execute uncheck removals
      expect(await removePendingIfPureCheckbox('PURE001', '纯勾选待抓文献')).toBe(
        true,
      );
      expect(await removePendingIfPureCheckbox('MIXED001', '混合来源待抓文献')).toBe(
        false,
      );
      expect(await removePendingIfPureCheckbox('DONE001', '已完成抓取文献')).toBe(
        false,
      );
      expect(await removePendingIfPureCheckbox('FAIL001', '失败状态勾选文献')).toBe(
        false,
      );
      expect(await removePendingIfPureCheckbox('NONEXIST', '不存在')).toBe(false);

      const remainingUids = (await listAllPapers()).map((p) => p.uid).sort();
      expect(remainingUids).toEqual([
        'cnki:DONE001',
        'cnki:FAIL001',
        'cnki:MIXED001',
      ]);

      // Verify clearPapers('done') and deletePaper
      expect(await clearPapers('done')).toBe(1);
      expect((await listAllPapers()).map((p) => p.uid).sort()).toEqual([
        'cnki:FAIL001',
        'cnki:MIXED001',
      ]);

      await deletePaper('cnki:FAIL001');
      expect((await listAllPapers()).map((p) => p.uid)).toEqual([
        'cnki:MIXED001',
      ]);

      expect(await clearPapers('all')).toBe(1);
      expect(await listAllPapers()).toHaveLength(0);
    });
  });

  // =========================================================================
  // 5. GB18030 & UTF-8 BOM decoding of CNKI EndNote / NoteExpress & RIS + CR
  // =========================================================================
  describe('5. GB18030 & UTF-8 BOM decoding and CNKI EndNote / NoteExpress / RIS / JSON importers', () => {
    it('decodes GB18030 CNKI EndNote buffer (continuation lines, %K no-space, packed %A/%K, <正> abstract)', async () => {
      // Build authentic GB18030 byte stream (invalid UTF-8 -> forces GB18030 fallback)
      const gbBuffer = buildGb18030Buffer([
        '%0 Journal Article\r\n',
        '%T ',
        GB_SHEN_DU_XUE_XI,
        GB_YAN_JIU,
        '\r\n',
        '%A ',
        GB_ZHANG_SAN,
        ';',
        GB_LI_SI,
        '\r\n',
        '%D 2024\r\n',
        '%J ',
        GB_ZHI_WANG,
        GB_ZHONG_WEN,
        '\r\n',
        '%V 47\r\n',
        '%N 2\r\n',
        '%P 10-20\r\n',
        '%K', // deliberately NO space after %K
        GB_SHEN_DU_XUE_XI,
        ';',
        GB_ZHI_WANG,
        '\r\n',
        '%X \t<',
        GB_ZHENG,
        '>',
        GB_ZHAI_YAO,
        '\r\n',
        GB_YAN_JIU, // continuation line without %
        '\r\n',
        '%O 10.1234/cnki.gb18030.2024\r\n',
        '%W CNKI\r\n',
      ]);

      const decoded = decodeFileBuffer(gbBuffer);
      expect(decoded).toContain('深度学习研究');
      expect(decoded).toContain('张三;李四');

      const summary = await importExternalFiles(
        [{ name: 'cnki-gb18030.txt', buffer: gbBuffer }],
        'full',
      );
      expect(summary.totalParsed).toBe(1);
      expect(summary.inserted).toBe(1);
      expect(summary.adaptersUsed).toEqual(['cnki-endnote']);
      expect(summary.errors).toEqual([]);

      const [paper] = await listAllPapers();
      expect(paper.title).toBe('深度学习研究');
      expect(paper.authors).toEqual(['张三', '李四']);
      expect(paper.source).toBe('知网中文');
      expect(paper.keywords).toEqual(['深度学习', '知网']);
      expect(paper.abstract).toBe('摘要研究'); // \t & <正> stripped, continuation joined
      expect(paper.doi).toBe('10.1234/cnki.gb18030.2024');
      expect(paper.references).toBeNull();
    });

    it('decodes UTF-8 BOM NoteExpress and RIS files with CR & N1 References blocks', async () => {
      const noteExpressText = [
        '{Reference Type}: Journal Article',
        '{Title}: 知识图谱增强检索方法 网络首发',
        '{Author}: 张三；李四, 王五',
        '{Year}: 2023',
        '{Journal}: 情报学报',
        '{Volume}: 42',
        '{Issue}: 6',
        '{Pages}: 601-615',
        '{Keywords}: 知识图谱; 信息检索；大语言模型',
        '{Abstract}: \t<正>本文提出了知识图谱增强检索框架，',
        '有效提升了召回率。',
        '{DOI}: 10.3772/j.issn.1000-0135.2023.06.001',
      ].join('\r\n');

      const risText = [
        'TY  - JOUR',
        'TI  - 大语言模型引文网络分析综述',
        'AU  - 王小明',
        'AU  - 陈小红',
        'PY  - 2024',
        'JF  - 计算机研究与发展',
        'VL  - 61',
        'IS  - 4',
        'SP  - 800',
        'EP  - 820',
        'KW  - 大语言模型;引文网络',
        'AB  - 本文系统梳理了大语言模型在引文网络分析中的应用。',
        'DO  - 10.7544/issn1000-1239.2024001',
        'CR  - [1] 张三, 李四. 深度学习综述[J]. 计算机学报, 2020, 43(1): 1-20.',
        'CR  - [2] Vaswani A, Shazeer N. Attention is all you need. NeurIPS, 2017.',
        'ER  - ',
        '',
        'TY  - JOUR',
        'T1  - 仅含N1引文块的论文',
        'A1  - 周七',
        'Y1  - 2023/08/15/',
        'T2  - 软件学报',
        'N2  - 带有N1 References引文块。',
        'N1  - References:',
        '[1] 李四. 图神经网络方法[J]. 软件学报, 2021.',
        'ER  - ',
        '',
        'TY  - JOUR',
        'TI  - 无引文标签的RIS论文',
        'AU  - 吴八',
        'PY  - 2022',
        'JO  - 自动化学报',
        'AB  - 没有CR也没有N1引文标签。',
        'ER  - ',
      ].join('\n');

      const summary = await importExternalFiles(
        [
          {
            name: 'noteexpress-bom.net',
            buffer: toUtf8Buffer(noteExpressText, true),
          },
          {
            name: 'scopus-refs.ris',
            buffer: toUtf8Buffer(risText, true),
          },
        ],
        'full',
      );

      expect(summary.totalParsed).toBe(4);
      expect(summary.inserted).toBe(4);
      // Only the 2 RIS papers with BOTH abstract and references are skippedDone in 'full' mode
      expect(summary.skippedDone).toBe(2);
      expect(summary.adaptersUsed).toEqual(['cnki-noteexpress', 'ris']);
      expect(summary.errors).toEqual([]);

      const all = await listAllPapers();
      const nePaper = all.find((p) => p.title === '知识图谱增强检索方法')!;
      expect(nePaper.authors).toEqual(['张三', '李四', '王五']);
      expect(nePaper.keywords).toEqual(['知识图谱', '信息检索', '大语言模型']);
      expect(nePaper.abstract).toBe('本文提出了知识图谱增强检索框架，有效提升了召回率。');
      expect(nePaper.references).toBeNull();
      expect(nePaper.status).toBe('partial');

      const risCrPaper = all.find((p) => p.title === '大语言模型引文网络分析综述')!;
      expect(risCrPaper.pages).toBe('800-820');
      expect(risCrPaper.status).toBe('done');
      expect(risCrPaper.references).toHaveLength(2);
      expect(risCrPaper.references![0]).toMatchObject({
        refIndex: 1,
        title: '深度学习综述',
        authors: ['张三', '李四'],
        source: '计算机学报',
        year: '2020',
        type: 'J',
      });
      expect(risCrPaper.references![1]).toMatchObject({
        refIndex: 2,
        title: 'Attention is all you need',
        source: 'NeurIPS',
        year: '2017',
      });

      const risN1Paper = all.find((p) => p.title === '仅含N1引文块的论文')!;
      expect(risN1Paper.year).toBe('2023');
      expect(risN1Paper.publishDate).toBe('2023-08-15');
      expect(risN1Paper.status).toBe('done');
      expect(risN1Paper.references).toHaveLength(1);
      expect(risN1Paper.references![0].title).toBe('图神经网络方法');

      const risNoRefPaper = all.find((p) => p.title === '无引文标签的RIS论文')!;
      expect(risNoRefPaper.references).toBeNull();
      expect(risNoRefPaper.status).toBe('partial');
    });

    it('parses JSON array, { papers } wrapper, and JSONL backups while preserving references: [] vs null', () => {
      const arrayJson = JSON.stringify([
        makePaperRecord({
          title: '零引文备份',
          abstract: '有摘要',
          references: [],
        }),
        makePaperRecord({
          title: '未抓引文备份',
          abstract: '有摘要',
          references: null,
        }),
      ]);
      const parsedArr = parseExternalText(arrayJson, 'backup.json');
      expect(parsedArr.adapter?.id).toBe('json-backup');
      expect(parsedArr.items).toHaveLength(2);
      expect(parsedArr.items[0].references).toEqual([]);
      expect(parsedArr.items[1].references).toBeUndefined();

      const wrapped = JSON.stringify({
        papers: [{ title: '包装格式文献', year: '2024' }],
      });
      expect(parseExternalText(wrapped, 'wrapped.json').items).toHaveLength(1);

      const jsonl = [
        JSON.stringify({ title: '行式文献1', year: '2023' }),
        JSON.stringify({ title: '行式文献2', year: '2024', references: [] }),
      ].join('\n');
      const parsedJsonl = parseExternalText(jsonl, 'dump.jsonl');
      expect(parsedJsonl.adapter?.id).toBe('json-backup');
      expect(parsedJsonl.items).toHaveLength(2);
      expect(parsedJsonl.items[1].references).toEqual([]);
    });
  });

  // =========================================================================
  // 6. Citation graph topCitedReferences in-degree sorting & exports
  // =========================================================================
  describe('6. Citation graph aggregation, topCitedReferences sorting & export formats', () => {
    it('aggregates co-cited references across cnkiFilename & normalized titles and sorts topCitedReferences by in-degree desc then year asc', () => {
      const seed1 = makePaperRecord({
        uid: 'cnki:SEED001',
        cnkiFilename: 'SEED001',
        title: '种子论文一',
        year: '2024',
        references: [
          {
            refIndex: 1,
            title: '高频奠基文献：深度学习',
            authors: ['张三'],
            source: '计算机学报',
            year: '2019',
            cnkiFilename: 'CORE001',
          },
          {
            refIndex: 2,
            title: '次高频晚期文献',
            authors: ['李四'],
            source: '软件学报',
            year: '2021',
          },
          {
            refIndex: 3,
            title: '次高频早期文献',
            authors: ['王五'],
            source: '情报学报',
            year: '2018',
          },
          // Duplicate citation inside same seed should NOT inflate in-degree
          {
            refIndex: 4,
            title: '高频奠基文献:深度学习',
            authors: ['张三'],
            source: '计算机学报',
            year: '2019',
          },
        ],
      });

      const seed2 = makePaperRecord({
        uid: 'cnki:SEED002',
        cnkiFilename: 'SEED002',
        title: '种子论文二',
        year: '2024',
        references: [
          {
            refIndex: 1,
            title: '高频奠基文献 深度学习', // matched by normalized title without cnkiFilename
            authors: ['张三'],
            source: '计算机学报',
            year: '2019',
          },
          {
            refIndex: 2,
            title: '次高频晚期文献',
            authors: ['李四'],
            source: '软件学报',
            year: '2021',
          },
          {
            refIndex: 3,
            title: '次高频早期文献',
            authors: ['王五'],
            source: '情报学报',
            year: '2018',
          },
          {
            refIndex: 4,
            title: '种子论文一', // seed2 cites seed1 -> seed1 becomes kind: 'both'
            authors: ['张三'],
            source: '计算机学报',
            year: '2024',
            cnkiFilename: 'SEED001',
          },
        ],
      });

      const seed3 = makePaperRecord({
        uid: 'cnki:SEED003',
        cnkiFilename: 'SEED003',
        title: '种子论文三',
        year: '2024',
        references: [
          {
            refIndex: 1,
            title: '高频奠基文献（不同标点版本）', // matched via cnkiFilename!
            authors: ['张三'],
            source: '计算机学报',
            year: '2019',
            cnkiFilename: 'core001',
          },
          {
            refIndex: 2,
            title: '仅被引用一次的文献',
            authors: ['赵六'],
            source: '自动化学报',
            year: '2020',
          },
        ],
      });

      const graph = buildCitationGraph([seed1, seed2, seed3]);
      expect(graph.seedCount).toBe(3);
      expect(graph.uniqueReferenceCount).toBe(5);
      expect(graph.edgeCount).toBe(9); // 3 + 4 + 2 (duplicate inside seed1 deduped)

      // Seed1 was cited by Seed2 -> kind === 'both'
      const seed1Node = graph.nodes.find((n) => n.id === 'cnki:SEED001')!;
      expect(seed1Node.kind).toBe('both');
      expect(seed1Node.inDegree).toBe(1);

      // Verify strict topCitedReferences order:
      // 1. CORE001 (3)
      // 2. 次高频早期文献 (2, year 2018)
      // 3. 次高频晚期文献 (2, year 2021)
      // 4. 仅被引用一次的文献 (1, year 2020)
      // 5. 种子论文一 (1, year 2024)
      expect(
        graph.topCitedReferences.map((r) => ({
          title: r.title,
          count: r.citedBySeedCount,
          year: r.year,
        })),
      ).toEqual([
        { title: '高频奠基文献：深度学习', count: 3, year: '2019' },
        { title: '次高频早期文献', count: 2, year: '2018' },
        { title: '次高频晚期文献', count: 2, year: '2021' },
        { title: '仅被引用一次的文献', count: 1, year: '2020' },
        { title: '种子论文一', count: 1, year: '2024' },
      ]);
      expect(graph.topCitedReferences[0].citedByUids).toEqual([
        'cnki:SEED001',
        'cnki:SEED002',
        'cnki:SEED003',
      ]);

      // Test exportPapersAs for all 3 formats
      const jsonExport = exportPapersAs([seed1], 'json');
      expect(jsonExport.filename).toMatch(/^cnki-papers-\d{8}-\d{4}\.json$/);
      expect(JSON.parse(jsonExport.content)).toHaveLength(1);

      const graphExport = exportPapersAs([seed1, seed2, seed3], 'graph-json');
      expect(graphExport.filename).toMatch(
        /^cnki-citation-graph-\d{8}-\d{4}\.json$/,
      );
      expect(JSON.parse(graphExport.content).topCitedReferences[0].citedBySeedCount).toBe(3);

      const txtExport = exportPapersAs([seed1], 'txt');
      expect(txtExport.filename).toMatch(/^cnki-papers-\d{8}-\d{4}\.txt$/);
      expect(txtExport.content).toContain('题名: 种子论文一');
      expect(txtExport.content).toContain('关键词: 深度学习');
      expect(txtExport.content).toContain('参考文献 (4):');
      expect(txtExport.content).toContain('[1] 张三. 高频奠基文献：深度学习.');
    });
  });

  // =========================================================================
  // 7. Nanjing University CSSCI importer, 3-state slots & partial-first queue
  // =========================================================================
  describe('7. Nanjing University CSSCI importer, 3-state slot model & partial-first priority queue', () => {
    it('parses CSSCI format (Chinese/English/authorless refs & 0-ref essay), marks partial, prioritizes partial before pending, and preserves refs on abstract-only harvest', async () => {
      // First insert an OLDER untouched checkbox paper ('pending')
      await upsertCheckedSummaries(
        [
          {
            title: '更早勾选的未完成论文',
            detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=older',
            cnkiExportId: 'EXP_OLD',
            cnkiFilename: 'OLD001',
            cnkiDbname: 'CJFD2024',
            cnkiDbcode: 'CJFQ',
            authors: ['甲作者'],
            source: '经济研究',
            year: '2024',
            publishDate: '2024-01-01',
            citationCount: '5',
            downloadCount: '100',
          },
        ],
        'full',
      );

      const cssciSample = [
        '南京大学中国社会科学研究评价中心',
        '数字文献处理系统 版本：2.1',
        '版权所有 (C) 2000 - 2001 CSSCI Corp.',
        '',
        '【来源篇名】人工智能深度学习平台如何实现开源式创新',
        '【英文篇名】How Can Artificial Intelligence Deep Learning Platform Achieve Open Source Innovation',
        '【来源作者】解学梅/郭潇涵',
        '【基    金】国家社会科学基金重大项目(20&ZD059)',
        '【期    刊】中国工业经济',
        '【第一机构】同济大学',
        '【机构名称】[解学梅]同济大学.经济与管理学院/[郭潇涵]同济大学.经济与管理学院',
        '【第一作者】解学梅',
        '【中图类号】F272',
        '【年代卷期】2024,(8):174-192',
        '【关 键 词】开源式创新/人工智能深度学习平台/过程理论化',
        '【基金类别】',
        '【参考文献】',
        '1.陈光沛.开源社区:研究脉络、知识框架和研究展望.外国经济与管理.2021.(2)',
        '2.Alexy,O..Surrendering Control to Gain Advantage: Reconciling Openness and the Resource-based View of the Firm.Strategic Management Journal.2018.39(6)',
        '3..安徽:砀山梨等县域特色产业获得网商银行免息贷款',
        '-----------------------------------------------------------------------',
        '',
        '【来源篇名】加快建设现代化产业体系（笔谈）',
        '【英文篇名】',
        '【来源作者】张铭慎/郑腾飞',
        '【基    金】',
        '【期    刊】宏观经济研究',
        '【第一机构】中国宏观经济研究院',
        '【机构名称】[张铭慎]中国宏观经济研究院.经济研究所',
        '【第一作者】张铭慎',
        '【中图类号】F269.2',
        '【年代卷期】2024,(6):43-55,69',
        '【关 键 词】现代化产业体系/数字经济发展',
        '【基金类别】',
        '【参考文献】',
        '-----------------------------------------------------------------------',
      ].join('\r\n');

      const summary = await importExternalFiles(
        [{ name: 'LY_20261128101704.txt', buffer: toUtf8Buffer(cssciSample) }],
        'full',
      );

      expect(summary.totalParsed).toBe(2);
      expect(summary.inserted).toBe(2);
      expect(summary.skippedDone).toBe(0);
      expect(summary.adaptersUsed).toEqual(['cssci']);

      const stats = await getQueueStats();
      expect(stats.pending).toBe(1);
      expect(stats.partial).toBe(2);
      expect(stats.done).toBe(0);

      // Priority rule: partial CSSCI paper MUST be picked BEFORE the older pending checkbox paper!
      const next = await getNextPendingPaper('full');
      expect(next).not.toBeNull();
      expect(next!.status).toBe('partial');
      expect(next!.title).toBe('人工智能深度学习平台如何实现开源式创新');
      expect(next!.englishTitle).toContain('Open Source Innovation');
      expect(next!.clcCode).toBe('F272');
      expect(next!.pages).toBe('174-192');
      expect(next!.references).toHaveLength(3);
      expect(next!.references![0]).toMatchObject({
        refIndex: 1,
        authors: ['陈光沛'],
        source: '外国经济与管理',
        year: '2021',
      });
      expect(next!.references![1]).toMatchObject({
        refIndex: 2,
        authors: ['Alexy,O.'],
        source: 'Strategic Management Journal',
        year: '2018',
      });
      expect(next!.references![2]).toMatchObject({
        refIndex: 3,
        authors: [],
        title: '安徽:砀山梨等县域特色产业获得网商银行免息贷款',
      });

      // Now detail harvest returns ONLY abstract (references: null because needReferences was false)
      const completed = await applyHarvestSuccess(
        next!.uid,
        {
          detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=cssci1',
          cnkiFilename: 'GGYY202408010',
          cnkiDbname: 'CJFD2024',
          cnkiDbcode: 'CJFQ',
          cnkiExportId: 'EXP_CSSCI_1',
          itemType: 'journalArticle',
          title: '人工智能深度学习平台如何实现开源式创新',
          authors: ['解学梅', '郭潇涵'],
          year: '2024',
          publishDate: '2024-08-15',
          source: '中国工业经济',
          volume: '',
          issue: '8',
          pages: '174-192',
          doi: '10.19581/j.cnki.ciejournal.2024.08.010',
          issn: '1006-480X',
          fund: '',
          abstract: '本文基于过程理论化视角，探讨人工智能深度学习平台开源式创新机制。',
          keywords: ['开源式创新', '人工智能深度学习平台', '过程理论化'],
          citationCount: '18',
          references: null, // Intentionally skipped -> MUST preserve the 3 CSSCI refs!
        },
        'full',
      );

      expect(completed.status).toBe('done');
      expect(completed.abstract).toContain('过程理论化');
      expect(completed.references).toHaveLength(3);
      expect(completed.cnkiFilename).toBe('GGYY202408010');

      // Second partial paper (0-ref 笔谈) confirms empty abstract on CNKI detail -> marks done!
      const second = await getNextPendingPaper('full');
      expect(second!.title).toBe('加快建设现代化产业体系（笔谈）');
      expect(second!.references).toEqual([]);
      expect(second!.pages).toBe('43-55,69');

      const completedNoAbstract = await applyHarvestSuccess(
        second!.uid,
        {
          detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=cssci2',
          cnkiFilename: 'HGJJ202406005',
          cnkiDbname: 'CJFD2024',
          cnkiDbcode: 'CJFQ',
          cnkiExportId: 'EXP_CSSCI_2',
          itemType: 'journalArticle',
          title: '加快建设现代化产业体系（笔谈）',
          authors: ['张铭慎', '郑腾飞'],
          year: '2024',
          publishDate: '2024-06-15',
          source: '宏观经济研究',
          volume: '',
          issue: '6',
          pages: '43-55,69',
          doi: '',
          issn: '',
          fund: '',
          abstract: '',
          keywords: ['现代化产业体系'],
          citationCount: '2',
          references: null,
          confirmedEmptyFields: ['abstract'],
        },
        'full',
      );
      expect(completedNoAbstract.status).toBe('done');
      expect(completedNoAbstract.confirmedEmptyFields).toContain('abstract');
      expect(completedNoAbstract.references).toEqual([]);

      // Only NOW is the older 'pending' checkbox paper picked!
      const third = await getNextPendingPaper('full');
      expect(third!.title).toBe('更早勾选的未完成论文');
      expect(third!.status).toBe('pending');
    });
  });

  // =========================================================================
  // 8. Chronological queue order, updateExistingOnly import, CNKI custom export
  // =========================================================================
  describe('8. Chronological queue order, updateExistingOnly import & CNKI custom export parser', () => {
    it('keeps listAllPapers() in chronological ascending order (first-checked on top, new items at bottom)', async () => {
      const mkRow = (idx: number): CheckedRowSummary => ({
        title: `顺序测试论文-${idx}`,
        detailUrl: `https://kns.cnki.net/kcms2/article/abstract?v=tok_${idx}`,
        cnkiExportId: `EXP_${idx}`,
        cnkiFilename: `ORD202500${idx}`,
        cnkiDbname: 'CJFD2025',
        cnkiDbcode: 'CJFQ',
        authors: [`作者${idx}`],
        source: '电子政务',
        year: '2025',
        publishDate: '2025-01-01',
        citationCount: '1',
        downloadCount: '10',
      });

      await upsertCheckedSummaries([mkRow(1), mkRow(2)], 'full');
      await upsertCheckedSummaries([mkRow(3)], 'full');

      // Updating row #1 later MUST NOT jump it to the top or bottom
      await markPaperFetching('cnki:ORD2025001');

      const ordered = await listAllPapers();
      expect(ordered.map((p) => p.title)).toEqual([
        '顺序测试论文-1',
        '顺序测试论文-2',
        '顺序测试论文-3',
      ]);
    });

    it('updateExistingOnly mode updates matching queue papers and discards unmatched imports without polluting queue', async () => {
      const checked20: CheckedRowSummary[] = Array.from({ length: 20 }, (_, i) => ({
        title: i === 7 ? '匹配到的目标论文标题' : `队列已有论文-${i + 1}`,
        detailUrl: `https://kns.cnki.net/kcms2/article/abstract?v=live_signed_${i}`,
        cnkiExportId: `EXP_${i}`,
        cnkiFilename: `QUEUE2025${String(i).padStart(3, '0')}`,
        cnkiDbname: 'CJFD2025',
        cnkiDbcode: 'CJFQ',
        authors: [`作者${i}`],
        source: '电子政务',
        year: '2025',
        publishDate: '2025-05-01',
        citationCount: '3',
        downloadCount: '50',
      }));
      await upsertCheckedSummaries(checked20, 'full');

      const cssci5 = [
        '南京大学中国社会科学研究评价中心',
        '数字文献处理系统 版本：2.1',
        '',
        ...[
          '匹配到的目标论文标题',
          '队列外多余论文A',
          '队列外多余论文B',
          '队列外多余论文C',
          '队列外多余论文D',
        ].map((t) =>
          [
            `【来源篇名】${t}`,
            '【来源作者】测试作者',
            '【期    刊】电子政务',
            '【年代卷期】2025,(1):1-10',
            '【关 键 词】数字政府/人工智能',
            '【参考文献】',
            '1.张三.示例参考文献.管理世界.2022.(3)',
            '-----------------------------------------------------------------------',
          ].join('\n'),
        ),
      ].join('\n');

      const summary = await importExternalFiles(
        [{ name: 'LY_subset.txt', buffer: toUtf8Buffer(cssci5) }],
        'full',
        { updateExistingOnly: true },
      );

      expect(summary.totalParsed).toBe(5);
      expect(summary.merged).toBe(1);
      expect(summary.inserted).toBe(0);
      expect(summary.ignoredUnmatched).toBe(4);
      expect(summary.adaptersUsed).toEqual(['cssci']);

      const all = await listAllPapers();
      expect(all).toHaveLength(20);
      const matched = all.find((p) => p.title === '匹配到的目标论文标题')!;
      expect(matched.status).toBe('partial');
      expect(matched.references).toHaveLength(1);
      expect(matched.detailUrl).toBe('https://kns.cnki.net/kcms2/article/abstract?v=live_signed_7');
    });

    it('parses CNKI native custom export format (SrcDatabase-来源库), preserves multi-line Fund, and does NOT clobber live kcms2 detailUrl', async () => {
      await upsertCheckedSummaries(
        [
          {
            title: '监管模式何以影响公务员对生成式人工智能的使用意愿？',
            detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=LIVE_SIGNED_TOKEN',
            cnkiExportId: 'CJFD2025!DZZW202509003!1!0',
            cnkiFilename: 'DZZW202509003',
            cnkiDbname: 'CJFD2025',
            cnkiDbcode: 'CJFQ',
            authors: ['陈某'],
            source: '电子政务',
            year: '2025',
            publishDate: '2025-09-01',
            citationCount: '5',
            downloadCount: '300',
          },
        ],
        'full',
      );

      const cnkiCustomSample = [
        'SrcDatabase-来源库: 期刊',
        'Title-题名: 监管模式何以影响公务员对生成式人工智能的使用意愿？',
        'Author-作者:陈某;李某;王某',
        'Organ-单位: 清华大学公共管理学院;北京大学政府管理学院',
        'Source-文献来源: 电子政务',
        'Keyword-关键词: 生成式人工智能;监管模式;公务员;技术采纳',
        'Summary-摘要: 本文基于情境实验检验不同监管模式对公务员使用生成式人工智能意愿的作用机制。',
        'PubTime-发表时间: 2025-08-12 10:00',
        'FirstDuty-第一责任人: 陈某;',
        'Fund-基金: 国家社会科学基金重大项目(22ZDA001);;',
        '国家自然科学基金面上项目(72374001)',
        'Year-年: 2025',
        'Volume-卷: ',
        'Period-期: 9',
        'PageCount-页码: 32-45',
        'CLC-中图分类号: TP18;D63',
        'ISSN-国际标准刊号: 1672-7223',
        'URL-网址: https://link.cnki.net/doi/10.16582/j.cnki.dzzw.2025.09.003',
        'DOI-DOI: 10.16582/j.cnki.dzzw.2025.09.003',
      ].join('\r\n');

      const summary = await importExternalFiles(
        [{ name: 'CNKI-20261130120902539.txt', buffer: toUtf8Buffer(cnkiCustomSample) }],
        'full',
        { updateExistingOnly: true },
      );

      expect(summary.totalParsed).toBe(1);
      expect(summary.merged).toBe(1);
      expect(summary.inserted).toBe(0);
      expect(summary.ignoredUnmatched).toBe(0);
      expect(summary.adaptersUsed).toEqual(['cnki-custom']);

      const [paper] = await listAllPapers();
      expect(paper.status).toBe('partial'); // Has abstract+keywords, still needs references in 'full' mode
      expect(paper.authors).toEqual(['陈某', '李某', '王某']);
      expect(paper.institutions).toEqual(['清华大学公共管理学院', '北京大学政府管理学院']);
      expect(paper.keywords).toEqual(['生成式人工智能', '监管模式', '公务员', '技术采纳']);
      expect(paper.abstract).toContain('情境实验');
      expect(paper.fund).toBe('国家社会科学基金重大项目(22ZDA001); 国家自然科学基金面上项目(72374001)');
      expect(paper.issue).toBe('9');
      expect(paper.pages).toBe('32-45');
      expect(paper.clcCode).toBe('TP18;D63');
      expect(paper.issn).toBe('1672-7223');
      expect(paper.doi).toBe('10.16582/j.cnki.dzzw.2025.09.003');
      // Critical guard: live signed kcms2 URL MUST NOT be overwritten by link.cnki.net/doi/...
      expect(paper.detailUrl).toBe('https://kns.cnki.net/kcms2/article/abstract?v=LIVE_SIGNED_TOKEN');
      expect(paper.references).toBeNull();
    });
  });

  // =========================================================================
  // 9. Myers fuzzy title matcher, import overwrite of done/failed, slot model & retry order
  // =========================================================================
  describe('9. Myers fuzzy title matcher, done/failed import overwrite, slot states & retry priority', () => {
    it('passes all 14 Python reference pairs + Myers BigInt editDistance(>64 chars)', () => {
      expect(editDistance('kitten', 'sitting')).toBe(3);

      // >64-character BigInt Myers verification (1 substitution near end)
      const longA = 'a'.repeat(70) + 'x' + 'b'.repeat(5);
      const longB = 'a'.repeat(70) + 'y' + 'b'.repeat(5);
      expect(editDistance(longA, longB)).toBe(1);
      expect(editDistance(longA, longB, 2)).toBe(1);

      const pairs: Array<[string, string, boolean]> = [
        // True: same title with noise
        [
          '数字经济与产业结构升级——基于供需视角的再考察',
          '数字经济与产业结构升级 —— 基于供需视角的再考察',
          true,
        ],
        [
          '大语言模型驱动的古籍智能标引框架探析',
          '大语言模型驱动的古藉智能标引框架探析',
          true,
        ],
        ['Deep Learning: A Survey', 'deep learning - a survey', true],
        ['数字贸易规则研究', '数字贸易规则究研', true],
        [
          '智慧图书馆知识服务效能评价研究',
          '智慧图书馆知识服务效能的评价研究',
          true,
        ],
        [
          '数字经济与产业结构升级——基于供需视角的再考察',
          '数字径济与产业结构升级——基于供须视角的再考察',
          true,
        ],
        [
          '人工智能赋能档案治理的机制研究（一）',
          '人工智能赋能档案治理的机制研究(1)',
          true,
        ],
        [
          'An Overview of Knowledge Organization',
          'Overview of Knowledge Organization',
          true,
        ],
        [
          '数字经济对产业结构升级的影响——基于实证分析',
          '数字经济对产业结构升级的影响——基于分析',
          true,
        ],
        // False: distinct papers
        [
          '数字经济对城市居民消费意愿的影响研究——基于双重差分模型的实证分析',
          '数字经济对农村居民消费意愿的影响研究——基于双重差分模型的实证分析',
          false,
        ],
        [
          '绿色金融对企业创新绩效的促进作用研究——来自长三角城市群的证据',
          '绿色金融对企业创新绩效的抑制作用研究——来自长三角城市群的证据',
          false,
        ],
        [
          '人工智能赋能档案治理的机制研究（一）',
          '人工智能赋能档案治理的机制研究（二）',
          false,
        ],
        [
          '线上政务服务质量对用户信任的影响',
          '线下政务服务质量对用户信任的影响',
          false,
        ],
        [
          '数字经济与产业结构升级',
          '量子纠缠视角下图书馆知识服务范式重构',
          false,
        ],
      ];

      for (const [a, b, want] of pairs) {
        expect(matchTitle(a, b), `${a} <-> ${b}`).toBe(want);
        expect(matchTitle(b, a), `symmetric ${b} <-> ${a}`).toBe(want);
      }
    });

    it('matches fuzzy titles across IndexedDB import & checkbox (OCR typo / numeral fold) while rejecting different papers', async () => {
      await upsertCheckedSummaries(
        [
          {
            title: '大语言模型驱动的古籍智能标引框架探析',
            detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=ocr1',
            cnkiExportId: 'EXP_OCR',
            cnkiFilename: 'OCR2025001',
            cnkiDbname: 'CJFD2025',
            cnkiDbcode: 'CJFQ',
            authors: ['甲'],
            source: '中国图书馆学报',
            year: '2025',
            publishDate: '2025-02-01',
            citationCount: '2',
            downloadCount: '50',
          },
          {
            title: '人工智能赋能档案治理的机制研究（一）',
            detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=ser1',
            cnkiExportId: 'EXP_SER1',
            cnkiFilename: 'SER2025001',
            cnkiDbname: 'CJFD2025',
            cnkiDbcode: 'CJFQ',
            authors: ['乙'],
            source: '档案学研究',
            year: '2025',
            publishDate: '2025-03-01',
            citationCount: '1',
            downloadCount: '30',
          },
        ],
        'full',
      );

      const res = await mergeImportedPapers(
        [
          {
            title: '大语言模型驱动的古藉智能标引框架探析', // 1-char OCR typo -> MUST match!
            abstract: '来自导入的古籍标引摘要',
          },
          {
            title: '人工智能赋能档案治理的机制研究(1)', // Chinese numeral <-> Arabic -> MUST match!
            abstract: '来自导入的系列一摘要',
          },
          {
            title: '人工智能赋能档案治理的机制研究（二）', // Series (二) -> MUST NOT match (一)!
            abstract: '系列二摘要',
          },
        ],
        'full',
        { updateExistingOnly: true },
      );

      expect(res.merged).toBe(2);
      expect(res.inserted).toBe(0);
      expect(res.ignoredUnmatched).toBe(1);

      const all = await listAllPapers();
      expect(all).toHaveLength(2);
      expect(all[0].abstract).toBe('来自导入的古籍标引摘要');
      expect(all[1].abstract).toBe('来自导入的系列一摘要');
    });

    it('allows external import (CSSCI/CNKI) to overwrite done & failed records and synchronize status', async () => {
      // 1. Seed a 'done' paper that only got 1 page-1 ref from cnki_detail
      await upsertCheckedSummaries(
        [
          {
            title: '已完成但引文不完整的论文',
            detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=done_live',
            cnkiExportId: 'EXP_DONE',
            cnkiFilename: 'DONE2025001',
            cnkiDbname: 'CJFD2025',
            cnkiDbcode: 'CJFQ',
            authors: ['作者A'],
            source: '电子政务',
            year: '2025',
            publishDate: '2025-01-01',
            citationCount: '5',
            downloadCount: '100',
          },
          {
            title: '抓取失败等待导入补全的论文',
            detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=fail_live',
            cnkiExportId: 'EXP_FAIL',
            cnkiFilename: 'FAIL2025001',
            cnkiDbname: 'CJFD2025',
            cnkiDbcode: 'CJFQ',
            authors: ['作者B'],
            source: '电子政务',
            year: '2025',
            publishDate: '2025-01-02',
            citationCount: '1',
            downloadCount: '20',
          },
        ],
        'full',
      );

      await applyHarvestSuccess(
        'cnki:DONE2025001',
        {
          detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=done_live',
          cnkiFilename: 'DONE2025001',
          cnkiDbname: 'CJFD2025',
          cnkiDbcode: 'CJFQ',
          cnkiExportId: 'EXP_DONE',
          itemType: 'journalArticle',
          title: '已完成但引文不完整的论文',
          authors: ['作者A'],
          year: '2025',
          publishDate: '2025-01-01',
          source: '电子政务',
          volume: '',
          issue: '1',
          pages: '1-10',
          doi: '',
          issn: '',
          fund: '',
          abstract: '旧摘要',
          keywords: ['旧词'],
          citationCount: '5',
          references: [{ refIndex: 1, title: '第一页唯一引文', authors: ['甲'], source: '期刊', year: '2020' }],
          referenceTotalCount: 3,
        },
        'full',
      );

      await applyHarvestFailure('cnki:FAIL2025001', '详情页超时');

      // Now import higher-quality CSSCI / CNKI data overwriting BOTH done and failed
      await mergeImportedPapers(
        [
          {
            title: '已完成但引文不完整的论文',
            abstract: '高质量外部导入完整摘要',
            fund: '国家社科重大项目',
            references: [
              { refIndex: 1, title: 'CSSCI引文1', authors: ['甲'], source: '管理世界', year: '2020' },
              { refIndex: 2, title: 'CSSCI引文2', authors: ['乙'], source: '经济研究', year: '2021' },
              { refIndex: 3, title: 'CSSCI引文3', authors: ['丙'], source: '电子政务', year: '2022' },
            ],
          },
          {
            title: '抓取失败等待导入补全的论文',
            abstract: '外部导入补齐摘要',
            keywords: ['补齐词'],
            references: [
              { refIndex: 1, title: '补齐引文1', authors: ['丁'], source: '软件学报', year: '2023' },
            ],
          },
        ],
        'full',
        { updateExistingOnly: true },
      );

      const all = await listAllPapers();
      const doneRec = all.find((p) => p.uid === 'cnki:DONE2025001')!;
      expect(doneRec.status).toBe('done');
      expect(doneRec.abstract).toBe('高质量外部导入完整摘要');
      expect(doneRec.fund).toBe('国家社科重大项目');
      expect(doneRec.references).toHaveLength(3);
      expect(doneRec.detailUrl).toBe('https://kns.cnki.net/kcms2/article/abstract?v=done_live');

      const fixedFailRec = all.find((p) => p.uid === 'cnki:FAIL2025001')!;
      expect(fixedFailRec.status).toBe('done');
      expect(fixedFailRec.errorMsg).toBeUndefined();
      expect(fixedFailRec.references).toHaveLength(1);
    });

    it('distinguishes skipped (/) vs confirmed_empty (x) slots and prioritizes retried errors -> partial -> pending', async () => {
      const tkaPaper = makePaperRecord({
        title: '仅题录摘要模式论文',
        abstract: '已有摘要',
        keywords: ['关键词'],
        references: null,
      });
      expect(getPaperSlotSummary(tkaPaper, 'tka_only').references).toBe('skipped');
      expect(getPaperSlotSummary(tkaPaper, 'full').references).toBe('missing');

      const emptyRefPaper = makePaperRecord({
        title: '抓取确认无引文论文',
        abstract: '已有摘要',
        references: [],
        confirmedEmptyFields: ['references'],
      });
      expect(getPaperSlotSummary(emptyRefPaper, 'full').references).toBe('confirmed_empty');
      expect(getPaperSlotSummary(emptyRefPaper, 'tka_only').references).toBe('confirmed_empty');

      // Priority order: retried failed -> partial -> pending
      await upsertCheckedSummaries(
        [
          {
            title: '队列未完成1',
            detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=p1',
            cnkiExportId: '',
            cnkiFilename: 'PRIO_P1',
            cnkiDbname: 'CJFD2025',
            cnkiDbcode: 'CJFQ',
            authors: ['A'],
            source: '电子政务',
            year: '2025',
            publishDate: '2025-01-01',
            citationCount: '0',
            downloadCount: '0',
          },
          {
            title: '队列部分完成2',
            detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=p2',
            cnkiExportId: '',
            cnkiFilename: 'PRIO_P2',
            cnkiDbname: 'CJFD2025',
            cnkiDbcode: 'CJFQ',
            authors: ['B'],
            source: '电子政务',
            year: '2025',
            publishDate: '2025-01-01',
            citationCount: '0',
            downloadCount: '0',
          },
          {
            title: '队列错误重试3',
            detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=p3',
            cnkiExportId: '',
            cnkiFilename: 'PRIO_P3',
            cnkiDbname: 'CJFD2025',
            cnkiDbcode: 'CJFQ',
            authors: ['C'],
            source: '电子政务',
            year: '2025',
            publishDate: '2025-01-01',
            citationCount: '0',
            downloadCount: '0',
          },
        ],
        'full',
      );

      await mergeImportedPapers(
        [{ title: '队列部分完成2', abstract: '有摘要待抓引文' }],
        'full',
      );
      await applyHarvestFailure('cnki:PRIO_P3', '网络波动');
      await retryFailedPapers('full');

      // 1st pick MUST be the retried error (PRIO_P3)
      const pick1 = await getNextPendingPaper('full');
      expect(pick1?.uid).toBe('cnki:PRIO_P3');
      await markPaperFetching('cnki:PRIO_P3');

      // 2nd pick MUST be partial (PRIO_P2)
      const pick2 = await getNextPendingPaper('full');
      expect(pick2?.uid).toBe('cnki:PRIO_P2');
      await markPaperFetching('cnki:PRIO_P2');

      // 3rd pick MUST be pending (PRIO_P1)
      const pick3 = await getNextPendingPaper('full');
      expect(pick3?.uid).toBe('cnki:PRIO_P1');
    });
  });

  // =========================================================================
  // 10. Permanent Shared Title Index, Incremental Backup Merge & PDF Queue
  // =========================================================================
  describe('10. Permanent shared title_index, incremental merge backup & PDF download queue', () => {
    it('parses TXT title lists cleanly (blank lines, numbering, fuzzy dedup)', () => {
      const txt = [
        '',
        '  1. 大语言模型驱动的古籍智能标引框架探析  ',
        '---',
        '[2] 大语言模型驱动的古藉智能标引框架探析', // 1-char typo duplicate -> deduped!
        '',
        '3、人工智能赋能档案治理的机制研究（一）',
        '(4) 人工智能赋能档案治理的机制研究（二）', // different ordinal -> kept!
        '   ',
      ].join('\r\n');

      const parsed = parseTitleListTxt(txt);
      expect(parsed).toEqual([
        '大语言模型驱动的古籍智能标引框架探析',
        '人工智能赋能档案治理的机制研究（一）',
        '人工智能赋能档案治理的机制研究（二）',
      ]);
    });

    it('auto-populates permanent title_index from checkboxes, survives clearPapers & clearDownloadTasks, and supports incremental teammate JSON merge', async () => {
      // 1. Check a paper on CNKI search page -> auto-persisted into permanent title_index!
      await upsertCheckedSummaries(
        [
          {
            title: '数字政府治理中的算法透明度研究',
            detailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=sig_1',
            cnkiExportId: 'CJFDLAST2025!DZZW202504002!1!0',
            cnkiFilename: 'DZZW202504002',
            cnkiDbname: 'CJFDLAST2025',
            cnkiDbcode: 'CJFD',
            authors: ['张三'],
            source: '电子政务',
            year: '2025',
            publishDate: '2025-04-01',
            citationCount: '5',
            downloadCount: '200',
          },
        ],
        'full',
      );

      expect(await getTitleIndexCount()).toBe(1);

      // 2. Clear ALL papers from main task queue -> permanent title_index MUST SURVIVE!
      await clearPapers('all');
      expect(await listAllPapers()).toHaveLength(0);
      expect(await getTitleIndexCount()).toBe(1);

      // Verify NO matchKey field is stored in title_index (computed on the fly!)
      const entries = await listAllTitleIndex();
      expect('matchKey' in entries[0]).toBe(false);

      // Fuzzy lookup works on the fly (minor typo)
      const hit = await lookupTitleIndex('数字政府治理中的算发透明度研究');
      expect(hit?.cnkiFilename).toBe('DZZW202504002');
      expect(hit?.cnkiDbcode).toBe('CJFD');
      expect(hit?.cnkiDbname).toBe('CJFDLAST2025');

      // 3. Enqueue 2 download titles: 1 hits permanent index, 1 needs search
      const enq = await enqueueDownloadTitles([
        '数字政府治理中的算法透明度研究',
        '队友共享的另一篇论文标题',
      ]);
      expect(enq).toEqual({ added: 2, skippedDuplicates: 0, matchedIndex: 1 });

      let tasks = await listDownloadTasks();
      expect(tasks[0].fromIndex).toBe(true);
      expect(tasks[0].cnkiFilename).toBe('DZZW202504002');
      expect(tasks[1].fromIndex).toBe(false);

      // 4. Export backup & incrementally merge teammate's backup JSON (updates existing + adds new + backfills pending task!)
      const backup = await exportTitleIndexBackup();
      expect(backup.filename).toMatch(/^cnki-title-index-\d{8}-\d{4}\.json$/);
      expect(JSON.parse(backup.content).count).toBe(1);

      const teammateJson = JSON.stringify({
        version: 1,
        entries: [
          {
            key: 'cnki:DZZW202504002',
            title: '数字政府治理中的算法透明度研究',
            cnkiFilename: 'DZZW202504002',
            cnkiDbcode: 'CJFD',
            cnkiDbname: 'CJFDLAST2025',
            lastDetailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=newer_sig',
            updatedAt: Date.now() + 5000,
          },
          {
            key: 'cnki:GLSJ202501009',
            title: '队友共享的另一篇论文标题',
            cnkiFilename: 'GLSJ202501009',
            cnkiDbcode: 'CJFD',
            cnkiDbname: 'CJFDLAST2025',
            lastDetailUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=team_sig',
            updatedAt: Date.now(),
          },
        ],
      });

      const mergeSummary = await importTitleIndexBackupText(teammateJson);
      expect(mergeSummary).toEqual({ totalParsed: 2, inserted: 1, updated: 1 });
      expect(await getTitleIndexCount()).toBe(2);

      // Task #2 was automatically backfilled from teammate's import!
      tasks = await listDownloadTasks();
      expect(tasks[1].fromIndex).toBe(true);
      expect(tasks[1].cnkiFilename).toBe('GLSJ202501009');

      // 5. Status updates, retry failed, delete, clearDownloadTasks (permanent index STILL intact!)
      const next = await getNextPendingDownloadTask();
      expect(next?.id).toBe(tasks[0].id);
      await updateDownloadTaskResult(tasks[0].id, {
        status: 'failed',
        errorMsg: '仅支持 CAJ',
      });
      const retried = await retryFailedDownloadTasks();
      expect(retried).toBe(1);
      await deleteDownloadTask(tasks[1].id);
      await clearDownloadTasks();
      expect(await listDownloadTasks()).toHaveLength(0);
      expect(await getTitleIndexCount()).toBe(2);
    });
  });
});
