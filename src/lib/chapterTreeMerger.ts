import type { ImportedLine, LineStats, VariationNode } from '../types/database';
import { normalizeFen } from './chessUtils';

/**
 * Returns the explicit recursive subvariations attached to a node.
 * Reads `node.variations` when populated, otherwise falls back to
 * `node.children.slice(1)` so all existing PGN/IndexedDB trees work identically.
 */
export function getNodeVariations(node: VariationNode): VariationNode[] {
  if (node.variations && node.variations.length > 0) {
    return node.variations;
  }
  return node.children.slice(1);
}

/**
 * Computes accurate move, variation, depth, comment, and NAG totals
 * across a unified move tree.
 */
export function computeTreeStats(rootNodes: VariationNode[], rootComments: string[] = []): LineStats {
  let totalMoves = 0;
  let totalVariations = 0;
  let maxDepth = 0;
  let totalComments = rootComments.length;
  let totalNags = 0;

  const visit = (nodes: VariationNode[], depth: number) => {
    if (nodes.length === 0) return;
    if (depth > maxDepth) maxDepth = depth;

    const [main, ...alts] = nodes;
    // Count main node
    totalMoves++;
    totalComments += main.commentBefore.length + main.commentAfter.length;
    totalNags += main.nags.length;

    // Count sibling alternatives (subvariations branching off this exact position)
    for (const alt of alts) {
      totalVariations++;
      visit([alt], depth + 1);
    }

    // Recurse into main continuation
    if (main.children.length > 0) {
      visit(main.children, depth);
    }
  };

  visit(rootNodes, 0);

  return {
    totalMoves,
    totalVariations,
    maxDepth,
    totalComments,
    totalNags,
  };
}

function appendUniqueStrings(target: string[], incoming: string[]) {
  for (const raw of incoming) {
    const clean = raw.trim();
    if (!clean) continue;
    if (!target.some((existing) => existing.trim() === clean)) {
      target.push(raw);
    }
  }
}

function appendUniqueNags(target: string[], incoming: string[]) {
  for (const nag of incoming) {
    if (!target.includes(nag)) target.push(nag);
  }
}

function normalizeChapterKey(chapter: string): string {
  return chapter
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Deep-clones a VariationNode subtree while assigning unique IDs and fixing
 * parentId / lineId pointers so merged trees have zero duplicate or dangling nodes.
 */
function cloneNodeSubtree(
  node: VariationNode,
  targetLineId: string,
  targetParentId: string | null,
  usedIds: Set<string>,
  nextSeq: () => number,
  isMainLineOfParent: boolean
): VariationNode {
  let id = node.id;
  if (!id || usedIds.has(id)) {
    id = `${targetLineId}_m${nextSeq()}`;
  }
  usedIds.add(id);

  const cloned: VariationNode = {
    ...node,
    id,
    lineId: targetLineId,
    parentId: targetParentId,
    nags: [...node.nags],
    commentBefore: [...node.commentBefore],
    commentAfter: [...node.commentAfter],
    children: [],
    isMainLineOfParent,
  };

  cloned.children = node.children.map((child, idx) =>
    cloneNodeSubtree(child, targetLineId, cloned.id, usedIds, nextSeq, idx === 0)
  );

  return cloned;
}

/**
 * Recursively merges `incomingNodes` into `targetNodes` at the same position.
 * Matching moves (same UCI) fuse their comments, NAGs, metadata, and recurse
 * into their children; diverging moves are appended as nested subvariations.
 */
function mergeSiblingLists(
  targetNodes: VariationNode[],
  incomingNodes: VariationNode[],
  targetLineId: string,
  targetParentId: string | null,
  usedIds: Set<string>,
  nextSeq: () => number
) {
  for (const inc of incomingNodes) {
    const existing = targetNodes.find((t) => t.uci === inc.uci);
    if (existing) {
      appendUniqueStrings(existing.commentBefore, inc.commentBefore);
      appendUniqueStrings(existing.commentAfter, inc.commentAfter);
      appendUniqueNags(existing.nags, inc.nags);
      if (!existing.chapterOverride && inc.chapterOverride) {
        existing.chapterOverride = inc.chapterOverride;
      }
      if (!existing.pageOverride && inc.pageOverride) {
        existing.pageOverride = inc.pageOverride;
      }
      if (!existing.sectionOverride && inc.sectionOverride) {
        existing.sectionOverride = inc.sectionOverride;
      }
      if (inc.children.length > 0) {
        mergeSiblingLists(
          existing.children,
          inc.children,
          targetLineId,
          existing.id,
          usedIds,
          nextSeq
        );
      }
    } else {
      const isMain = targetNodes.length === 0;
      targetNodes.push(
        cloneNodeSubtree(inc, targetLineId, targetParentId, usedIds, nextSeq, isMain)
      );
    }
  }
}

export interface MergeLinesOptions {
  /**
   * When merging a single imported PDF / chapter file, force all non-empty lines
   * sharing the same source & starting FEN into one unified chapter entry using this label.
   */
  forceSingleChapterLabel?: string;
}

/**
 * Merges imported lines that belong to the same (sourceId, chapter, startingFen)
 * into a single Lichess-style unified chapter tree where shared opening moves
 * fuse automatically and divergences become recursive subvariations.
 *
 * Empty 0-move entries (e.g. indices or title-only blocks) are omitted.
 */
export function mergeLinesByChapter(
  lines: ImportedLine[],
  options: MergeLinesOptions = {}
): ImportedLine[] {
  const nonEmpty = lines.filter((l) => l.rootNodes.length > 0 && l.stats.totalMoves > 0);
  if (nonEmpty.length === 0) return [];

  const groupOrder: string[] = [];
  const groups = new Map<string, ImportedLine[]>();

  for (const line of nonEmpty) {
    const startFenKey = normalizeFen(line.normalizedStartingFen || line.startingFen);
    const chapterLabel = (options.forceSingleChapterLabel || line.provenance.chapter || line.title || 'Sin capítulo').trim();
    const key = options.forceSingleChapterLabel
      ? `${line.sourceId}::FORCE::${normalizeChapterKey(chapterLabel)}::${startFenKey}`
      : `${line.sourceId}::${normalizeChapterKey(chapterLabel)}::${startFenKey}`;

    const bucket = groups.get(key);
    if (bucket) {
      bucket.push(line);
    } else {
      groups.set(key, [line]);
      groupOrder.push(key);
    }
  }

  const unifiedLines: ImportedLine[] = [];

  for (const key of groupOrder) {
    const bucket = groups.get(key)!;
    // Keep the first line as the base (preserves existing lineMeta/favorites/notes IDs!)
    const base = bucket[0];
    let seq = 0;
    const nextSeq = () => ++seq;
    const usedIds = new Set<string>();

    const rootComments = [...base.rootComments];
    const rootNodes = base.rootNodes.map((n, idx) =>
      cloneNodeSubtree(n, base.id, null, usedIds, nextSeq, idx === 0)
    );

    for (let i = 1; i < bucket.length; i++) {
      const other = bucket[i];
      appendUniqueStrings(rootComments, other.rootComments);
      mergeSiblingLists(rootNodes, other.rootNodes, base.id, null, usedIds, nextSeq);
    }

    const stats = computeTreeStats(rootNodes, rootComments);
    const chapterTitle = (options.forceSingleChapterLabel || base.provenance.chapter || base.title).trim();

    // When multiple branch lines are merged into 1 chapter, display the unified chapter title
    // cleanly without repeating a sub-branch code like "A12) ..." as the whole chapter name.
    const unifiedTitle =
      bucket.length > 1 ? chapterTitle : (base.title.trim() || chapterTitle);

    unifiedLines.push({
      ...base,
      title: unifiedTitle,
      rootComments,
      rootNodes,
      stats,
      provenance: {
        ...base.provenance,
        chapter: options.forceSingleChapterLabel ? chapterTitle : base.provenance.chapter,
      },
    });
  }

  return unifiedLines;
}

/**
 * Finds the best matching line and node inside a unified chapter list when navigating
 * from Buscar / Tu Repertorio (where the caller may still reference a pre-merge raw line/node ID).
 */
export function resolveTargetInUnifiedLines(
  unifiedLines: ImportedLine[],
  sourceLine: ImportedLine,
  targetNode: VariationNode | null
): { line: ImportedLine; node: VariationNode | null } {
  // Exact ID match first
  let matchedLine = unifiedLines.find((l) => l.id === sourceLine.id);

  // Fallback: match by (sourceId, chapter, normalizedStartingFen)
  if (!matchedLine) {
    const srcChapter = normalizeChapterKey(sourceLine.provenance.chapter || sourceLine.title || '');
    const srcStart = normalizeFen(sourceLine.normalizedStartingFen || sourceLine.startingFen);
    matchedLine = unifiedLines.find(
      (l) =>
        l.sourceId === sourceLine.sourceId &&
        normalizeChapterKey(l.provenance.chapter || l.title || '') === srcChapter &&
        normalizeFen(l.normalizedStartingFen || l.startingFen) === srcStart
    );
  }

  if (!matchedLine) {
    return { line: sourceLine, node: targetNode };
  }

  if (!targetNode) {
    return { line: matchedLine, node: null };
  }

  // Locate target node inside unified tree: exact id first, then matching normalized fenAfter & moveNumber/turn
  const findById = (nodes: VariationNode[]): VariationNode | null => {
    for (const n of nodes) {
      if (n.id === targetNode.id) return n;
      const found = findById(n.children);
      if (found) return found;
    }
    return null;
  };

  const exactNode = findById(matchedLine.rootNodes);
  if (exactNode) return { line: matchedLine, node: exactNode };

  const findByFen = (nodes: VariationNode[]): VariationNode | null => {
    for (const n of nodes) {
      if (
        n.fenAfter === targetNode.fenAfter &&
        n.moveNumber === targetNode.moveNumber &&
        n.turn === targetNode.turn
      ) {
        return n;
      }
      const found = findByFen(n.children);
      if (found) return found;
    }
    return null;
  };

  return { line: matchedLine, node: findByFen(matchedLine.rootNodes) ?? null };
}
