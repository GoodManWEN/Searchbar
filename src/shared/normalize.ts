import type { ConfirmableSlot, PaperRecord, TargetMode } from './types';

export {
  editDistance,
  matchNormalizedTitle,
  matchTitle,
  normalizeForTitleMatch,
} from './title-match';

const TRAILING_BADGE_RE =
  /(?:\s*[\[\(（【]?(?:网络首发|增强出版|优先出版|免费)[\]\)）】]?)+$/;

const SUP_SUB_TAG_RE = /<\/?su[bp]\b[^>]*>/gi;

const FULLWIDTH_ASCII_RE = /[\uFF01-\uFF5E]/g;

const PUNCT_AND_SPACE_RE = /[\p{P}\p{S}\s\u200B-\u200D\uFEFF]+/gu;

/**
 * Deterministic 4-state slot indicator:
 * - 'filled'          (✓): populated with actual content
 * - 'skipped'         (/): intentionally not requested by current mode (e.g. references in tka_only)
 * - 'confirmed_empty' (×): fetched detail page and confirmed absent / 0 items
 * - 'missing'         (○): still pending fetch
 */
export type SlotState = 'filled' | 'skipped' | 'confirmed_empty' | 'missing';

export interface PaperSlotSummary {
  title: SlotState;
  authors: SlotState;
  sourceYear: SlotState;
  abstract: SlotState;
  keywords: SlotState;
  references: SlotState;
}

/**
 * Clean a paper title for human display:
 * - trims outer whitespace
 * - collapses internal whitespace runs into a single space
 * - strips trailing CNKI badge suffixes (网络首发 / 增强出版 / 优先出版 / 免费)
 */
export function cleanTitleDisplay(title: string): string {
  const collapsed = (title ?? '').replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  return collapsed.replace(TRAILING_BADGE_RE, '').trim();
}

/**
 * Normalize a paper title into a cross-source matching key:
 * - runs cleanTitleDisplay
 * - removes <sup>/<sub> HTML tags (preserving inner text like CO2 / PM2.5)
 * - converts full-width ASCII & full-width space to half-width
 * - removes all Chinese/English punctuation, symbols, and whitespace
 * - lowercases
 */
export function normalizeTitle(title: string): string {
  const cleaned = cleanTitleDisplay(title)
    .replace(SUP_SUB_TAG_RE, '')
    .replace(FULLWIDTH_ASCII_RE, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
    )
    .replace(/\u3000/g, ' ');
  return cleaned.replace(PUNCT_AND_SPACE_RE, '').toLowerCase();
}

/**
 * Build the primary IndexedDB uid:
 * - 'cnki:<UPPERCASE_FILENAME>' when cnkiFilename is non-empty
 * - 'norm:<normKey>' otherwise
 */
export function buildUid(
  cnkiFilename: string | undefined,
  normKey: string,
): string {
  const fn = cnkiFilename?.trim();
  if (fn) {
    return `cnki:${fn.toUpperCase()}`;
  }
  return `norm:${normKey}`;
}

export function isConfirmedEmpty(
  record: PaperRecord,
  slot: ConfirmableSlot,
): boolean {
  return Boolean(record.confirmedEmptyFields?.includes(slot));
}

export function hasAbstractOrConfirmed(record: PaperRecord): boolean {
  return record.abstract.trim().length > 0 || isConfirmedEmpty(record, 'abstract');
}

export function hasReferencesOrConfirmed(record: PaperRecord): boolean {
  return record.references !== null || isConfirmedEmpty(record, 'references');
}

/**
 * Whether at least one deep-content slot (abstract, keywords, or references)
 * has already been populated (e.g., via CSSCI / NoteExpress / EndNote / RIS import).
 */
export function hasAnyDeepSlot(record: PaperRecord): boolean {
  return (
    record.abstract.trim().length > 0 ||
    record.keywords.length > 0 ||
    record.references !== null ||
    (record.confirmedEmptyFields?.length ?? 0) > 0
  );
}

/**
 * Inspect individual placeholder slot readiness against the active TargetMode.
 * - 'filled'          (✓): data present
 * - 'skipped'         (/): user intentionally opted not to fetch this slot (e.g. references in tka_only)
 * - 'confirmed_empty' (×): fetched from CNKI detail page and confirmed absent
 * - 'missing'         (○): not fetched yet
 */
export function getPaperSlotSummary(
  record: PaperRecord,
  mode: TargetMode = 'full',
): PaperSlotSummary {
  const refState: SlotState =
    record.references !== null
      ? record.references.length > 0
        ? 'filled'
        : 'confirmed_empty'
      : isConfirmedEmpty(record, 'references')
        ? 'confirmed_empty'
        : mode === 'tka_only'
          ? 'skipped'
          : 'missing';

  return {
    title: record.title.trim() ? 'filled' : 'missing',
    authors: record.authors.length > 0 ? 'filled' : 'missing',
    sourceYear:
      record.source.trim() || record.year.trim() ? 'filled' : 'missing',
    abstract: record.abstract.trim()
      ? 'filled'
      : isConfirmedEmpty(record, 'abstract')
        ? 'confirmed_empty'
        : 'missing',
    keywords:
      record.keywords.length > 0
        ? 'filled'
        : isConfirmedEmpty(record, 'keywords')
          ? 'confirmed_empty'
          : 'missing',
    references: refState,
  };
}

/**
 * Determine whether a paper still needs detail-page crawling under the given target mode.
 */
export function needsFetch(record: PaperRecord, mode: TargetMode): boolean {
  if (mode === 'tka_only') {
    return !hasAbstractOrConfirmed(record);
  }
  return !hasAbstractOrConfirmed(record) || !hasReferencesOrConfirmed(record);
}

/**
 * Recompute a paper's 3-state completeness status against the current TargetMode:
 * - All required slots filled (or confirmed empty) -> 'done'
 * - Missing required slots, but >= 1 deep slot already populated -> 'partial'
 * - Missing required slots and 0 deep slots populated -> 'pending'
 * - Active 'fetching' / 'failed' operational states are preserved unless now complete
 */
export function recomputeRecordStatus(
  record: PaperRecord,
  mode: TargetMode,
): PaperRecord {
  if (!needsFetch(record, mode)) {
    const next: PaperRecord = { ...record, status: 'done' };
    delete next.errorMsg;
    return next;
  }

  if (record.status === 'fetching' || record.status === 'failed') {
    return { ...record };
  }

  const nextStatus = hasAnyDeepSlot(record) ? 'partial' : 'pending';
  return { ...record, status: nextStatus };
}
