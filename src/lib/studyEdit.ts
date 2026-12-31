import type { ImportedLine, Sm2Record, VariationNode } from '../types/database';
import { normalizeFen } from './chessUtils';
import {
  computeTreeStats,
  getNodeVariations,
  mergeLinesByChapter,
} from './chapterTreeMerger';
import {
  collectSubtreeIds,
  countSubtreeMoves,
  findNodeByUciPath,
  findNodeWithContext,
  getOrphanedSm2KeysForLine,
} from './deleteVariation';
import { exportLineToPgn } from './pgnParser';

export interface EditMoveInput {
  san: string;
  uci: string;
  from: string;
  to: string;
  promotion?: string;
  fenBefore: string; // normalized 4-field FEN
  fenAfter: string;  // normalized 4-field FEN
  fullFenAfter: string;
  moveNumber: number;
  turn: 'w' | 'b';
  ply: number;
}

export interface PendingEditMove extends EditMoveInput {
  parentNodeId: string | null;
  parentUciPath: string[];
  parentLineId: string;
  replaceTarget: {
    nodeId: string;
    uci: string;
    moveLabel: string;
    descendantsCount: number;
    totalMoves: number;
  } | null;
}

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

function makeUniqueNodeId(line: ImportedLine, prefix = 'ed'): string {
  const existing = new Set<string>();
  const walk = (nodes: VariationNode[]) => {
    for (const n of nodes) {
      existing.add(n.id);
      walk(getEffectiveChildren(n));
    }
  };
  walk(line.rootNodes);

  let counter = existing.size + 1;
  const stamp = Date.now().toString(36).slice(-5);
  let candidate = `${line.id}_${prefix}_${stamp}_${counter}`;
  while (existing.has(candidate)) {
    counter++;
    candidate = `${line.id}_${prefix}_${stamp}_${counter}`;
  }
  return candidate;
}

function findMatchingChapterIndices(
  dbLines: ImportedLine[],
  unifiedLine: ImportedLine
): { matchingIndices: number[]; targetChapterKey: string; targetStartFen: string } {
  const targetChapterKey = normalizeChapterKey(
    unifiedLine.provenance.chapter || unifiedLine.title || 'Sin capítulo'
  );
  const targetStartFen = normalizeFen(
    unifiedLine.normalizedStartingFen || unifiedLine.startingFen
  );

  const matchingIndices: number[] = [];
  for (let i = 0; i < dbLines.length; i++) {
    const l = dbLines[i];
    if (l.sourceId !== unifiedLine.sourceId) continue;
    const chKey = normalizeChapterKey(l.provenance.chapter || l.title || 'Sin capítulo');
    const fenKey = normalizeFen(l.normalizedStartingFen || l.startingFen);
    if (chKey === targetChapterKey && fenKey === targetStartFen) {
      matchingIndices.push(i);
    }
  }

  // Fallback to exact line ID match (for newly emptied or unusual lines)
  if (matchingIndices.length === 0) {
    const exactIdx = dbLines.findIndex((l) => l.id === unifiedLine.id);
    if (exactIdx !== -1) matchingIndices.push(exactIdx);
  }

  return { matchingIndices, targetChapterKey, targetStartFen };
}

function finalizeEditedLine(line: ImportedLine, nextRootNodes: VariationNode[]): ImportedLine {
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

function buildVariationNode(
  targetLine: ImportedLine,
  parentNodeId: string | null,
  moveData: EditMoveInput,
  isMainLineOfParent: boolean
): VariationNode {
  return {
    id: makeUniqueNodeId(targetLine, 'ed'),
    parentId: parentNodeId,
    lineId: targetLine.id,
    sourceId: targetLine.sourceId,
    san: moveData.san,
    uci: moveData.uci,
    from: moveData.from,
    to: moveData.to,
    ...(moveData.promotion ? { promotion: moveData.promotion } : {}),
    fenBefore: normalizeFen(moveData.fenBefore),
    fenAfter: normalizeFen(moveData.fenAfter),
    fullFenAfter: moveData.fullFenAfter,
    ply: moveData.ply,
    moveNumber: moveData.moveNumber,
    turn: moveData.turn,
    nags: [],
    commentBefore: [],
    commentAfter: [],
    children: [],
    isMainLineOfParent,
  };
}

function formatMoveShortLabel(node: VariationNode): string {
  return node.turn === 'w'
    ? `${node.moveNumber}. ${node.san}`
    : `${node.moveNumber}... ${node.san}`;
}

/**
 * Finds the next move that "Reemplazar jugada actual" will substitute when the user
 * enters a new move from `parentNodeId` (preferring `preferredNextNodeId` if it is a
 * direct child of that position, otherwise the main continuation).
 */
export function getNextMoveToReplace(
  line: ImportedLine | null | undefined,
  parentNodeId: string | null,
  preferredNextNodeId?: string | null
): PendingEditMove['replaceTarget'] {
  if (!line) return null;
  let siblings: VariationNode[];
  if (parentNodeId === null) {
    siblings = line.rootNodes;
  } else {
    const ctx = findNodeWithContext(line, parentNodeId);
    if (!ctx) return null;
    siblings = getEffectiveChildren(ctx.node);
  }
  if (siblings.length === 0) return null;

  const target =
    (preferredNextNodeId
      ? siblings.find((s) => s.id === preferredNextNodeId)
      : undefined) ?? siblings[0];
  if (!target) return null;

  const { totalMoves, descendantsCount } = countSubtreeMoves(target);
  return {
    nodeId: target.id,
    uci: target.uci,
    moveLabel: formatMoveShortLabel(target),
    descendantsCount,
    totalMoves,
  };
}

/**
 * Returns the combined editable comment text for a node (merging commentBefore and commentAfter).
 */
export function getEditableNodeComment(node: VariationNode | null | undefined): string {
  if (!node) return '';
  return [...(node.commentBefore ?? []), ...(node.commentAfter ?? [])]
    .map((c) => c.trim())
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Inserts a new move at `parentUciPath` (empty array = root starting position)
 * as a sibling variation (or main continuation if the parent is currently a leaf).
 * Handles both single-line and multi-line merged chapters cleanly.
 */
export function addVariationMoveInDatabaseLines(params: {
  dbLines: ImportedLine[];
  unifiedLine: ImportedLine;
  parentUciPath: string[];
  moveData: EditMoveInput;
}): {
  nextDbLines: ImportedLine[];
  changed: boolean;
  nextUnifiedLine: ImportedLine | null;
  insertedNode: VariationNode | null;
  alreadyExisted: boolean;
} {
  const { dbLines, unifiedLine, parentUciPath, moveData } = params;
  const { matchingIndices, targetChapterKey, targetStartFen } = findMatchingChapterIndices(
    dbLines,
    unifiedLine
  );

  if (matchingIndices.length === 0) {
    return {
      nextDbLines: dbLines,
      changed: false,
      nextUnifiedLine: unifiedLine,
      insertedNode: null,
      alreadyExisted: false,
    };
  }

  // Pick the raw line that already contains parentUciPath (preferring index 0 for root moves)
  let hostIdx = matchingIndices[0];
  if (parentUciPath.length > 0) {
    const foundIdx = matchingIndices.find(
      (idx) => findNodeByUciPath(dbLines[idx], parentUciPath) !== null
    );
    if (foundIdx !== undefined) {
      hostIdx = foundIdx;
    } else {
      return {
        nextDbLines: dbLines,
        changed: false,
        nextUnifiedLine: unifiedLine,
        insertedNode: null,
        alreadyExisted: false,
      };
    }
  }

  // Check if move already exists at this position inside the unified tree
  const existingPath = [...parentUciPath, moveData.uci];
  const alreadyUnified = findNodeByUciPath(unifiedLine, existingPath);
  if (alreadyUnified) {
    return {
      nextDbLines: dbLines,
      changed: false,
      nextUnifiedLine: unifiedLine,
      insertedNode: alreadyUnified,
      alreadyExisted: true,
    };
  }

  const hostLine = dbLines[hostIdx];
  let createdNode: VariationNode | null = null;

  const insertAt = (
    siblings: VariationNode[],
    parentId: string | null,
    depth: number
  ): { next: VariationNode[]; changed: boolean } => {
    if (depth === parentUciPath.length) {
      const dup = siblings.find((s) => s.uci === moveData.uci);
      if (dup) {
        createdNode = dup;
        return { next: siblings, changed: false };
      }
      const isMain = siblings.length === 0;
      const newNode = buildVariationNode(hostLine, parentId, moveData, isMain);
      createdNode = newNode;
      return { next: [...siblings, newNode], changed: true };
    }

    const stepUci = parentUciPath[depth];
    const matchIdx = siblings.findIndex((s) => s.uci === stepUci);
    if (matchIdx === -1) return { next: siblings, changed: false };

    const target = siblings[matchIdx];
    const effChildren = getEffectiveChildren(target);
    const sub = insertAt(effChildren, target.id, depth + 1);
    if (!sub.changed) return { next: siblings, changed: false };

    const updatedParent: VariationNode = {
      ...target,
      children: sub.next,
    };
    if (target.variations !== undefined) {
      updatedParent.variations = sub.next.slice(1);
    }

    return {
      next: siblings.map((s, i) => (i === matchIdx ? updatedParent : s)),
      changed: true,
    };
  };

  const result = insertAt(hostLine.rootNodes, null, 0);
  if (!result.changed) {
    return {
      nextDbLines: dbLines,
      changed: false,
      nextUnifiedLine: unifiedLine,
      insertedNode: createdNode,
      alreadyExisted: Boolean(createdNode),
    };
  }

  const updatedHostLine = finalizeEditedLine(hostLine, result.next);
  const nextDbLines = dbLines.map((l, i) => (i === hostIdx ? updatedHostLine : l));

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
    updatedHostLine;

  const insertedNode = findNodeByUciPath(nextUnifiedLine, existingPath) ?? createdNode;

  return {
    nextDbLines,
    changed: true,
    nextUnifiedLine,
    insertedNode,
    alreadyExisted: false,
  };
}

/**
 * Replaces the move at `[...parentUciPath, replaceUci]` with `moveData`
 * (dropping any incompatible descendants of the replaced move).
 * Preserves sibling variations at that level and handles multi-line merged chapters
 * so the old move cannot resurrect on re-merge.
 */
export function replaceNextMoveInDatabaseLines(params: {
  dbLines: ImportedLine[];
  unifiedLine: ImportedLine;
  parentUciPath: string[];
  replaceUci: string;
  moveData: EditMoveInput;
  sm2Records: Record<string, Sm2Record>;
}): {
  nextDbLines: ImportedLine[];
  changed: boolean;
  nextUnifiedLine: ImportedLine | null;
  replacedNode: VariationNode | null;
  droppedDescendantsCount: number;
  orphanedSm2Keys: string[];
  deletedIds: Set<string>;
} {
  const { dbLines, unifiedLine, parentUciPath, replaceUci, moveData, sm2Records } = params;
  const { matchingIndices, targetChapterKey, targetStartFen } = findMatchingChapterIndices(
    dbLines,
    unifiedLine
  );

  const oldUnifiedPath = [...parentUciPath, replaceUci];
  const oldUnifiedNode = findNodeByUciPath(unifiedLine, oldUnifiedPath);
  const deletedIds = oldUnifiedNode ? collectSubtreeIds(oldUnifiedNode) : new Set<string>();
  const droppedDescendantsCount = oldUnifiedNode
    ? countSubtreeMoves(oldUnifiedNode).descendantsCount
    : 0;

  if (matchingIndices.length === 0) {
    return {
      nextDbLines: dbLines,
      changed: false,
      nextUnifiedLine: unifiedLine,
      replacedNode: null,
      droppedDescendantsCount: 0,
      orphanedSm2Keys: [],
      deletedIds: new Set<string>(),
    };
  }

  let primaryUpdated = false;
  const updates = new Map<number, ImportedLine>();

  for (const idx of matchingIndices) {
    const rawLine = dbLines[idx];

    const replaceIn = (
      siblings: VariationNode[],
      parentId: string | null,
      depth: number
    ): { next: VariationNode[]; changed: boolean } => {
      if (depth === parentUciPath.length) {
        const repIdx = siblings.findIndex((s) => s.uci === replaceUci);
        if (repIdx === -1) return { next: siblings, changed: false };

        if (!primaryUpdated) {
          primaryUpdated = true;
          const existingSame = siblings.findIndex((s) => s.uci === moveData.uci);
          if (existingSame !== -1 && existingSame !== repIdx) {
            // Target move already exists as a sibling: just remove the erroneous move
            const filtered = siblings
              .filter((_, i) => i !== repIdx)
              .map((s, i) => ({ ...s, isMainLineOfParent: i === 0 }));
            return { next: filtered, changed: true };
          }
          const isMain = repIdx === 0;
          const newNode = buildVariationNode(rawLine, parentId, moveData, isMain);
          const next = siblings.map((s, i) => (i === repIdx ? newNode : s));
          return { next, changed: true };
        }

        // Secondary raw line inside a merged chapter: prune the old erroneous move so it cannot resurrect
        const filtered = siblings
          .filter((_, i) => i !== repIdx)
          .map((s, i) => ({ ...s, isMainLineOfParent: i === 0 }));
        return { next: filtered, changed: true };
      }

      const stepUci = parentUciPath[depth];
      const matchIdx = siblings.findIndex((s) => s.uci === stepUci);
      if (matchIdx === -1) return { next: siblings, changed: false };

      const target = siblings[matchIdx];
      const effChildren = getEffectiveChildren(target);
      const sub = replaceIn(effChildren, target.id, depth + 1);
      if (!sub.changed) return { next: siblings, changed: false };

      const updatedParent: VariationNode = {
        ...target,
        children: sub.next,
      };
      if (target.variations !== undefined) {
        updatedParent.variations = sub.next.slice(1);
      }

      return {
        next: siblings.map((s, i) => (i === matchIdx ? updatedParent : s)),
        changed: true,
      };
    };

    const res = replaceIn(rawLine.rootNodes, null, 0);
    if (res.changed) {
      updates.set(idx, finalizeEditedLine(rawLine, res.next));
    }
  }

  // If the erroneous move wasn't found in raw lines, safely fall back to inserting the new move
  if (!primaryUpdated) {
    const ins = addVariationMoveInDatabaseLines({
      dbLines,
      unifiedLine,
      parentUciPath,
      moveData,
    });
    return {
      nextDbLines: ins.nextDbLines,
      changed: ins.changed,
      nextUnifiedLine: ins.nextUnifiedLine,
      replacedNode: ins.insertedNode,
      droppedDescendantsCount: 0,
      orphanedSm2Keys: [],
      deletedIds: new Set<string>(),
    };
  }

  const nextDbLines = dbLines.map((l, i) => updates.get(i) ?? l);
  const orphanedKeySet = new Set<string>();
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

  const replacedNode = nextUnifiedLine
    ? findNodeByUciPath(nextUnifiedLine, [...parentUciPath, moveData.uci])
    : null;

  return {
    nextDbLines,
    changed: true,
    nextUnifiedLine,
    replacedNode,
    droppedDescendantsCount,
    orphanedSm2Keys: Array.from(orphanedKeySet),
    deletedIds,
  };
}

/**
 * Updates the comment/annotation text for `targetNodeId` inside `unifiedLine`.
 * Saves to `dbLines` cleanly (including multi-line merged chapters so edited/cleared
 * comments persist accurately without old comments resurrecting on re-merge).
 */
export function updateNodeCommentInDatabaseLines(params: {
  dbLines: ImportedLine[];
  unifiedLine: ImportedLine;
  targetNodeId: string;
  newComment: string;
}): {
  nextDbLines: ImportedLine[];
  changed: boolean;
  nextUnifiedLine: ImportedLine | null;
} {
  const { dbLines, unifiedLine, targetNodeId, newComment } = params;
  const ctx = findNodeWithContext(unifiedLine, targetNodeId);
  if (!ctx) {
    return { nextDbLines: dbLines, changed: false, nextUnifiedLine: unifiedLine };
  }

  const cleanComment = newComment.trim();
  const { matchingIndices, targetChapterKey, targetStartFen } = findMatchingChapterIndices(
    dbLines,
    unifiedLine
  );
  if (matchingIndices.length === 0) {
    return { nextDbLines: dbLines, changed: false, nextUnifiedLine: unifiedLine };
  }

  let primarySet = false;
  const updates = new Map<number, ImportedLine>();

  for (const idx of matchingIndices) {
    const rawLine = dbLines[idx];

    const patchAt = (
      siblings: VariationNode[],
      depth: number
    ): { next: VariationNode[]; changed: boolean } => {
      const stepUci = ctx.uciPath[depth];
      const matchIdx = siblings.findIndex((s) => s.uci === stepUci);
      if (matchIdx === -1) return { next: siblings, changed: false };

      const target = siblings[matchIdx];
      if (depth === ctx.uciPath.length - 1) {
        const nextCommentAfter = !primarySet && cleanComment ? [cleanComment] : [];
        primarySet = true;
        const updatedNode: VariationNode = {
          ...target,
          commentBefore: [],
          commentAfter: nextCommentAfter,
        };
        return {
          next: siblings.map((s, i) => (i === matchIdx ? updatedNode : s)),
          changed: true,
        };
      }

      const effChildren = getEffectiveChildren(target);
      const sub = patchAt(effChildren, depth + 1);
      if (!sub.changed) return { next: siblings, changed: false };

      const updatedParent: VariationNode = {
        ...target,
        children: sub.next,
      };
      if (target.variations !== undefined) {
        updatedParent.variations = sub.next.slice(1);
      }

      return {
        next: siblings.map((s, i) => (i === matchIdx ? updatedParent : s)),
        changed: true,
      };
    };

    const res = patchAt(rawLine.rootNodes, 0);
    if (res.changed) {
      updates.set(idx, finalizeEditedLine(rawLine, res.next));
    }
  }

  if (updates.size === 0) {
    return { nextDbLines: dbLines, changed: false, nextUnifiedLine: unifiedLine };
  }

  const nextDbLines = dbLines.map((l, i) => updates.get(i) ?? l);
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

  return {
    nextDbLines,
    changed: true,
    nextUnifiedLine,
  };
}
