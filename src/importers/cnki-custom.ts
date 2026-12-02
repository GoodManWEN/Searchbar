import type { ImportAdapter, PartialPaperInput } from '../shared/types';

/**
 * Bilingual CNKI Custom Export line pattern:
 *   SrcDatabase-来源库: 期刊
 *   Title-题名: ...
 *   Author-作者:张三;李四
 *   Summary-摘要: ...
 *   DOI-DOI: 10.xxxx/...
 */
const FIELD_LINE_RE =
  /^([A-Za-z][A-Za-z0-9_]*)-([\u4e00-\u9fffA-Za-z0-9_()（）]+)\s*[:：]\s*(.*)$/;

function splitSemicolonList(raw: string): string[] {
  return raw
    .split(/[;；]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function normalizeFund(raw: string): string {
  return raw
    .replace(/\s*\r?\n\s*/g, '; ')
    .replace(/[;；]{2,}/g, '; ')
    .replace(/^[;；\s]+|[;；\s]+$/g, '')
    .replace(/\s*;\s*/g, '; ')
    .trim();
}

function mapSrcDatabaseToItemType(raw: string): string {
  const clean = raw.trim();
  if (!clean) return '';
  if (/期刊|journal/i.test(clean)) return 'journalArticle';
  if (/博士|硕士|学位|thesis|dissertation/i.test(clean)) return 'thesis';
  if (/会议|conference/i.test(clean)) return 'conferencePaper';
  if (/报纸|newspaper/i.test(clean)) return 'newspaperArticle';
  if (/专利|patent/i.test(clean)) return 'patent';
  if (/标准|standard/i.test(clean)) return 'standard';
  if (/图书|专著|book/i.test(clean)) return 'book';
  if (/年鉴|yearbook/i.test(clean)) return 'yearbook';
  return clean;
}

function extractYear(raw: string): string {
  const match = raw.match(/(?:19|20)\d{2}/);
  return match ? match[0] : '';
}

function finalizeRecord(fields: Map<string, string>): PartialPaperInput | null {
  const title = (fields.get('title') ?? '').trim();
  if (!title) return null;

  const authors = splitSemicolonList(fields.get('author') ?? '');
  if (authors.length === 0) {
    const firstDuty = splitSemicolonList(fields.get('firstduty') ?? '');
    authors.push(...firstDuty);
  }

  const institutions = splitSemicolonList(fields.get('organ') ?? '');
  const keywords = splitSemicolonList(fields.get('keyword') ?? '');
  const publishDate = (fields.get('pubtime') ?? '').trim();
  const year =
    extractYear(fields.get('year') ?? '') || extractYear(publishDate);
  const fund = normalizeFund(fields.get('fund') ?? '');

  const record: PartialPaperInput = {
    title,
    authors,
    keywords,
    source: (fields.get('source') ?? '').trim(),
    year,
    publishDate,
    volume: (fields.get('volume') ?? '').trim(),
    issue: (fields.get('period') ?? fields.get('issue') ?? '').trim(),
    pages: (fields.get('pagecount') ?? fields.get('pages') ?? '').trim(),
    abstract: (fields.get('summary') ?? fields.get('abstract') ?? '').trim(),
    doi: (fields.get('doi') ?? '').trim(),
    issn: (fields.get('issn') ?? '').trim(),
    fund,
    itemType: mapSrcDatabaseToItemType(fields.get('srcdatabase') ?? ''),
  };

  if (institutions.length > 0) {
    record.institutions = institutions;
  }

  const clcCode = (fields.get('clc') ?? '').trim();
  if (clcCode) {
    record.clcCode = clcCode;
  }

  const englishTitle = (
    fields.get('englishtitle') ??
    fields.get('entitle') ??
    ''
  ).trim();
  if (englishTitle) {
    record.englishTitle = englishTitle;
  }

  const citationCount = (
    fields.get('quote') ??
    fields.get('cited') ??
    fields.get('citationcount') ??
    ''
  ).trim();
  if (citationCount && /^\d+$/.test(citationCount)) {
    record.citationCount = citationCount;
  }

  const downloadCount = (
    fields.get('download') ??
    fields.get('downloadcount') ??
    ''
  ).trim();
  if (downloadCount && /^\d+$/.test(downloadCount)) {
    record.downloadCount = downloadCount;
  }

  // IMPORTANT: Never overwrite a live signed kcms2/article/abstract?v=... URL
  // with a static https://link.cnki.net/doi/... permalink!
  const rawUrl = (fields.get('url') ?? '').trim();
  if (rawUrl && /\/kcms\d*\//i.test(rawUrl)) {
    record.detailUrl = rawUrl;
  }

  // CNKI Custom Export does not contain reference lists -> keep references undefined (null in DB)
  return record;
}

export const cnkiCustomAdapter: ImportAdapter = {
  id: 'cnki-custom',
  label: '知网自定义导出 (.txt)',
  extensions: ['.txt'],

  canParse(sample: string): boolean {
    const hasTitle = /^Title-题名\s*[:：]/m.test(sample);
    const hasSrcOrSummary =
      /^SrcDatabase-来源库\s*[:：]/m.test(sample) ||
      /^Summary-摘要\s*[:：]/m.test(sample) ||
      /^Author-作者\s*[:：]/m.test(sample) ||
      /^Source-文献来源\s*[:：]/m.test(sample);
    return hasTitle && hasSrcOrSummary;
  },

  parse(content: string): PartialPaperInput[] {
    const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const lines = normalized.split('\n');
    const results: PartialPaperInput[] = [];

    let currentFields = new Map<string, string>();
    let lastKey: string | null = null;

    const flush = (): void => {
      if (currentFields.size === 0) return;
      const rec = finalizeRecord(currentFields);
      if (rec) {
        results.push(rec);
      }
      currentFields = new Map<string, string>();
      lastKey = null;
    };

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        // Blank line between records (only flush if we already captured a Title)
        if (currentFields.has('title')) {
          flush();
        }
        continue;
      }

      const match = rawLine.match(FIELD_LINE_RE);
      if (match) {
        const engKey = match[1].toLowerCase();
        const val = match[3].trim();

        // Start a new record if SrcDatabase repeats or Title repeats without blank separator
        if (
          (engKey === 'srcdatabase' && currentFields.size > 0) ||
          (engKey === 'title' && currentFields.has('title'))
        ) {
          flush();
        }

        const prev = currentFields.get(engKey);
        if (prev && val) {
          currentFields.set(engKey, `${prev}; ${val}`);
        } else if (!prev) {
          currentFields.set(engKey, val);
        }
        lastKey = engKey;
      } else if (lastKey) {
        // Embedded multi-line continuation (e.g. wrapped Fund-基金 or Summary-摘要 lines)
        const prev = currentFields.get(lastKey) ?? '';
        const sep =
          !prev || /[;；]$/.test(prev) ? '' : lastKey === 'summary' ? '\n' : ' ';
        currentFields.set(lastKey, `${prev}${sep}${trimmed}`);
      }
    }

    flush();
    return results;
  },
};
