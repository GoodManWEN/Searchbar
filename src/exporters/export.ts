import { buildUid, cleanTitleDisplay, normalizeTitle } from '../shared/normalize';
import type {
  CitationGraphExport,
  ExportArtifact,
  ExportFormat,
  PaperRecord,
  ReferenceItem,
  TopCitedReference,
} from '../shared/types';

interface InternalNode {
  id: string;
  normKey: string;
  kind: 'seed' | 'reference' | 'both';
  title: string;
  authors: string[];
  year: string;
  source: string;
  cnkiFilename?: string;
  url?: string;
  inDegree: number;
  citedByUids: string[];
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatExportTimestamp(date = new Date()): string {
  const yyyy = date.getFullYear();
  const mm = pad2(date.getMonth() + 1);
  const dd = pad2(date.getDate());
  const hh = pad2(date.getHours());
  const min = pad2(date.getMinutes());
  return `${yyyy}${mm}${dd}-${hh}${min}`;
}

export function buildCitationGraph(papers: PaperRecord[]): CitationGraphExport {
  const nodeMap = new Map<string, InternalNode>();
  const byFilename = new Map<string, string>();
  const byNormKey = new Map<string, string>();

  // Step 1: Register all seed papers first
  for (const paper of papers) {
    const cleanTitle = cleanTitleDisplay(paper.title);
    const normKey = paper.normKey || normalizeTitle(cleanTitle);
    const id = paper.uid || buildUid(paper.cnkiFilename, normKey);
    const fnUpper = paper.cnkiFilename?.trim().toUpperCase() || '';

    if (!nodeMap.has(id)) {
      const node: InternalNode = {
        id,
        normKey,
        kind: 'seed',
        title: cleanTitle || paper.title,
        authors: [...paper.authors],
        year: paper.year,
        source: paper.source,
        inDegree: 0,
        citedByUids: [],
      };
      if (paper.cnkiFilename?.trim()) {
        node.cnkiFilename = paper.cnkiFilename.trim();
      }
      if (paper.detailUrl?.trim()) {
        node.url = paper.detailUrl.trim();
      }
      nodeMap.set(id, node);
    }

    if (fnUpper && !byFilename.has(fnUpper)) {
      byFilename.set(fnUpper, id);
    }
    if (normKey && !byNormKey.has(normKey)) {
      byNormKey.set(normKey, id);
    }
  }

  // Step 2: Walk references of each seed paper and aggregate edges & nodes
  const edges: CitationGraphExport['edges'] = [];

  for (const paper of papers) {
    if (!Array.isArray(paper.references) || paper.references.length === 0) {
      continue;
    }

    const seenTargetsForSeed = new Set<string>();

    for (const ref of paper.references) {
      const refTitle = cleanTitleDisplay(ref.title || ref.rawText || '');
      const refNormKey = normalizeTitle(refTitle);
      const refFn = ref.cnkiFilename?.trim() || '';
      const refFnUpper = refFn.toUpperCase();

      if (!refFnUpper && !refNormKey) {
        continue;
      }

      let targetId: string | undefined;
      if (refFnUpper && byFilename.has(refFnUpper)) {
        targetId = byFilename.get(refFnUpper);
      } else if (refNormKey && byNormKey.has(refNormKey)) {
        targetId = byNormKey.get(refNormKey);
      }

      let targetNode: InternalNode;
      if (targetId && nodeMap.has(targetId)) {
        targetNode = nodeMap.get(targetId)!;
        if (targetNode.kind === 'seed') {
          targetNode.kind = 'both';
        }
        // Enrich missing metadata on existing node
        if (!targetNode.cnkiFilename && refFn) {
          targetNode.cnkiFilename = refFn;
          if (!byFilename.has(refFnUpper)) {
            byFilename.set(refFnUpper, targetNode.id);
          }
        }
        if (targetNode.authors.length === 0 && ref.authors.length > 0) {
          targetNode.authors = [...ref.authors];
        }
        if (!targetNode.year && ref.year) {
          targetNode.year = ref.year;
        }
        if (!targetNode.source && ref.source) {
          targetNode.source = ref.source;
        }
        if (!targetNode.url && ref.url) {
          targetNode.url = ref.url;
        }
      } else {
        const newId = buildUid(refFn || undefined, refNormKey);
        targetNode = {
          id: newId,
          normKey: refNormKey || refFn.toLowerCase(),
          kind: 'reference',
          title: refTitle,
          authors: [...ref.authors],
          year: ref.year || '',
          source: ref.source || '',
          inDegree: 0,
          citedByUids: [],
        };
        if (refFn) {
          targetNode.cnkiFilename = refFn;
          byFilename.set(refFnUpper, newId);
        }
        if (ref.url) {
          targetNode.url = ref.url;
        }
        if (refNormKey && !byNormKey.has(refNormKey)) {
          byNormKey.set(refNormKey, newId);
        }
        nodeMap.set(newId, targetNode);
      }

      if (seenTargetsForSeed.has(targetNode.id)) {
        continue;
      }
      seenTargetsForSeed.add(targetNode.id);

      targetNode.inDegree += 1;
      targetNode.citedByUids.push(paper.uid);

      edges.push({
        sourceUid: paper.uid,
        targetId: targetNode.id,
        targetTitle: targetNode.title,
        targetYear: targetNode.year,
      });
    }
  }

  // Step 3: Build TopCitedReference list strictly sorted by citedBySeedCount desc
  const topCitedReferences: TopCitedReference[] = [];
  for (const node of nodeMap.values()) {
    if (node.inDegree > 0) {
      const topItem: TopCitedReference = {
        normKey: node.normKey,
        title: node.title,
        authors: node.authors,
        source: node.source,
        year: node.year,
        citedBySeedCount: node.inDegree,
        citedByUids: node.citedByUids,
      };
      if (node.cnkiFilename) {
        topItem.cnkiFilename = node.cnkiFilename;
      }
      if (node.url) {
        topItem.url = node.url;
      }
      topCitedReferences.push(topItem);
    }
  }

  topCitedReferences.sort((a, b) => {
    if (b.citedBySeedCount !== a.citedBySeedCount) {
      return b.citedBySeedCount - a.citedBySeedCount;
    }
    const yearA = a.year || '9999';
    const yearB = b.year || '9999';
    if (yearA !== yearB) {
      return yearA.localeCompare(yearB);
    }
    return a.title.localeCompare(b.title);
  });

  const nodes: CitationGraphExport['nodes'] = Array.from(nodeMap.values())
    .sort((a, b) => b.inDegree - a.inDegree || a.title.localeCompare(b.title))
    .map((n) => {
      const out: CitationGraphExport['nodes'][number] = {
        id: n.id,
        kind: n.kind,
        title: n.title,
        authors: n.authors,
        year: n.year,
        source: n.source,
        inDegree: n.inDegree,
      };
      if (n.cnkiFilename) {
        out.cnkiFilename = n.cnkiFilename;
      }
      return out;
    });

  return {
    exportedAt: new Date().toISOString(),
    seedCount: papers.length,
    uniqueReferenceCount: topCitedReferences.length,
    edgeCount: edges.length,
    nodes,
    edges,
    topCitedReferences,
  };
}

function formatReferenceLine(ref: ReferenceItem, idx: number): string {
  const num = ref.refIndex ?? idx + 1;
  if (ref.rawText && !ref.title) {
    return `[${num}] ${ref.rawText}`;
  }
  const parts: string[] = [];
  if (ref.authors.length > 0) {
    parts.push(`${ref.authors.join(', ')}.`);
  }
  const titlePart = ref.type ? `${ref.title}[${ref.type}].` : `${ref.title}.`;
  parts.push(titlePart);
  if (ref.source) {
    parts.push(ref.year ? `${ref.source}, ${ref.year}.` : `${ref.source}.`);
  } else if (ref.year) {
    parts.push(`${ref.year}.`);
  }
  return `[${num}] ${parts.join(' ')}`;
}

function formatPaperCard(paper: PaperRecord, index: number): string {
  const lines: string[] = [];
  lines.push(`==================== [${index + 1}] ====================`);
  lines.push(`题名: ${paper.title || '(无题名)'}`);
  lines.push(
    `作者: ${paper.authors.length > 0 ? paper.authors.join('; ') : '未知'}`,
  );

  const venueParts: string[] = [];
  if (paper.year) venueParts.push(paper.year);
  if (paper.source) venueParts.push(paper.source);
  const issueParts: string[] = [];
  if (paper.volume) issueParts.push(`Vol.${paper.volume}`);
  if (paper.issue) issueParts.push(`No.${paper.issue}`);
  if (paper.pages) issueParts.push(`pp.${paper.pages}`);
  if (issueParts.length > 0) venueParts.push(issueParts.join(', '));
  lines.push(`年份/来源: ${venueParts.join(' | ') || '未知'}`);

  if (paper.itemType) {
    lines.push(`类型: ${paper.itemType}`);
  }
  if (paper.doi) {
    lines.push(`DOI: ${paper.doi}`);
  }
  if (paper.fund) {
    lines.push(`基金: ${paper.fund}`);
  }
  if (paper.keywords.length > 0) {
    lines.push(`关键词: ${paper.keywords.join('; ')}`);
  }

  lines.push(`摘要: ${paper.abstract || '(暂无摘要)'}`);

  if (paper.references === null) {
    lines.push('参考文献: (未抓取)');
  } else if (paper.references.length === 0) {
    lines.push('参考文献 (0): (无参考文献)');
  } else {
    lines.push(`参考文献 (${paper.references.length}):`);
    for (let i = 0; i < paper.references.length; i += 1) {
      lines.push(`  ${formatReferenceLine(paper.references[i], i)}`);
    }
  }

  return lines.join('\n');
}

export function exportPapersAs(
  papers: PaperRecord[],
  format: ExportFormat,
): ExportArtifact {
  const ts = formatExportTimestamp();

  switch (format) {
    case 'json':
      return {
        filename: `cnki-papers-${ts}.json`,
        mimeType: 'application/json;charset=utf-8',
        content: JSON.stringify(papers, null, 2),
      };

    case 'graph-json':
      return {
        filename: `cnki-citation-graph-${ts}.json`,
        mimeType: 'application/json;charset=utf-8',
        content: JSON.stringify(buildCitationGraph(papers), null, 2),
      };

    case 'txt':
      return {
        filename: `cnki-papers-${ts}.txt`,
        mimeType: 'text/plain;charset=utf-8',
        content: papers.map((p, idx) => formatPaperCard(p, idx)).join('\n\n'),
      };
  }
}
