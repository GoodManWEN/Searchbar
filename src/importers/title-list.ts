import { cleanTitleDisplay, matchNormalizedTitle, normalizeForTitleMatch } from '../shared/normalize';

const LEADING_LIST_PREFIX_RE =
  /^(?:(?:\[\d+\]|\(\d+\)|（\d+）|\d+[、)）])\s*|(?:\d+\.|[-•*·])\s+)/;

const PURE_SEPARATOR_RE = /^[-=_*~\s]+$/;

/**
 * Parse a plain-text file containing one paper title per line:
 * - Tolerates blank lines, CRLF/LF, BOM, and separator lines
 * - Strips common leading numbering ("1. ", "[1] ", "1、", "(1) ", "- ")
 * - Deduplicates repeated titles using Myers fuzzy title matching
 */
export function parseTitleListTxt(content: string): string[] {
  const normalized = (content ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');

  const results: string[] = [];
  const seenKeys: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || PURE_SEPARATOR_RE.test(trimmed)) {
      continue;
    }

    const stripped = trimmed.replace(LEADING_LIST_PREFIX_RE, '').trim();
    const cleaned = cleanTitleDisplay(stripped);
    if (!cleaned) continue;

    const matchKey = normalizeForTitleMatch(cleaned);
    if (!matchKey) continue;

    const isDup = seenKeys.some(
      (existingKey) => existingKey === matchKey || matchNormalizedTitle(existingKey, matchKey),
    );
    if (isDup) continue;

    seenKeys.push(matchKey);
    results.push(cleaned);
  }

  return results;
}
