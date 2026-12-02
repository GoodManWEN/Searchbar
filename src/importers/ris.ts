import { cleanTitleDisplay } from '../shared/normalize';
import type {
  ImportAdapter,
  PartialPaperInput,
  ReferenceItem,
} from '../shared/types';

const RIS_TAG_RE = /^([A-Z0-9]{2})\s{1,2}-\s?(.*)$/;
const YEAR_RE = /\b((?:19|20)\d{2})\b/g;
const REF_PREFIX_RE = /^(?:\[\d+\]|\(\d+\)|\d+[.、)\]])\s*/;
const GB_TYPE_RE = /\[([A-Z]{1,2}(?:\/[A-Z]{1,2})?)\]/;
const ET_AL_RE = /^(?:et\s*al\.?|等)$/i;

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

function appendContinuation(prev: string, nextLine: string): string {
  const piece = nextLine.replace(/\t+/g, ' ').trim();
  if (!piece) return prev;
  if (!prev) return piece;
  const needsSpace = /[A-Za-z0-9]$/.test(prev) && /^[A-Za-z0-9]/.test(piece);
  return needsSpace ? `${prev} ${piece}` : `${prev}${piece}`;
}

function splitKeywords(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    for (const part of val.split(/[;；,，]+/)) {
      const cleaned = part.trim();
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        out.push(cleaned);
      }
    }
  }
  return out;
}

function splitRisAuthors(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    for (const part of val.split(/[;；]+/)) {
      const cleaned = part.trim();
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        out.push(cleaned);
      }
    }
  }
  return out;
}

function extractYearAndDate(raw: string): { year: string; publishDate: string } {
  const trimmed = raw.trim().replace(/\/+$/, '');
  const match = trimmed.match(/\b((?:19|20)\d{2})\b/);
  const year = match ? match[1] : '';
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
    return {
      cnkiFilename: params.get('filename') || undefined,
      cnkiDbname: params.get('dbname') || undefined,
      cnkiDbcode: params.get('dbcode') || undefined,
    };
  } catch {
    return {};
  }
}

function splitAuthorSegment(segment: string): string[] {
  return segment
    .split(/[,，、;；]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !ET_AL_RE.test(s));
}

function extractSourceFromTail(tail: string): string {
  const cleaned = tail.replace(/^[.。,，:：\s]+/, '').trim();
  if (!cleaned) return '';
  const firstSegment = cleaned.split(/[,，:：(\[]|\b(?:19|20)\d{2}\b/)[0] ?? '';
  return firstSegment.replace(/[.。\s]+$/, '').trim();
}

export function parseReferenceLine(rawLine: string, refIndex: number): ReferenceItem {
  const rawText = rawLine.trim();
  const body = rawText.replace(REF_PREFIX_RE, '').trim();

  const yearMatches = Array.from(body.matchAll(YEAR_RE), (m) => m[1]);
  const year = yearMatches.length > 0 ? yearMatches[yearMatches.length - 1] : '';

  let title = '';
  let authors: string[] = [];
  let source = '';
  let type: string | undefined;

  const gbMatch = body.match(GB_TYPE_RE);
  if (gbMatch && gbMatch.index !== undefined) {
    type = gbMatch[1];
    const before = body.slice(0, gbMatch.index).trim();
    const after = body.slice(gbMatch.index + gbMatch[0].length).trim();

    const beforeParts = before.split(/[.。]\s+/).filter(Boolean);
    if (beforeParts.length >= 2) {
      title = beforeParts[beforeParts.length - 1].replace(/[.。\s]+$/, '').trim();
      authors = splitAuthorSegment(beforeParts.slice(0, -1).join(', '));
    } else {
      title = before.replace(/[.。\s]+$/, '').trim();
    }
    source = extractSourceFromTail(after);
  } else {
    const parts = body
      .split(/[.。]\s+/)
      .map((p) => p.replace(/[.。\s]+$/, '').trim())
      .filter(Boolean);

    if (parts.length >= 3) {
      authors = splitAuthorSegment(parts[0]);
      title = parts[1];
      source = extractSourceFromTail(parts.slice(2).join('. '));
    } else if (parts.length === 2) {
      if (/\b(?:19|20)\d{2}\b/.test(parts[1])) {
        title = parts[0];
        source = extractSourceFromTail(parts[1]);
      } else {
        authors = splitAuthorSegment(parts[0]);
        title = parts[1];
      }
    } else {
      title = body;
    }
  }

  const finalTitle = cleanTitleDisplay(title || body);
  const item: ReferenceItem = {
    refIndex,
    title: finalTitle,
    authors,
    source,
    year,
    rawText,
  };
  if (type) {
    item.type = type;
  }
  return item;
}

interface RisBuilder {
  fields: Map<string, string[]>;
  hasRefTag: boolean;
  rawRefLines: string[];
}

function createRisBuilder(): RisBuilder {
  return {
    fields: new Map<string, string[]>(),
    hasRefTag: false,
    rawRefLines: [],
  };
}

function finalizeRisRecord(builder: RisBuilder): PartialPaperInput | null {
  const { fields, hasRefTag, rawRefLines } = builder;
  if (fields.size === 0 && rawRefLines.length === 0) return null;

  const first = (...tags: string[]): string => {
    for (const t of tags) {
      const val = fields.get(t)?.[0]?.trim();
      if (val) return val;
    }
    return '';
  };

  const title = cleanTitleDisplay(first('TI', 'T1', 'CT'));
  const authors = splitRisAuthors([
    ...(fields.get('AU') ?? []),
    ...(fields.get('A1') ?? []),
  ]);
  const rawDate = first('PY', 'Y1');
  const rawDa = first('DA');
  const { year, publishDate } = extractYearAndDate(rawDate || rawDa);
  const finalPubDate =
    publishDate || (rawDa ? rawDa.replace(/\/+$/, '').replace(/[/.]/g, '-') : '');
  const source = first('JF', 'JO', 'T2', 'JA', 'PB');
  const sp = first('SP');
  const ep = first('EP');
  const pages = sp && ep && !sp.includes('-') ? `${sp}-${ep}` : sp || ep;
  const abstractRaw =
    (fields.get('AB') ?? []).join(' ') || (fields.get('N2') ?? []).join(' ');
  const abstract = cleanAbstract(abstractRaw);
  const keywords = splitKeywords(fields.get('KW') ?? []);
  const doi = cleanDoi(first('DO'));
  const detailUrl = first('UR', 'L1');
  const urlMeta = extractCnkiUrlParams(detailUrl);

  if (!title && !doi && !urlMeta.cnkiFilename) {
    return null;
  }

  const record: PartialPaperInput = {
    itemType: first('TY'),
    title,
    authors,
    year,
    publishDate: finalPubDate,
    source,
    volume: first('VL'),
    issue: first('IS'),
    pages,
    doi,
    issn: first('SN'),
    abstract,
    keywords,
    detailUrl,
    ...urlMeta,
  };

  if (hasRefTag && rawRefLines.length > 0) {
    record.references = rawRefLines.map((line, idx) =>
      parseReferenceLine(line, idx + 1),
    );
    record.referenceTotalCount = record.references.length;
  }

  return record;
}

export function parseRis(content: string): PartialPaperInput[] {
  const text = stripBomAndNormalizeEol(content);
  const lines = text.split('\n');
  const results: PartialPaperInput[] = [];

  let builder = createRisBuilder();
  let lastTag: string | null = null;
  let inRefsBlock = false;

  const flush = () => {
    const rec = finalizeRisRecord(builder);
    if (rec) results.push(rec);
    builder = createRisBuilder();
    lastTag = null;
    inRefsBlock = false;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }

    const match = rawLine.match(RIS_TAG_RE);
    if (match) {
      const tag = match[1];
      const value = match[2].trim();

      if (tag === 'ER') {
        flush();
        continue;
      }

      if (tag === 'TY' && (builder.fields.size > 0 || builder.rawRefLines.length > 0)) {
        flush();
      }

      if (tag === 'CR') {
        builder.hasRefTag = true;
        inRefsBlock = true;
        if (value) {
          builder.rawRefLines.push(value);
        }
        lastTag = tag;
        continue;
      }

      if (tag === 'N1') {
        const refHeader = value.match(/^References\s*[:：]\s*(.*)$/i);
        if (refHeader) {
          builder.hasRefTag = true;
          inRefsBlock = true;
          const rest = refHeader[1].trim();
          if (rest) {
            builder.rawRefLines.push(rest);
          }
          lastTag = tag;
          continue;
        }
      }

      inRefsBlock = false;
      const list = builder.fields.get(tag) ?? [];
      list.push(value);
      builder.fields.set(tag, list);
      lastTag = tag;
    } else if (inRefsBlock) {
      builder.rawRefLines.push(trimmed);
    } else if (lastTag !== null) {
      const list = builder.fields.get(lastTag);
      if (list && list.length > 0) {
        list[list.length - 1] = appendContinuation(list[list.length - 1], rawLine);
      }
    }
  }

  if (builder.fields.size > 0 || builder.rawRefLines.length > 0) {
    flush();
  }

  return results;
}

export const risAdapter: ImportAdapter = {
  id: 'ris',
  label: 'RIS 标准引文格式',
  extensions: ['.ris', '.txt'],
  canParse(sample: string, fileName: string): boolean {
    const normalized = stripBomAndNormalizeEol(sample);
    if (/^TY\s{1,2}-/m.test(normalized)) {
      return true;
    }
    return fileName.toLowerCase().endsWith('.ris') && /^[A-Z0-9]{2}\s{1,2}-/m.test(normalized);
  },
  parse: parseRis,
};
