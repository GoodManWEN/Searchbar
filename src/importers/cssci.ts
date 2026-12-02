import type {
  ImportAdapter,
  PartialPaperInput,
  ReferenceItem,
} from '../shared/types';

const RECORD_SPLIT_RE = /\r?\n-{10,}\r?\n/;
const TAG_LINE_RE = /^【([^】]+)】(.*)$/;

function normalizeTagKey(rawKey: string): string {
  return rawKey.replace(/\s+/g, '');
}

function splitSlashList(raw: string): string[] {
  return raw
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Parse CSSCI `【年代卷期】` field formats:
 * - `2024,(8):174-192`
 * - `2024,59(7):54-71`
 * - `2024,(6):43-55,69`
 * - `2024,29(9):48-58,69`
 * - `2024,(12)`
 */
export function parseCssciYearVolIssue(raw: string): {
  year: string;
  volume: string;
  issue: string;
  pages: string;
} {
  const text = raw.trim();
  if (!text) {
    return { year: '', volume: '', issue: '', pages: '' };
  }

  const fullMatch = text.match(
    /^(?<year>\d{4})\s*[,，.]?\s*(?<vol>\d*)\s*(?:[(（](?<iss>[^)）]+)[)）])?\s*(?:[:：]\s*(?<pages>.+))?$/,
  );
  if (fullMatch?.groups) {
    return {
      year: (fullMatch.groups.year ?? '').trim(),
      volume: (fullMatch.groups.vol ?? '').trim(),
      issue: (fullMatch.groups.iss ?? '').trim(),
      pages: (fullMatch.groups.pages ?? '').trim(),
    };
  }

  const yearMatch = text.match(/\b((?:19|20)\d{2})\b/);
  return {
    year: yearMatch?.[1] ?? '',
    volume: '',
    issue: '',
    pages: '',
  };
}

/**
 * Parse a single numbered CSSCI reference line under `【参考文献】`:
 * Examples from real Nanjing University CSSCI exports:
 * - `1.陈光沛.开源社区:研究脉络、知识框架和研究展望.外国经济与管理.2021.(2)`
 * - `15.Alexy,O..Surrendering Control to Gain Advantage....Strategic Management Journal.2018.39(6)`
 * - `19.Boudreau,K. J..Using the Crowd as an Innovation Partner.Harvard Business Review.2013.91(4)`
 * - `1..安徽:砀山梨等县域特色产业获得网商银行免息贷款`
 * - `2.沈家煊.超越主谓结构——对言语法和对言格式.北京:商务印书馆`
 */
export function parseCssciReferenceLine(line: string): ReferenceItem | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  const numMatch = trimmed.match(/^(\d+)\.(.*)$/);
  if (!numMatch) return null;

  const refIndex = Number.parseInt(numMatch[1], 10);
  const body = numMatch[2].trim();
  if (!body) return null;

  let authorRaw = '';
  let rest = body;

  if (body.startsWith('.')) {
    // Authorless reference: `1..安徽:砀山梨...`
    authorRaw = '';
    rest = body.slice(1).trim();
  } else {
    // English author with initial dot(s) terminated by double-dot `..` (e.g. `Alexy,O..`, `Boudreau,K. J..`, `Searle,John R..`)
    const doubleDotIdx = body.indexOf('..');
    const firstDotIdx = body.indexOf('.');
    if (doubleDotIdx > 0 && doubleDotIdx <= 60) {
      // Ensure everything before `..` looks like an author (no CJK sentences or colons)
      const candidateAuthor = body.slice(0, doubleDotIdx + 1).trim();
      if (!candidateAuthor.includes(':') && !candidateAuthor.includes('：')) {
        authorRaw = candidateAuthor;
        rest = body.slice(doubleDotIdx + 2).trim();
      } else if (firstDotIdx > 0) {
        authorRaw = body.slice(0, firstDotIdx).trim();
        rest = body.slice(firstDotIdx + 1).trim();
      }
    } else if (firstDotIdx > 0) {
      authorRaw = body.slice(0, firstDotIdx).trim();
      rest = body.slice(firstDotIdx + 1).trim();
    } else {
      rest = body;
    }
  }

  const authors = authorRaw
    ? authorRaw
        .split(/[/;；、]/)
        .map((a) => a.trim())
        .filter(Boolean)
    : [];

  // Extract trailing year and optional volume/issue (e.g. `.2021.(2)`, `.2018.39(6)`, `.2021.`, `,2016`)
  let year = '';
  let head = rest;

  const trailingYearMatch = head.match(
    /\.((?:19|20)\d{2})(?:\.(?:[\d\s()（）\-—]+)?)?\.?$/,
  );
  if (trailingYearMatch && trailingYearMatch.index !== undefined) {
    year = trailingYearMatch[1];
    head = head.slice(0, trailingYearMatch.index).trim();
  } else {
    const inlineYearMatch = head.match(/[,，]\s*((?:19|20)\d{2})(?:[:：]\d+[-–]\d+)?\s*$/);
    if (inlineYearMatch) {
      year = inlineYearMatch[1];
    }
  }

  // Split title and source/journal/publisher from `head`
  let title = head;
  let source = '';

  // Find candidate separator `.` from right to left that is NOT followed by whitespace
  // (avoids splitting English sentences like `Consumption. Does ICT` or initials like `B. V.`)
  const splitCandidates: number[] = [];
  for (let i = 1; i < head.length - 1; i += 1) {
    if (head[i] === '.' && head[i + 1] !== ' ' && head[i - 1] !== '.') {
      splitCandidates.push(i);
    }
  }

  if (splitCandidates.length > 0) {
    // Prefer the last separator whose right side isn't a tiny abbreviation or year-like token
    let splitIdx = splitCandidates[splitCandidates.length - 1];
    for (let k = splitCandidates.length - 1; k >= 0; k -= 1) {
      const idx = splitCandidates[k];
      const right = head.slice(idx + 1).trim();
      const left = head.slice(0, idx).trim();
      if (right.length >= 2 && left.length >= 2) {
        splitIdx = idx;
        break;
      }
    }
    const candTitle = head.slice(0, splitIdx).trim();
    const candSource = head.slice(splitIdx + 1).trim();
    if (candTitle) {
      title = candTitle;
      source = candSource;
    }
  }

  title = title.replace(/\.+$/, '').trim() || body;
  source = source.replace(/\.+$/, '').trim();

  return {
    refIndex: Number.isFinite(refIndex) ? refIndex : undefined,
    title,
    authors,
    source,
    year,
    rawText: body,
  };
}

function parseSingleCssciBlock(block: string): PartialPaperInput | null {
  const lines = block.split(/\r?\n/);

  let title = '';
  let englishTitle = '';
  let authors: string[] = [];
  let fund = '';
  let source = '';
  let institutions: string[] = [];
  let clcCode = '';
  let year = '';
  let volume = '';
  let issue = '';
  let pages = '';
  let keywords: string[] = [];

  let inReferences = false;
  let hasReferencesTag = false;
  const refLines: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const tagMatch = line.match(TAG_LINE_RE);
    if (tagMatch) {
      const key = normalizeTagKey(tagMatch[1]);
      const val = tagMatch[2].trim();
      inReferences = false;

      switch (key) {
        case '来源篇名':
          title = val;
          break;
        case '英文篇名':
          englishTitle = val;
          break;
        case '来源作者':
          authors = splitSlashList(val);
          break;
        case '第一作者':
          if (authors.length === 0 && val) authors = [val];
          break;
        case '基金':
          fund = val;
          break;
        case '期刊':
        case '来源期刊':
          source = val;
          break;
        case '机构名称':
          institutions = splitSlashList(val);
          break;
        case '第一机构':
          if (institutions.length === 0 && val) institutions = [val];
          break;
        case '中图类号':
          clcCode = val;
          break;
        case '年代卷期': {
          const parsed = parseCssciYearVolIssue(val);
          year = parsed.year;
          volume = parsed.volume;
          issue = parsed.issue;
          pages = parsed.pages;
          break;
        }
        case '关键词':
          keywords = splitSlashList(val);
          break;
        case '参考文献':
          hasReferencesTag = true;
          inReferences = true;
          if (val) refLines.push(val);
          break;
        default:
          break;
      }
      continue;
    }

    if (inReferences) {
      refLines.push(line);
    }
  }

  if (!title) return null;

  const input: PartialPaperInput = {
    itemType: 'journalArticle',
    title,
    authors,
    source,
    year,
    volume,
    issue,
    pages,
    fund,
    keywords,
  };

  if (englishTitle) input.englishTitle = englishTitle;
  if (institutions.length > 0) input.institutions = institutions;
  if (clcCode) input.clcCode = clcCode;

  if (hasReferencesTag) {
    const refs = refLines
      .map(parseCssciReferenceLine)
      .filter((r): r is ReferenceItem => r !== null);
    input.references = refs;
    input.referenceTotalCount = refs.length;
  }

  return input;
}

export const cssciAdapter: ImportAdapter = {
  id: 'cssci',
  label: '南大 CSSCI 引文导出 (.txt)',
  extensions: ['.txt'],
  canParse(sample: string): boolean {
    return (
      sample.includes('【来源篇名】') ||
      (sample.includes('CSSCI') && sample.includes('【参考文献】'))
    );
  },
  parse(content: string): PartialPaperInput[] {
    const normalized = content.replace(/^\uFEFF/, '');
    const blocks = normalized.split(RECORD_SPLIT_RE);
    const results: PartialPaperInput[] = [];

    for (const block of blocks) {
      if (!block.includes('【来源篇名】')) continue;
      const parsed = parseSingleCssciBlock(block);
      if (parsed) {
        results.push(parsed);
      }
    }

    return results;
  },
};
