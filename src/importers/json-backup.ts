import { cleanTitleDisplay } from '../shared/normalize';
import type {
  ImportAdapter,
  PartialPaperInput,
  ReferenceItem,
} from '../shared/types';

function asString(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

function asStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter(Boolean);
}

function parseReferenceItem(raw: unknown, fallbackIndex: number): ReferenceItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const title = cleanTitleDisplay(asString(obj.title));
  const rawText = asString(obj.rawText);
  if (!title && !rawText) return null;

  const item: ReferenceItem = {
    refIndex: typeof obj.refIndex === 'number' ? obj.refIndex : fallbackIndex,
    title: title || rawText,
    authors: asStringArray(obj.authors),
    source: asString(obj.source),
    year: asString(obj.year),
  };

  const date = asString(obj.date);
  if (date) item.date = date;
  const type = asString(obj.type);
  if (type) item.type = type;
  const cnkiFilename = asString(obj.cnkiFilename);
  if (cnkiFilename) item.cnkiFilename = cnkiFilename;
  const cnkiProduct = asString(obj.cnkiProduct);
  if (cnkiProduct) item.cnkiProduct = cnkiProduct;
  const url = asString(obj.url);
  if (url) item.url = url;
  const citationCount = asString(obj.citationCount);
  if (citationCount) item.citationCount = citationCount;
  if (rawText) item.rawText = rawText;

  return item;
}

function mapJsonObjectToPaperInput(raw: unknown): PartialPaperInput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const title = cleanTitleDisplay(asString(obj.title));
  const cnkiFilename = asString(obj.cnkiFilename);
  const doi = asString(obj.doi);
  if (!title && !cnkiFilename && !doi) {
    return null;
  }

  const input: PartialPaperInput = {
    cnkiFilename,
    cnkiDbname: asString(obj.cnkiDbname),
    cnkiDbcode: asString(obj.cnkiDbcode),
    cnkiExportId: asString(obj.cnkiExportId),
    detailUrl: asString(obj.detailUrl),
    itemType: asString(obj.itemType),
    title,
    authors: asStringArray(obj.authors),
    year: asString(obj.year),
    publishDate: asString(obj.publishDate),
    source: asString(obj.source),
    volume: asString(obj.volume),
    issue: asString(obj.issue),
    pages: asString(obj.pages),
    doi,
    issn: asString(obj.issn),
    fund: asString(obj.fund),
    abstract: asString(obj.abstract),
    keywords: asStringArray(obj.keywords),
    citationCount: asString(obj.citationCount),
    downloadCount: asString(obj.downloadCount),
  };

  if (Array.isArray(obj.references)) {
    const refs: ReferenceItem[] = [];
    for (let i = 0; i < obj.references.length; i += 1) {
      const parsed = parseReferenceItem(obj.references[i], i + 1);
      if (parsed) refs.push(parsed);
    }
    // Preserve explicit empty array [] vs null/undefined
    input.references = refs;
  }

  if (typeof obj.referenceTotalCount === 'number') {
    input.referenceTotalCount = obj.referenceTotalCount;
  }

  return input;
}

export function parseJsonBackup(content: string): PartialPaperInput[] {
  const trimmed = content.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return [];

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed
        .map(mapJsonObjectToPaperInput)
        .filter((item): item is PartialPaperInput => item !== null);
    }
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if (Array.isArray(obj.papers)) {
        return obj.papers
          .map(mapJsonObjectToPaperInput)
          .filter((item): item is PartialPaperInput => item !== null);
      }
      const single = mapJsonObjectToPaperInput(obj);
      return single ? [single] : [];
    }
    return [];
  } catch {
    // Fallback: try JSON Lines (.jsonl / .ndjson)
    const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const items: PartialPaperInput[] = [];
    let validJsonLines = 0;

    for (const line of lines) {
      try {
        const parsedLine: unknown = JSON.parse(line);
        validJsonLines += 1;
        const mapped = mapJsonObjectToPaperInput(parsedLine);
        if (mapped) items.push(mapped);
      } catch {
        // Ignore non-JSON lines if other lines succeed
      }
    }

    if (validJsonLines === 0) {
      throw new Error('Invalid JSON / JSONL backup format');
    }
    return items;
  }
}

export const jsonBackupAdapter: ImportAdapter = {
  id: 'json-backup',
  label: 'JSON / JSONL 备份',
  extensions: ['.json', '.jsonl', '.ndjson'],
  canParse(sample: string, fileName: string): boolean {
    const trimmed = sample.replace(/^\uFEFF/, '').trim();
    if (!trimmed) return false;
    // Exclude NoteExpress syntax like "{Reference Type}: ..."
    if (/^\{[A-Za-z\s]+\}\s*:/m.test(trimmed)) {
      return false;
    }
    const lowerName = fileName.toLowerCase();
    const isJsonExt =
      lowerName.endsWith('.json') ||
      lowerName.endsWith('.jsonl') ||
      lowerName.endsWith('.ndjson');
    if (isJsonExt) {
      return trimmed.startsWith('[') || trimmed.startsWith('{');
    }
    return /^(?:\[|\{\s*(?:"|\}))/.test(trimmed);
  },
  parse: parseJsonBackup,
};
