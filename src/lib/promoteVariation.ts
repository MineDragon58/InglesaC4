import type { ImportedLine, VariationNode } from '../types/database';
import { normalizeFen } from './chessUtils';
import { computeTreeStats, getNodeVariations } from './chapterTreeMerger';
import { exportLineToPgn } from './pgnParser';

function normalizeChapterKey(chapter: string): string {
  return chapter
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function getEffectiveChildren(node: VariationNode): VariationNode[] {
  if (!node.variations || node.variations.length === 0) {
    return node.children;
  }
  const main = node.children[0];
  const vars = getNodeVariations(node);
  if (!main) return vars;
  const seen = new Set<string>([main.id]);
  const combined: VariationNode[] = [main];
  for (const v of vars) {
    if (!seen.has(v.id)) {
      seen.add(v.id);
      combined.push(v);
    }
  }
  for (const c of node.children.slice(1)) {
    if (!seen.has(c.id)) {
      seen.add(c.id);
      combined.push(c);
    }
  }
  return combined;
}

/**
 * Returns the set of node IDs strictly along the main line
 * (`rootNodes[0] -> children[0] -> ...`).
 */
export function getMainLineNodeIds(line: ImportedLine | null | undefined): Set<string> {
  const ids = new Set<string>();
  if (!line || line.rootNodes.length === 0) return ids;
  let current: VariationNode | undefined = line.rootNodes[0];
  while (current) {
    ids.add(current.id);
    current = current.children[0];
  }
  return ids;
}

/**
 * Returns true if `nodeId` exists inside `line` and is NOT already on the main line.
 */
export function canPromoteNodeToMainLine(
  line: ImportedLine | null | undefined,
  nodeId: string | null | undefined
): boolean {
  if (!line || !nodeId) return false;
  if (getMainLineNodeIds(line).has(nodeId)) return false;

  const exists = (nodes: VariationNode[]): boolean => {
    for (const n of nodes) {
      if (n.id === nodeId) return true;
      if (exists(getEffectiveChildren(n))) return true;
    }
    return false;
  };
  return exists(line.rootNodes);
}

/**
 * Finds the index path from `nodes` down to `targetNodeId`.
 * Returns e.g. `[rootIndex, childIndex, grandchildIndex]` or `null`.
 */
function findIndexPath(nodes: VariationNode[], targetNodeId: string): number[] | null {
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.id === targetNodeId) {
      return [i];
    }
    const sub = findIndexPath(getEffectiveChildren(node), targetNodeId);
    if (sub) {
      return [i, ...sub];
    }
  }
  return null;
}

/**
 * Promotes the node at `targetNodeId` (and every ancestor branch leading to it)
 * so it becomes the main line (`index 0`) all the way back to the root.
 * Preserves all sibling variations, comments, NAGs, and nested subvariations.
 */
export function promoteNodeToMainLine(
  line: ImportedLine,
  targetNodeId: string
): { line: ImportedLine; changed: boolean } {
  const indexPath = findIndexPath(line.rootNodes, targetNodeId);
  if (!indexPath || indexPath.length === 0) {
    return { line, changed: false };
  }

  const alreadyMain = indexPath.every((idx) => idx === 0);
  if (alreadyMain) {
    return { line, changed: false };
  }

  const promoteAtLevel = (
    siblings: VariationNode[],
    depth: number
  ): VariationNode[] => {
    const chosenIdx = indexPath[depth];
    const chosenNode = siblings[chosenIdx];
    const isLast = depth === indexPath.length - 1;

    const updatedChosen: VariationNode = isLast
      ? {
          ...chosenNode,
          isMainLineOfParent: true,
        }
      : (() => {
          const effChildren = getEffectiveChildren(chosenNode);
          const nextChildren = promoteAtLevel(effChildren, depth + 1);
          const nextNode: VariationNode = {
            ...chosenNode,
            children: nextChildren,
            isMainLineOfParent: true,
          };
          if (chosenNode.variations !== undefined) {
            nextNode.variations = nextChildren.slice(1);
          }
          return nextNode;
        })();

    const others = siblings
      .filter((_, idx) => idx !== chosenIdx)
      .map((sib) => ({
        ...sib,
        isMainLineOfParent: false,
      }));

    return [updatedChosen, ...others];
  };

  const nextRootNodes = promoteAtLevel(line.rootNodes, 0);
  const nextStats = computeTreeStats(nextRootNodes, line.rootComments);
  const nextLineBase: ImportedLine = {
    ...line,
    rootNodes: nextRootNodes,
    stats: nextStats,
  };

  return {
    line: {
      ...nextLineBase,
      rawPgn: exportLineToPgn(nextLineBase),
    },
    changed: true,
  };
}

/**
 * Promotes a variation node inside `dbLines` taking chapter merging into account.
 * - For single-line chapters: updates that exact `ImportedLine` in place.
 * - For multi-line merged chapters: stores the promoted unified tree inside the
 *   chapter's base line (preserving its ID and all other raw line IDs/metadata)
 *   so `mergeLinesByChapter` keeps the promoted branch as the chapter main line.
 */
export function promoteVariationInDatabaseLines(
  dbLines: ImportedLine[],
  unifiedLine: ImportedLine,
  targetNodeId: string
): {
  nextDbLines: ImportedLine[];
  changed: boolean;
  promotedLine: ImportedLine | null;
} {
  const targetChapterKey = normalizeChapterKey(
    unifiedLine.provenance.chapter || unifiedLine.title || 'Sin capítulo'
  );
  const targetStartFen = normalizeFen(
    unifiedLine.normalizedStartingFen || unifiedLine.startingFen
  );

  const matchingIndices: number[] = [];
  for (let i = 0; i < dbLines.length; i++) {
    const l = dbLines[i];
    if (l.rootNodes.length === 0 || l.stats.totalMoves === 0) continue;
    if (l.sourceId !== unifiedLine.sourceId) continue;
    const chKey = normalizeChapterKey(l.provenance.chapter || l.title || 'Sin capítulo');
    const fenKey = normalizeFen(l.normalizedStartingFen || l.startingFen);
    if (chKey === targetChapterKey && fenKey === targetStartFen) {
      matchingIndices.push(i);
    }
  }

  // Case 1: Single raw line (common case — direct in-place update)
  if (matchingIndices.length === 1) {
    const idx = matchingIndices[0];
    const rawLine = dbLines[idx];
    const result = promoteNodeToMainLine(rawLine, targetNodeId);
    if (!result.changed) {
      return { nextDbLines: dbLines, changed: false, promotedLine: null };
    }
    const nextDbLines = dbLines.map((l, i) => (i === idx ? result.line : l));
    return { nextDbLines, changed: true, promotedLine: result.line };
  }

  // Case 2: Multi-line merged chapter (preserve base line ID & other raw IDs)
  const unifiedResult = promoteNodeToMainLine(unifiedLine, targetNodeId);
  if (!unifiedResult.changed) {
    return { nextDbLines: dbLines, changed: false, promotedLine: null };
  }

  const baseIdx = matchingIndices[0] ?? dbLines.findIndex((l) => l.id === unifiedLine.id);
  if (baseIdx === -1) {
    return { nextDbLines: dbLines, changed: false, promotedLine: null };
  }

  const baseRaw = dbLines[baseIdx];
  const updatedBase: ImportedLine = {
    ...baseRaw,
    rootComments: unifiedResult.line.rootComments,
    rootNodes: unifiedResult.line.rootNodes,
    stats: unifiedResult.line.stats,
  };
  updatedBase.rawPgn = exportLineToPgn(updatedBase);

  const nextDbLines = dbLines.map((l, i) => (i === baseIdx ? updatedBase : l));
  return { nextDbLines, changed: true, promotedLine: unifiedResult.line };
}
