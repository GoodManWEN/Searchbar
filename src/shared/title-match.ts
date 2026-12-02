/**
 * Academic paper title fuzzy matcher — faithful TypeScript port of the user's
 * Myers(1999) bit-parallel edit distance + contiguous edit-script shape matcher.
 *
 * Symmetric decision chain:
 *  1. Normalized equality -> true
 *  2. Length diff > k -> false
 *  3. Guard digit / ordinal / direction multiset mismatch -> false
 *  4. Character-bag lower bound > k -> false
 *  5. Common prefix/suffix stripped; adjacent 2-char transposition -> true
 *  6. Myers bit-parallel edit distance (with cutoff k) > k -> false
 *  7. Edit script contiguous block shape discrimination:
 *     - Single-edit block -> true
 *     - Pure insert/delete block of length <= 3 -> true
 *     - Block of length >= 2 containing any substitution -> false (whole-word replacement)
 *     - Pure insert/delete block of length > 3 -> false (structural truncation)
 *  where k = max(2, min(kCap, floor(tau * max(len(a), len(b)))))
 */

const TRAILING_BADGE_RE =
  /(?:\s*[\[\(（【]?(?:网络首发|增强出版|优先出版|免费)[\]\)）】]?)+$/;

const SUP_SUB_TAG_RE = /<\/?su[bp]\b[^>]*>/gi;

const ALNUM_CHAR_RE = /[\p{L}\p{N}]/u;

const NUM_FOLD_MAP: Record<string, string> = {
  〇: '0',
  一: '1',
  二: '2',
  三: '3',
  四: '4',
  五: '5',
  六: '6',
  七: '7',
  八: '8',
  九: '9',
};

const GUARD_CHARS = new Set([
  ...'0123456789一二三四五六七八九十百千上下',
]);

/**
 * Normalize a paper title for fuzzy matching:
 * - Strip trailing CNKI publication badges and <sup>/<sub> tags
 * - NFKC + lowercase (casefold equivalent for academic titles)
 * - Keep only Unicode letters and numbers (alnum)
 * - Fold Chinese numerals 〇一二三四五六七八九 -> 0-9 ("（一）" == "(1)")
 */
export function normalizeForTitleMatch(raw: string): string {
  const preCleaned = (raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(TRAILING_BADGE_RE, '')
    .trim()
    .replace(SUP_SUB_TAG_RE, '');

  const nfkc = preCleaned.normalize('NFKC').toLowerCase();
  let out = '';
  for (const ch of nfkc) {
    if (ALNUM_CHAR_RE.test(ch)) {
      out += NUM_FOLD_MAP[ch] ?? ch;
    }
  }
  return out;
}

/**
 * Myers (1999) bit-parallel edit distance using BigInt (arbitrary title lengths).
 * If `k` is provided, aborts early and returns `k + 1` whenever ED(a, b) > k.
 */
export function editDistance(a: string, b: string, k?: number): number {
  let sa = Array.from(a);
  let sb = Array.from(b);
  if (sa.length > sb.length) {
    const tmp = sa;
    sa = sb;
    sb = tmp;
  }

  const m = sa.length;
  const n = sb.length;
  const limit = k === undefined ? n : k;

  if (m === 0) {
    return n <= limit ? n : limit + 1;
  }

  const peq = new Map<string, bigint>();
  for (let i = 0; i < m; i += 1) {
    const ch = sa[i];
    peq.set(ch, (peq.get(ch) ?? 0n) | (1n << BigInt(i)));
  }

  const mask = (1n << BigInt(m)) - 1n;
  const last = 1n << BigInt(m - 1);
  let pv = mask;
  let mv = 0n;
  let score = m;

  for (let j = 0; j < n; j += 1) {
    const eq = peq.get(sb[j]) ?? 0n;
    const xv = eq | mv;
    const xh = (((eq & pv) + pv) ^ pv) | eq;
    let ph = mv | (~(xh | pv) & mask);
    let mh = pv & xh;

    if ((ph & last) !== 0n) {
      score += 1;
    } else if ((mh & last) !== 0n) {
      score -= 1;
    }

    if (score - (n - j - 1) > limit) {
      return limit + 1;
    }

    ph = ((ph << 1n) | 1n) & mask;
    mh = (mh << 1n) & mask;
    pv = (mh | ~(xv | ph)) & mask;
    mv = ph & xv & mask;
  }

  return score <= limit ? score : limit + 1;
}

/**
 * Exact DP edit script backtrack returning operation sequence ('M' | 'S' | 'D' | 'I').
 * Only called on the short stripped diff window after passing Myers cutoff.
 */
function computeEditScript(a: string[], b: string[]): string[] {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () =>
    new Array<number>(n + 1).fill(0),
  );

  for (let i = 1; i <= m; i += 1) dp[i][0] = i;
  for (let j = 1; j <= n; j += 1) dp[0][j] = j;

  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const subCost = dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      const delCost = dp[i - 1][j] + 1;
      const insCost = dp[i][j - 1] + 1;
      dp[i][j] = Math.min(delCost, insCost, subCost);
    }
  }

  const ops: string[] = [];
  let i = m;
  let j = n;
  while (i > 0 || j > 0) {
    if (
      i > 0 &&
      j > 0 &&
      dp[i][j] === dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
    ) {
      ops.push(a[i - 1] === b[j - 1] ? 'M' : 'S');
      i -= 1;
      j -= 1;
    } else if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
      ops.push('D');
      i -= 1;
    } else {
      ops.push('I');
      j -= 1;
    }
  }

  ops.reverse();
  return ops;
}

function getSortedGuardKey(chars: string[]): string {
  const guards: string[] = [];
  for (const ch of chars) {
    if (GUARD_CHARS.has(ch)) {
      guards.push(ch);
    }
  }
  guards.sort();
  return guards.join('');
}

/**
 * Core symmetric title matcher on pre-normalized strings (from `normalizeForTitleMatch`).
 */
export function matchNormalizedTitle(
  na: string,
  nb: string,
  tau = 0.1,
  kCap = 4,
): boolean {
  if (!na || !nb) return false;
  if (na === nb) return true;

  const ca = Array.from(na);
  const cb = Array.from(nb);
  const la = ca.length;
  const lb = cb.length;

  const k = Math.max(2, Math.min(kCap, Math.floor(tau * Math.max(la, lb))));
  if (Math.abs(la - lb) > k) {
    return false;
  }

  if (getSortedGuardKey(ca) !== getSortedGuardKey(cb)) {
    return false;
  }

  // Character-bag lower bound: sum of positive count diffs <= ED
  const countsA = new Map<string, number>();
  for (const ch of ca) {
    countsA.set(ch, (countsA.get(ch) ?? 0) + 1);
  }
  const countsB = new Map<string, number>();
  for (const ch of cb) {
    countsB.set(ch, (countsB.get(ch) ?? 0) + 1);
  }
  let d1 = 0;
  for (const [ch, cntA] of countsA.entries()) {
    const diff = cntA - (countsB.get(ch) ?? 0);
    if (diff > 0) d1 += diff;
  }
  if (Math.max(d1, d1 + lb - la) > k) {
    return false;
  }

  // Strip common prefix and suffix to isolate the difference window
  let i = 0;
  while (i < la && i < lb && ca[i] === cb[i]) {
    i += 1;
  }
  let j = 0;
  while (j < la - i && j < lb - i && ca[la - 1 - j] === cb[lb - 1 - j]) {
    j += 1;
  }

  const ma = ca.slice(i, la - j);
  const mb = cb.slice(i, lb - j);

  // Adjacent 2-character transposition (e.g., 研究 <-> 究研)
  if (
    ma.length === 2 &&
    mb.length === 2 &&
    ma[0] === mb[1] &&
    ma[1] === mb[0]
  ) {
    return true;
  }

  if (editDistance(na, nb, k) > k) {
    return false;
  }

  // Contiguous edit-block shape discrimination
  const ops = computeEditScript(ma, mb);
  ops.push('M');

  let run = 0;
  let runSubs = 0;
  for (const op of ops) {
    if (op === 'M') {
      if (run >= 2 && (runSubs > 0 || run > 3)) {
        return false;
      }
      run = 0;
      runSubs = 0;
    } else {
      run += 1;
      if (op === 'S') {
        runSubs += 1;
      }
    }
  }

  return true;
}

/**
 * Determine whether two raw paper titles refer to the same publication.
 */
export function matchTitle(
  a: string,
  b: string,
  tau = 0.1,
  kCap = 4,
): boolean {
  return matchNormalizedTitle(
    normalizeForTitleMatch(a),
    normalizeForTitleMatch(b),
    tau,
    kCap,
  );
}
