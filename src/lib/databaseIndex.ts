import type {
  BookSource,
  ContinuationEntry,
  ContinuationGroup,
  ImportedLine,
  PathStep,
  PositionEntry,
  PositionRecord,
  VariationNode,
} from '../types/database';
import { normalizeFen } from './chessUtils';

export interface DatabaseIndex {
  positions: Map<string, PositionRecord>;
  nodeToLine: Map<string, ImportedLine>;
  nodeById: Map<string, VariationNode>;
  sourceById: Map<string, BookSource>;
  totalUniquePositions: number;
  totalMovesIndexed: number;
  totalTranspositions: number;
  duplicateNodeIds: string[];
  fenMismatchNodeIds: string[];
}

/**
 * Combines all active imported lines across all selected books into a single
 * transposition-aware FEN position index WITHOUT losing any line's provenance
 * (book, volume, chapter, page, comments, or NAGs).
 *
 * Includes defensive guards against duplicate node IDs and corrupted tree
 * references so continuations are never duplicated silently.
 */
export function buildDatabaseIndex(
  sources: BookSource[],
  lines: ImportedLine[],
  activeSourceIds: Set<string>
): DatabaseIndex {
  const sourceById = new Map<string, BookSource>();
  for (const s of sources) sourceById.set(s.id, s);

  const positions = new Map<string, PositionRecord>();
  const nodeToLine = new Map<string, ImportedLine>();
  const nodeById = new Map<string, VariationNode>();
  const visitedNodeIds = new Set<string>();
  const duplicateNodeIds: string[] = [];
  const fenMismatchNodeIds: string[] = [];

  const ensurePosition = (fen: string): PositionRecord => {
    const key = normalizeFen(fen);
    let rec = positions.get(key);
    if (!rec) {
      rec = {
        normalizedFen: key,
        isDocumented: true,
        arrivingEntries: [],
        continuations: [],
        sourceIds: [],
        isTransposition: false,
        distinctMoveOrders: 0,
      };
      positions.set(key, rec);
    }
    return rec;
  };

  let totalMovesIndexed = 0;

  const registerSourceId = (list: string[], sourceId: string) => {
    if (!list.includes(sourceId)) list.push(sourceId);
  };

  const addContinuation = (
    posRec: PositionRecord,
    node: VariationNode,
    line: ImportedLine,
    source: BookSource
  ) => {
    let group = posRec.continuations.find((c) => c.uci === node.uci);
    if (!group) {
      group = {
        san: node.san,
        uci: node.uci,
        from: node.from,
        to: node.to,
        promotion: node.promotion,
        fenAfter: node.fenAfter,
        entries: [],
        sourceIds: [],
        hasComments: false,
        isTranspositionTarget: false,
        nags: [],
      };
      posRec.continuations.push(group);
    }

    // Never duplicate the exact same node entry inside a continuation group
    if (group.entries.some((e) => e.node.id === node.id)) {
      return;
    }

    const entry: ContinuationEntry = {
      node,
      line,
      source,
      effectiveChapter: node.chapterOverride || line.provenance.chapter,
      effectivePage: node.pageOverride || line.provenance.page,
      effectiveSection: node.sectionOverride || line.provenance.section,
    };
    group.entries.push(entry);
    registerSourceId(group.sourceIds, source.id);

    if (node.commentBefore.length > 0 || node.commentAfter.length > 0) {
      group.hasComments = true;
    }
    for (const nag of node.nags) {
      if (!group.nags.includes(nag)) group.nags.push(nag);
    }
  };

  const traverse = (
    nodes: VariationNode[],
    line: ImportedLine,
    source: BookSource,
    parentFen: string
  ) => {
    const normalizedParentFen = normalizeFen(parentFen);
    const parentPos = ensurePosition(normalizedParentFen);
    registerSourceId(parentPos.sourceIds, source.id);

    for (const node of nodes) {
      if (visitedNodeIds.has(node.id)) {
        duplicateNodeIds.push(node.id);
        continue;
      }
      visitedNodeIds.add(node.id);

      if (node.fenBefore !== normalizedParentFen) {
        fenMismatchNodeIds.push(node.id);
      }

      totalMovesIndexed++;
      nodeToLine.set(node.id, line);
      nodeById.set(node.id, node);

      // Register edge (continuation) from parent position
      addContinuation(parentPos, node, line, source);

      // Register arriving node at target position (preserving per-source provenance & comments)
      const targetPos = ensurePosition(node.fenAfter);
      registerSourceId(targetPos.sourceIds, source.id);
      if (!targetPos.arrivingEntries.some((e) => e.node?.id === node.id)) {
        targetPos.arrivingEntries.push({
          node,
          line,
          source,
          effectiveChapter: node.chapterOverride || line.provenance.chapter,
          effectivePage: node.pageOverride || line.provenance.page,
          effectiveSection: node.sectionOverride || line.provenance.section,
          comments: [...node.commentBefore, ...node.commentAfter],
        });
      }

      if (node.children.length > 0) {
        traverse(node.children, line, source, node.fullFenAfter);
      }
    }
  };

  const filteredLines = lines.filter((l) => activeSourceIds.has(l.sourceId));

  for (const line of filteredLines) {
    const source = sourceById.get(line.sourceId);
    if (!source) continue;

    const startPos = ensurePosition(line.startingFen);
    registerSourceId(startPos.sourceIds, source.id);

    if (line.rootComments.length > 0 || line.rootNodes.length > 0) {
      if (
        !startPos.arrivingEntries.some(
          (e) => e.node === null && e.line.id === line.id
        )
      ) {
        startPos.arrivingEntries.push({
          node: null,
          line,
          source,
          effectiveChapter: line.provenance.chapter,
          effectivePage: line.provenance.page,
          effectiveSection: line.provenance.section,
          isRootComment: true,
          comments: [...line.rootComments],
        });
      }
    }

    traverse(line.rootNodes, line, source, line.startingFen);
  }

  // Second pass: mark transpositions (positions reached by >1 distinct previous FEN / move order)
  let totalTranspositions = 0;
  for (const rec of positions.values()) {
    const prevFens = new Set<string>();
    for (const arr of rec.arrivingEntries) {
      if (arr.node) {
        prevFens.add(arr.node.fenBefore);
      }
    }
    rec.distinctMoveOrders = prevFens.size;
    rec.isTransposition = prevFens.size >= 2;
    if (rec.isTransposition) totalTranspositions++;
  }

  // Mark continuation groups whose target is a transposition
  for (const rec of positions.values()) {
    for (const cont of rec.continuations) {
      const target = positions.get(cont.fenAfter);
      cont.isTranspositionTarget = Boolean(target?.isTransposition);
    }
  }

  return {
    positions,
    nodeToLine,
    nodeById,
    sourceById,
    totalUniquePositions: positions.size,
    totalMovesIndexed,
    totalTranspositions,
    duplicateNodeIds,
    fenMismatchNodeIds,
  };
}

/**
 * Queries a normalized FEN in the combined database index.
 * Explicitly distinguishes documented vs undocumented positions.
 */
export function queryPosition(
  index: DatabaseIndex,
  fen: string
): PositionRecord {
  const key = normalizeFen(fen);
  const existing = index.positions.get(key);
  if (existing) return existing;

  return {
    normalizedFen: key,
    isDocumented: false,
    arrivingEntries: [],
    continuations: [],
    sourceIds: [],
    isTransposition: false,
    distinctMoveOrders: 0,
  };
}

/**
 * Annotates a PathStep array with whether each step exists in the database.
 */
export function annotatePathWithDatabase(
  steps: PathStep[],
  index: DatabaseIndex
): PathStep[] {
  return steps.map((s) => ({
    ...s,
    isDocumented: index.positions.has(normalizeFen(s.fenAfter)),
  }));
}

/**
 * Converts a sequence of VariationNodes from a line root into PathStep[]
 * suitable for the chessboard breadcrumb and transport controls.
 */
export function variationNodesToPath(nodes: VariationNode[]): PathStep[] {
  return nodes.map((n) => ({
    san: n.san,
    uci: n.uci,
    from: n.from,
    to: n.to,
    promotion: n.promotion,
    fenBefore: n.fenBefore,
    fenAfter: n.fenAfter,
    fullFenAfter: n.fullFenAfter,
    ply: n.ply,
    moveNumber: n.moveNumber,
    turn: n.turn,
    nodeId: n.id,
    isDocumented: true,
  }));
}
