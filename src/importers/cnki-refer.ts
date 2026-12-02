import { cleanTitleDisplay } from '../shared/normalize';
import type { ImportAdapter, PartialPaperInput } from '../shared/types';

const SPLIT_LIST_RE = /[;；,，]+/;
const YEAR_RE = /\b((?:19|20)\d{2})\b/;
const REFER_TAG_SPACE_RE = /^%([A-Za-z0-9@+])(?:\s+(.*))?$/;
const REFER_TAG_NOSPACE_RE = /^%([KTXA])(\S.*)$/;
const NOTEEXPRESS_LINE_RE = /^\{([^}]+)\}\s*:\s*(.*)$/;

function stripBomAndNormalizeEol(content: string): string {
  return content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

function cleanAbstract(raw: string): string {
  return raw
    .replace(/\t+/g, '')
    .replace(/^\s*(?:<正>|\[正\]|【正】)\s*/, '')
    .trim();
}

function cleanDoi(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi\s*[:：]\s*/i, '')
    .trim();
}

function splitAndDedupe(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    for (const part of val.split(SPLIT_LIST_RE)) {
      const cleaned = part.trim();
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        out.push(cleaned);
      }
    }
  }
  return out;
}

function appendContinuation(prev: string, nextLine: string, isList: boolean): string {
  const piece = nextLine.replace(/\t+/g, ' ').trim();
  if (!piece) return prev;
  if (!prev) return piece;
  if (isList) {
    return /[;；,，]\s*$/.test(prev) ? `${prev}${piece}` : `${prev};${piece}`;
  }
  const needsSpace = /[A-Za-z0-9]$/.test(prev) && /^[A-Za-z0-9]/.test(piece);
  return needsSpace ? `${prev} ${piece}` : `${prev}${piece}`;
}

function extractYearAndDate(raw: string): { year: string; publishDate: string } {
  const trimmed = raw.trim();
  const match = trimmed.match(YEAR_RE);
  const year = match ? match[1] : trimmed;
  const publishDate =
    trimmed.length > 4 && /\d{4}[-/.]\d{1,2}/.test(trimmed)
      ? trimmed.replace(/[/.]/g, '-')
      : '';
  return { year, publishDate };
}

function extractCnkiUrlParams(urlStr: string): {
  cnkiFilename?: string;
  cnkiDbname?: string;
  cnkiDbcode?: string;
} {
  const trimmed = urlStr.trim();
  if (!trimmed) return {};
  try {
    const u = new URL(trimmed);
    const params = new Map<string, string>();
    u.searchParams.forEach((v, k) => {
      params.set(k.toLowerCase(), v.trim());
    });
    const cnkiFilename = params.get('filename') || undefined;
    const cnkiDbname = params.get('dbname') || undefined;
    const cnkiDbcode = params.get('dbcode') || undefined;
    return { cnkiFilename, cnkiDbname, cnkiDbcode };
  } catch {
    return {};
  }
}

function finalizeReferRecord(fields: Map<string, string[]>): PartialPaperInput | null {
  if (fields.size === 0) return null;

  const first = (tag: string): string => (fields.get(tag)?.[0] ?? '').trim();
  const joined = (tag: string): string => (fields.get(tag) ?? []).join(' ').trim();

  const title = cleanTitleDisplay(joined('T'));
  const authors = splitAndDedupe(fields.get('A') ?? []);
  const keywords = splitAndDedupe(fields.get('K') ?? []);
  const abstract = cleanAbstract((fields.get('X') ?? []).join(''));
  const rawDate = first('D');
  const rawPubDate = first('8');
  const { year, publishDate } = extractYearAndDate(rawDate || rawPubDate);
  const finalPubDate = publishDate || (rawPubDate ? rawPubDate.replace(/[/.]/g, '-') : '');
  const source = first('J') || first('B') || first('I');
  const doi = cleanDoi(first('R') || first('O'));
  const detailUrl = first('U');
  const urlMeta = extractCnkiUrlParams(detailUrl);

  if (!title && !doi && !urlMeta.cnkiFilename) {
    return null;
  }

  const input: PartialPaperInput = {
    itemType: first('0'),
    title,
    authors,
    year,
    publishDate: finalPubDate,
    source,
    volume: first('V'),
    issue: first('N'),
    pages: first('P'),
    doi,
    issn: first('@'),
    abstract,
    keywords,
    detailUrl,
    ...urlMeta,
  };
  return input;
}

export function parseCnkiEndnote(content: string): PartialPaperInput[] {
  const text = stripBomAndNormalizeEol(content);
  const lines = text.split('\n');
  const results: PartialPaperInput[] = [];

  let fields = new Map<string, string[]>();
  let lastTag: string | null = null;

  const flush = () => {
    const rec = finalizeReferRecord(fields);
    if (rec) results.push(rec);
    fields = new Map<string, string[]>();
    lastTag = null;
  };

  for (const rawLine of lines) {
    if (!rawLine.trim()) {
      if (fields.size > 0) flush();
      continue;
    }

    const match =
      rawLine.match(REFER_TAG_SPACE_RE) ?? rawLine.match(REFER_TAG_NOSPACE_RE);

    if (match) {
      const tag = match[1];
      const value = (match[2] ?? '').trim();

      if (tag === '0' && fields.size > 0) {
        flush();
      }

      const list = fields.get(tag) ?? [];
      list.push(value);
      fields.set(tag, list);
      lastTag = tag;
    } else if (lastTag !== null) {
      const list = fields.get(lastTag);
      if (list && list.length > 0) {
        const isList = lastTag === 'A' || lastTag === 'K';
        list[list.length - 1] = appendContinuation(
          list[list.length - 1],
          rawLine,
          isList,
        );
      }
    }
  }

  if (fields.size > 0) {
    flush();
  }
  return results;
}

function finalizeNoteExpressRecord(
  fields: Map<string, string[]>,
): PartialPaperInput | null {
  if (fields.size === 0) return null;

  const first = (...keys: string[]): string => {
    for (const k of keys) {
      const val = fields.get(k)?.[0]?.trim();
      if (val) return val;
    }
    return '';
  };

  const title = cleanTitleDisplay((fields.get('title') ?? []).join(' '));
  const authors = splitAndDedupe(fields.get('author') ?? []);
  const keywords = splitAndDedupe(fields.get('keywords') ?? []);
  const abstract = cleanAbstract((fields.get('abstract') ?? []).join(''));
  const rawYear = first('year');
  const rawDate = first('date');
  const { year, publishDate } = extractYearAndDate(rawYear || rawDate);
  const finalPubDate = publishDate || (rawDate ? rawDate.replace(/[/.]/g, '-') : '');
  const source = first('journal', 'secondary title', 'publisher');
  const doi = cleanDoi(first('doi'));
  const detailUrl = first('url');
  const urlMeta = extractCnkiUrlParams(detailUrl);

  if (!title && !doi && !urlMeta.cnkiFilename) {
    return null;
  }

  return {
    itemType: first('reference type'),
    title,
    authors,
    year,
    publishDate: finalPubDate,
    source,
    volume: first('volume'),
    issue: first('issue'),
    pages: first('pages'),
    doi,
    issn: first('issn', 'isbn'),
    fund: first('fund', 'funding'),
    abstract,
    keywords,
    detailUrl,
    ...urlMeta,
  };
}

export function parseCnkiNoteExpress(content: string): PartialPaperInput[] {
  const text = stripBomAndNormalizeEol(content);
  const lines = text.split('\n');
  const results: PartialPaperInput[] = [];

  let fields = new Map<string, string[]>();
  let lastKey: string | null = null;

  const flush = () => {
    const rec = finalizeNoteExpressRecord(fields);
    if (rec) results.push(rec);
    fields = new Map<string, string[]>();
    lastKey = null;
  };

  for (const rawLine of lines) {
    if (!rawLine.trim()) {
      if (fields.size > 0) flush();
      continue;
    }

    const match = rawLine.match(NOTEEXPRESS_LINE_RE);
    if (match) {
      const key = match[1].trim().toLowerCase();
      const value = match[2].trim();

      if (key === 'reference type' && fields.size > 0) {
        flush();
      }

      const list = fields.get(key) ?? [];
      list.push(value);
      fields.set(key, list);
      lastKey = key;
    } else if (lastKey !== null) {
      const list = fields.get(lastKey);
      if (list && list.length > 0) {
        const isList = lastKey === 'author' || lastKey === 'keywords';
        list[list.length - 1] = appendContinuation(
          list[list.length - 1],
          rawLine,
          isList,
        );
      }
    }
  }

  if (fields.size > 0) {
    flush();
  }
  return results;
}

export const cnkiEndnoteAdapter: ImportAdapter = {
  id: 'cnki-endnote',
  label: '知网 EndNote / RefWorks',
  extensions: ['.txt', '.enw', '.ref'],
  canParse(sample: string): boolean {
    const normalized = stripBomAndNormalizeEol(sample);
    return /^%T(?:\s|\S)/m.test(normalized) || (/^%0\s+/m.test(normalized) && /^%[A-Z]/m.test(normalized));
  },
  parse: parseCnkiEndnote,
};

export const cnkiNoteExpressAdapter: ImportAdapter = {
  id: 'cnki-noteexpress',
  label: '知网 NoteExpress',
  extensions: ['.net', '.txt'],
  canParse(sample: string): boolean {
    const normalized = stripBomAndNormalizeEol(sample);
    return /^\{(?:Reference Type|Title|Author|Journal)\}\s*:/im.test(normalized);
  },
  parse: parseCnkiNoteExpress,
};
