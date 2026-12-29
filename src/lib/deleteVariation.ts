import type { ImportedLine, Sm2Record, VariationNode } from '../types/database';
import { normalizeFen } from './chessUtils';
import {
  computeTreeStats,
  getNodeVariations,
  mergeLinesByChapter,
} from './chapterTreeMerger';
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
 * Counts how many moves belong to `node` and its entire subtree
 * (continuations + nested subvariations).
 */
export function countSubtreeMoves(node: VariationNode): {
  totalMoves: number;
  descendantsCount: number;
} {
  let descendantsCount = 0;
  const walk = (current: VariationNode) => {
    for (const child of getEffectiveChildren(current)) {
      descendantsCount++;
      walk(child);
    }
  };
  walk(node);
  return {
    totalMoves: 1 + descendantsCount,
    descendantsCount,
  };
}

/**
 * Collects the ID of `node` and every descendant inside its subtree.
 */
export function collectSubtreeIds(node: VariationNode): Set<string> {
  const ids = new Set<string>();
  const walk = (current: VariationNode) => {
    ids.add(current.id);
    for (const child of getEffectiveChildren(current)) {
      walk(child);
    }
  };
  walk(node);
  return ids;
}

/**
 * Locates a node by ID inside `line` along with its parent node (null for root moves)
 * and the UCI sequence from root to the node.
 */
export function findNodeWithContext(
  line: ImportedLine | null | undefined,
  nodeId: string | null | undefined
): {
  node: VariationNode;
  parent: VariationNode | null;
  uciPath: string[];
} | null {
  if (!line || !nodeId) return null;

  const walk = (
    nodes: VariationNode[],
    parent: VariationNode | null,
    prefix: string[]
  ): { node: VariationNode; parent: VariationNode | null; uciPath: string[] } | null => {
    for (const n of nodes) {
      const nextPath = [...prefix, n.uci];
      if (n.id === nodeId) {
        return { node: n, parent, uciPath: nextPath };
      }
      const found = walk(getEffectiveChildren(n), n, nextPath);
      if (found) return found;
    }
    return null;
  };

  return walk(line.rootNodes, null, []);
}

/**
 * Finds a node by its exact UCI move path from root (e.g. `['c2c4', 'e7e5']`).
 */
export function findNodeByUciPath(
  line: ImportedLine | null | undefined,
  uciPath: string[]
): VariationNode | null {
  if (!line || uciPath.length === 0) return null;
  let siblings = line.rootNodes;
  let current: VariationNode | null = null;
  for (const uci of uciPath) {
    const match = siblings.find((n) => n.uci === uci);
    if (!match) return null;
    current = match;
    siblings = getEffectiveChildren(match);
  }
  return current;
}

/**
 * Returns true if `candidateNodeId` is `targetNode` itself or any descendant of it.
 */
export function isNodeInsideSubtree(
  targetNode: VariationNode,
  candidateNodeId: string | null | undefined
): boolean {
  if (!candidateNodeId) return false;
  return collectSubtreeIds(targetNode).has(candidateNodeId);
}

/**
 * Collects all normalized 4-field `fenBefore` positions that still have at least
 * one documented continuation in `rootNodes`.
 */
export function collectRemainingFenBefores(rootNodes: VariationNode[]): Set<string> {
  const fens = new Set<string>();
  const walk = (nodes: VariationNode[]) => {
    for (const n of nodes) {
      if (n.fenBefore) {
        fens.add(normalizeFen(n.fenBefore));
      }
      walk(getEffectiveChildren(n));
    }
  };
  walk(rootNodes);
  return fens;
}

/**
 * Computes which SM-2 card keys belonging to `lineId` have become orphaned after
 * deleting a branch from `updatedLine`.
 * - If the line has no remaining moves (`rootNodes.length === 0`), all SM-2 keys for `lineId` are orphaned.
 * - Otherwise, position-level SM-2 cards are orphaned only when their normalized FEN no longer
 *   appears as the `fenBefore` of any remaining move in `updatedLine`.
 */
export function getOrphanedSm2KeysForLine(
  sm2Records: Record<string, Sm2Record>,
  lineId: string,
  updatedLine: ImportedLine,
  otherRemainingLines?: ImportedLine[]
): string[] {
  const orphaned: string[] = [];
  const lineIsEmpty = updatedLine.rootNodes.length === 0;
  const remainingFens = lineIsEmpty
    ? new Set<string>()
    : collectRemainingFenBefores(updatedLine.rootNodes);

  let otherFens: Set<string> | null = null;
  const getOtherFens = (): Set<string> => {
    if (otherFens) return otherFens;
    otherFens = new Set<string>();
    if (otherRemainingLines) {
      for (const other of otherRemainingLines) {
        if (other.id === lineId || other.rootNodes.length === 0) continue;
        for (const f of collectRemainingFenBefores(other.rootNodes)) {
          otherFens.add(f);
        }
      }
    }
    return otherFens;
  };

  for (const rec of Object.values(sm2Records)) {
    const belongsToLine =
      rec.lineId === lineId || Boolean(rec.lineIds?.includes(lineId));
    if (!belongsToLine) continue;

    if (rec.kind === 'position') {
      const hasOtherLineRef = (rec.lineIds ?? []).some((id) => id !== lineId);
      // If we don't have full remaining lines context and the card is explicitly shared, keep it safe
      if (!otherRemainingLines && hasOtherLineRef) continue;
      if (!rec.normalizedFen) {
        if (lineIsEmpty && !hasOtherLineRef) orphaned.push(rec.key);
        continue;
      }
      const norm = normalizeFen(rec.normalizedFen);
      if (remainingFens.has(norm)) continue;
      if (otherRemainingLines && getOtherFens().has(norm)) continue;
      orphaned.push(rec.key);
      continue;
    }

    if (lineIsEmpty && rec.lineId === lineId) {
      orphaned.push(rec.key);
    }
  }
  return orphaned;
}

function finalizeUpdatedLine(line: ImportedLine, nextRootNodes: VariationNode[]): ImportedLine {
  const nextStats = computeTreeStats(nextRootNodes, line.rootComments);
  const base: ImportedLine = {
    ...line,
    rootNodes: nextRootNodes,
    stats: nextStats,
  };
  return {
    ...base,
    rawPgn: exportLineToPgn(base),
  };
}

/**
 * Pure immutable removal of a single node (and its entire subtree) from a line by node ID.
 * Sibling variations and ancestor moves are strictly preserved.
 */
export function deleteNodeFromLine(
  line: ImportedLine,
  targetNodeId: string
): {
  line: ImportedLine;
  changed: boolean;
  parentNodeId: string | null;
  deletedIds: Set<string>;
  totalDeletedMoves: number;
} {
  const ctx = findNodeWithContext(line, targetNodeId);
  if (!ctx) {
    return {
      line,
      changed: false,
      parentNodeId: null,
      deletedIds: new Set<string>(),
      totalDeletedMoves: 0,
    };
  }

  const deletedIds = collectSubtreeIds(ctx.node);
  const totalDeletedMoves = deletedIds.size;

  const pruneSiblings = (siblings: VariationNode[]): { next: VariationNode[]; removed: boolean } => {
    const directIdx = siblings.findIndex((s) => s.id === targetNodeId);
    if (directIdx !== -1) {
      const remaining = siblings
        .filter((_, idx) => idx !== directIdx)
        .map((sib, idx) => ({
          ...sib,
          isMainLineOfParent: idx === 0,
        }));
      return { next: remaining, removed: true };
    }

    let removed = false;
    const next = siblings.map((sib) => {
      if (removed) return sib;
      const effChildren = getEffectiveChildren(sib);
      if (effChildren.length === 0) return sib;
      const sub = pruneSiblings(effChildren);
      if (!sub.removed) return sib;
      removed = true;
      const updated: VariationNode = {
        ...sib,
        children: sub.next,
      };
      if (sib.variations !== undefined) {
        updated.variations = sub.next.slice(1);
      }
      return updated;
    });
    return { next, removed };
  };

  const pruned = pruneSiblings(line.rootNodes);
  if (!pruned.removed) {
    return {
      line,
      changed: false,
      parentNodeId: null,
      deletedIds: new Set<string>(),
      totalDeletedMoves: 0,
    };
  }

  return {
    line: finalizeUpdatedLine(line, pruned.next),
    changed: true,
    parentNodeId: ctx.parent?.id ?? null,
    deletedIds,
    totalDeletedMoves,
  };
}

/**
 * Pure immutable removal of a branch matching an exact UCI path from root.
 * Used when pruning a chapter made up of multiple merged raw lines so deleted
 * branches cannot "resurrect" from another raw line on re-merge.
 */
export function pruneUciPathFromLine(
  line: ImportedLine,
  uciPath: string[]
): { line: ImportedLine; changed: boolean } {
  if (uciPath.length === 0 || line.rootNodes.length === 0) {
    return { line, changed: false };
  }

  const pruneAt = (
    siblings: VariationNode[],
    depth: number
  ): { next: VariationNode[]; removed: boolean } => {
    const targetUci = uciPath[depth];
    const idx = siblings.findIndex((n) => n.uci === targetUci);
    if (idx === -1) {
      return { next: siblings, removed: false };
    }

    if (depth === uciPath.length - 1) {
      const remaining = siblings
        .filter((_, i) => i !== idx)
        .map((sib, i) => ({
          ...sib,
          isMainLineOfParent: i === 0,
        }));
      return { next: remaining, removed: true };
    }

    const node = siblings[idx];
    const effChildren = getEffectiveChildren(node);
    const sub = pruneAt(effChildren, depth + 1);
    if (!sub.removed) {
      return { next: siblings, removed: false };
    }

    const nextNode: VariationNode = {
      ...node,
      children: sub.next,
    };
    if (node.variations !== undefined) {
      nextNode.variations = sub.next.slice(1);
    }

    return {
      next: siblings.map((sib, i) => (i === idx ? nextNode : sib)),
      removed: true,
    };
  };

  const result = pruneAt(line.rootNodes, 0);
  if (!result.removed) {
    return { line, changed: false };
  }

  return {
    line: finalizeUpdatedLine(line, result.next),
    changed: true,
  };
}

export interface DeleteVariationResult {
  nextDbLines: ImportedLine[];
  changed: boolean;
  deletedIds: Set<string>;
  totalDeletedMoves: number;
  orphanedSm2Keys: string[];
  /** Unified line containing the parent node after deletion (null if entire chapter became empty). */
  nextUnifiedLine: ImportedLine | null;
  /** Parent node to move the board cursor to if the active node was inside the deleted subtree (null = starting root). */
  fallbackParentNode: VariationNode | null;
}

/**
 * Deletes a move and its entire continuation ("Eliminar desde aquí") across `dbLines`,
 * correctly supporting both single-line and multi-line merged chapters while computing
 * orphaned SM-2 card keys for IndexedDB cleanup.
 */
export function deleteVariationFromDatabaseLines(
  dbLines: ImportedLine[],
  unifiedLine: ImportedLine,
  targetNodeId: string,
  sm2Records: Record<string, Sm2Record>
): DeleteVariationResult {
  const ctx = findNodeWithContext(unifiedLine, targetNodeId);
  if (!ctx) {
    return {
      nextDbLines: dbLines,
      changed: false,
      deletedIds: new Set<string>(),
      totalDeletedMoves: 0,
      orphanedSm2Keys: [],
      nextUnifiedLine: unifiedLine,
      fallbackParentNode: null,
    };
  }

  const deletedIds = collectSubtreeIds(ctx.node);
  const totalDeletedMoves = deletedIds.size;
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

  const parentUciPath = ctx.uciPath.slice(0, -1);
  let nextDbLines = dbLines;
  let anyChanged = false;
  const orphanedKeySet = new Set<string>();

  if (matchingIndices.length === 1) {
    const idx = matchingIndices[0];
    const rawLine = dbLines[idx];
    const singleRes = deleteNodeFromLine(rawLine, targetNodeId);
    if (singleRes.changed) {
      anyChanged = true;
      nextDbLines = dbLines.map((l, i) => (i === idx ? singleRes.line : l));
      for (const key of getOrphanedSm2KeysForLine(
        sm2Records,
        rawLine.id,
        singleRes.line,
        nextDbLines
      )) {
        orphanedKeySet.add(key);
      }
    }
  } else if (matchingIndices.length > 1) {
    const updates = new Map<number, ImportedLine>();
    for (const idx of matchingIndices) {
      const rawLine = dbLines[idx];
      const pruned = pruneUciPathFromLine(rawLine, ctx.uciPath);
      if (pruned.changed) {
        anyChanged = true;
        updates.set(idx, pruned.line);
      }
    }
    if (anyChanged) {
      nextDbLines = dbLines.map((l, i) => updates.get(i) ?? l);
      for (const [idx, updatedLine] of updates.entries()) {
        for (const key of getOrphanedSm2KeysForLine(
          sm2Records,
          dbLines[idx].id,
          updatedLine,
          nextDbLines
        )) {
          orphanedKeySet.add(key);
        }
      }
    }
  }

  if (!anyChanged) {
    return {
      nextDbLines: dbLines,
      changed: false,
      deletedIds: new Set<string>(),
      totalDeletedMoves: 0,
      orphanedSm2Keys: [],
      nextUnifiedLine: unifiedLine,
      fallbackParentNode: null,
    };
  }

  // Re-merge to locate the exact post-deletion unified line & parent node for cursor relocation
  const nextUnifiedList = mergeLinesByChapter(nextDbLines);
  const nextUnifiedLine =
    nextUnifiedList.find((l) => l.id === unifiedLine.id) ??
    nextUnifiedList.find(
      (l) =>
        l.sourceId === unifiedLine.sourceId &&
        normalizeChapterKey(l.provenance.chapter || l.title || 'Sin capítulo') ===
          targetChapterKey &&
        normalizeFen(l.normalizedStartingFen || l.startingFen) === targetStartFen
    ) ??
    null;

  const fallbackParentNode =
    nextUnifiedLine && parentUciPath.length > 0
      ? findNodeByUciPath(nextUnifiedLine, parentUciPath)
      : null;

  return {
    nextDbLines,
    changed: true,
    deletedIds,
    totalDeletedMoves,
    orphanedSm2Keys: Array.from(orphanedKeySet),
    nextUnifiedLine,
    fallbackParentNode,
  };
}
