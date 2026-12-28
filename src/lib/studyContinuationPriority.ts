import type {
  ContinuationEntry,
  ContinuationGroup,
  ImportedLine,
  PositionRecord,
} from '../types/database';

function normalizeChapterKey(chapter: string): string {
  return chapter
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function getEntryRank(
  entry: ContinuationEntry,
  activeLine: ImportedLine | null,
  activeNodeId: string | null,
  activeChapterKey: string
): number {
  if (!activeLine) return 6;

  // 1. Direct child of the currently active node (or root move when at starting position of activeLine)
  const isDirectActiveParent = activeNodeId
    ? entry.node.parentId === activeNodeId
    : entry.line.id === activeLine.id && entry.node.parentId === null;

  if (isDirectActiveParent) {
    return entry.node.isMainLineOfParent ? 0 : 1;
  }

  // 2. Same active line reached via transposition within the chapter
  if (entry.line.id === activeLine.id) {
    return entry.node.isMainLineOfParent ? 2 : 3;
  }

  // 3. Same volume/source and meaningful chapter name
  const hasRealChapterName =
    activeChapterKey.length > 0 && activeChapterKey !== 'sin capitulo asignado';
  if (
    hasRealChapterName &&
    entry.line.sourceId === activeLine.sourceId &&
    normalizeChapterKey(entry.effectiveChapter || entry.line.provenance.chapter || entry.line.title) ===
      activeChapterKey
  ) {
    return entry.node.isMainLineOfParent ? 4 : 5;
  }

  // 4. Other chapters / volumes (secondary alternatives)
  return 6;
}

export interface PrioritizedContinuationInfo {
  uci: string;
  bestRank: number;
  isFromActiveChapter: boolean;
  isPrimaryForActiveChapter: boolean;
}

export interface PrioritizedPositionResult {
  record: PositionRecord;
  metaByUci: Map<string, PrioritizedContinuationInfo>;
  hasActiveChapterMoves: boolean;
}

/**
 * Re-orders a PositionRecord's continuations (and each continuation's entries)
 * so moves belonging to the currently selected Study chapter always come first
 * as the primary recommended move, while moves from other chapters remain
 * available below as secondary alternatives.
 */
export function prioritizePositionRecordForActiveLine(
  record: PositionRecord,
  activeLine: ImportedLine | null,
  activeNodeId: string | null
): PrioritizedPositionResult {
  const metaByUci = new Map<string, PrioritizedContinuationInfo>();
  if (!activeLine || record.continuations.length === 0) {
    for (const cont of record.continuations) {
      metaByUci.set(cont.uci, {
        uci: cont.uci,
        bestRank: 6,
        isFromActiveChapter: false,
        isPrimaryForActiveChapter: false,
      });
    }
    return { record, metaByUci, hasActiveChapterMoves: false };
  }

  const activeChapterKey = normalizeChapterKey(
    activeLine.provenance.chapter || activeLine.title
  );

  const scored = record.continuations.map((cont, originalIdx) => {
    const scoredEntries = cont.entries.map((entry, entryIdx) => ({
      entry,
      entryIdx,
      rank: getEntryRank(entry, activeLine, activeNodeId, activeChapterKey),
    }));
    scoredEntries.sort((a, b) => a.rank - b.rank || a.entryIdx - b.entryIdx);

    const bestRank = scoredEntries[0]?.rank ?? 6;
    const sortedEntries = scoredEntries.map((s) => s.entry);
    const reorderedCont: ContinuationGroup = {
      ...cont,
      entries: sortedEntries,
    };

    return { cont: reorderedCont, bestRank, originalIdx };
  });

  scored.sort((a, b) => a.bestRank - b.bestRank || a.originalIdx - b.originalIdx);

  const hasActiveChapterMoves = scored.some((s) => s.bestRank <= 5);
  const firstActive = hasActiveChapterMoves ? scored[0] : null;

  for (const s of scored) {
    metaByUci.set(s.cont.uci, {
      uci: s.cont.uci,
      bestRank: s.bestRank,
      isFromActiveChapter: s.bestRank <= 5,
      isPrimaryForActiveChapter: Boolean(firstActive && s.cont.uci === firstActive.cont.uci),
    });
  }

  // Also prefer arriving entries matching activeNodeId -> activeLine.id -> same chapter
  const arrivingScored = record.arrivingEntries.map((entry, idx) => {
    let rank = 3;
    if (activeNodeId && entry.node?.id === activeNodeId) rank = 0;
    else if (entry.line.id === activeLine.id) rank = 1;
    else if (
      entry.line.sourceId === activeLine.sourceId &&
      normalizeChapterKey(entry.effectiveChapter || entry.line.provenance.chapter || entry.line.title) ===
        activeChapterKey
    ) {
      rank = 2;
    }
    return { entry, idx, rank };
  });
  arrivingScored.sort((a, b) => a.rank - b.rank || a.idx - b.idx);

  return {
    record: {
      ...record,
      continuations: scored.map((s) => s.cont),
      arrivingEntries: arrivingScored.map((s) => s.entry),
    },
    metaByUci,
    hasActiveChapterMoves,
  };
}
