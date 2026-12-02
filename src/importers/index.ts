import type {
  ImportAdapter,
  ImportSummary,
  PartialPaperInput,
  TargetMode,
} from '../shared/types';
import { mergeImportedPapers } from '../storage/db';
import { cnkiCustomAdapter } from './cnki-custom';
import { cnkiEndnoteAdapter, cnkiNoteExpressAdapter } from './cnki-refer';
import { cssciAdapter } from './cssci';
import { jsonBackupAdapter } from './json-backup';
import { risAdapter } from './ris';

export const IMPORT_ADAPTERS: ImportAdapter[] = [
  jsonBackupAdapter,
  cssciAdapter,
  cnkiCustomAdapter,
  risAdapter,
  cnkiNoteExpressAdapter,
  cnkiEndnoteAdapter,
];

/**
 * Decode binary file buffer with strict UTF-8 first (stripping BOM),
 * falling back to GB18030 for legacy CNKI Windows exports.
 */
export function decodeFileBuffer(buffer: ArrayBuffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true })
      .decode(buffer)
      .replace(/^\uFEFF/, '');
  } catch {
    return new TextDecoder('gb18030')
      .decode(buffer)
      .replace(/^\uFEFF/, '');
  }
}

export interface ParsedExternalTextResult {
  adapter: ImportAdapter | null;
  items: PartialPaperInput[];
}

export function parseExternalText(
  content: string,
  fileName: string,
): ParsedExternalTextResult {
  const cleaned = content.replace(/^\uFEFF/, '');
  const sample = cleaned.slice(0, 4096);
  const adapter =
    IMPORT_ADAPTERS.find((candidate) => candidate.canParse(sample, fileName)) ??
    null;

  if (!adapter) {
    return { adapter: null, items: [] };
  }

  return {
    adapter,
    items: adapter.parse(cleaned),
  };
}

export interface ImportExternalOptions {
  /** When true, only update papers already present in the queue and discard unmatched ones */
  updateExistingOnly?: boolean;
}

export async function importExternalFiles(
  files: Array<{ name: string; buffer: ArrayBuffer }>,
  mode: TargetMode,
  options?: ImportExternalOptions,
): Promise<ImportSummary> {
  const adaptersSet = new Set<string>();
  const errors: string[] = [];
  const allInputs: PartialPaperInput[] = [];

  for (const file of files) {
    try {
      const text = decodeFileBuffer(file.buffer);
      const { adapter, items } = parseExternalText(text, file.name);
      if (!adapter) {
        errors.push(`无法识别文件格式: ${file.name}`);
        continue;
      }
      adaptersSet.add(adapter.id);
      if (items.length === 0) {
        errors.push(`文件未解析出有效文献: ${file.name}`);
        continue;
      }
      allInputs.push(...items);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      errors.push(`${file.name}: ${message}`);
    }
  }

  let merged = 0;
  let inserted = 0;
  let skippedDone = 0;
  let ignoredUnmatched = 0;

  if (allInputs.length > 0) {
    const res = await mergeImportedPapers(allInputs, mode, {
      updateExistingOnly: options?.updateExistingOnly,
    });
    merged = res.merged;
    inserted = res.inserted;
    skippedDone = res.skippedDone;
    ignoredUnmatched = res.ignoredUnmatched;
  }

  return {
    totalParsed: allInputs.length,
    merged,
    inserted,
    skippedDone,
    ignoredUnmatched,
    adaptersUsed: Array.from(adaptersSet),
    errors,
  };
}
