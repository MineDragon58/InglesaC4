import { Chess } from 'chess.js';
import type { ContinuationEntry, ImportedLine } from '../types/database';
import { queryPosition, type DatabaseIndex } from './databaseIndex';

export type TheoryPreference = 'mainline' | 'random';

export interface RepertoireMoveChoice {
  from: string;
  to: string;
  promotion?: 'q' | 'r' | 'b' | 'n';
  san: string;
  uci: string;
  chapterLabel: string;
  sourceLabel: string;
  isMainLine: boolean;
}

export interface RepertoireLookupResult {
  status: 'in_theory' | 'missing_position' | 'end_of_line';
  move: RepertoireMoveChoice | null;
  totalCandidates: number;
}

export interface TheoryExitState {
  mode: 'in_theory' | 'out_of_theory';
  reason: null | 'user_deviated' | 'end_of_line' | 'no_repertoire';
  exitPlyIndex: number | null;
  exitMoveLabel: string | null;
  lastChapterLabel: string | null;
}

interface CandidateMove {
  entry: ContinuationEntry;
  from: string;
  to: string;
  promotion?: 'q' | 'r' | 'b' | 'n';
  san: string;
  uci: string;
  isMainLine: boolean;
}

/**
 * Queries the normalized 4-field FEN index (recognizing transpositions)
 * and selects a strictly legal move from the user's uploaded repertoire.
 * Never calls any engine or AI model.
 */
export function pickRepertoireReply(params: {
  fen: string;
  index: DatabaseIndex;
  preference?: TheoryPreference;
  randomFn?: () => number;
}): RepertoireLookupResult {
  const { fen, index, preference = 'mainline', randomFn = Math.random } = params;
  const pos = queryPosition(index, fen);

  if (!pos.isDocumented) {
    return { status: 'missing_position', move: null, totalCandidates: 0 };
  }
  if (pos.continuations.length === 0) {
    return { status: 'end_of_line', move: null, totalCandidates: 0 };
  }

  let chess: Chess;
  try {
    chess = new Chess(fen);
  } catch {
    return { status: 'missing_position', move: null, totalCandidates: 0 };
  }

  const legalCandidates: CandidateMove[] = [];
  for (const cont of pos.continuations) {
    const promotion =
      cont.promotion === 'q' ||
      cont.promotion === 'r' ||
      cont.promotion === 'b' ||
      cont.promotion === 'n'
        ? cont.promotion
        : undefined;

    // Validate legality on the exact current board state
    const testChess = new Chess(chess.fen());
    let moved;
    try {
      moved = testChess.move({ from: cont.from, to: cont.to, promotion });
    } catch {
      continue;
    }
    if (!moved) continue;

    const mainEntry = cont.entries.find((e) => e.node.isMainLineOfParent);
    const chosenEntry = mainEntry ?? cont.entries[0];
    if (!chosenEntry) continue;

    legalCandidates.push({
      entry: chosenEntry,
      from: moved.from,
      to: moved.to,
      promotion: moved.promotion as CandidateMove['promotion'],
      san: moved.san,
      uci: `${moved.from}${moved.to}${moved.promotion ?? ''}`,
      isMainLine: Boolean(mainEntry),
    });
  }

  if (legalCandidates.length === 0) {
    return { status: 'end_of_line', move: null, totalCandidates: 0 };
  }

  let pool = legalCandidates;
  if (preference === 'mainline') {
    const mainOnly = legalCandidates.filter((c) => c.isMainLine);
    if (mainOnly.length > 0) {
      pool = mainOnly;
    }
  }

  const pickIdx = Math.min(
    pool.length - 1,
    Math.max(0, Math.floor(randomFn() * pool.length))
  );
  const chosen = pool[pickIdx];

  return {
    status: 'in_theory',
    move: {
      from: chosen.from,
      to: chosen.to,
      promotion: chosen.promotion,
      san: chosen.san,
      uci: chosen.uci,
      chapterLabel:
        chosen.entry.effectiveChapter ||
        chosen.entry.line.provenance.chapter ||
        chosen.entry.line.title,
      sourceLabel: chosen.entry.source.shortLabel || chosen.entry.source.title,
      isMainLine: chosen.isMainLine,
    },
    totalCandidates: legalCandidates.length,
  };
}

/**
 * Checks whether a FEN is still documented inside the repertoire index.
 */
export function evaluatePositionTheoryStatus(
  fen: string,
  index: DatabaseIndex
): { status: 'in_theory' | 'missing_position' | 'end_of_line'; chapterLabel: string | null } {
  const pos = queryPosition(index, fen);
  if (!pos.isDocumented) {
    return { status: 'missing_position', chapterLabel: null };
  }
  const firstEntry = pos.arrivingEntries.find((e) => e.node !== null) ?? pos.arrivingEntries[0];
  const chapterLabel = firstEntry
    ? firstEntry.effectiveChapter || firstEntry.line.provenance.chapter || firstEntry.line.title
    : null;
  if (pos.continuations.length === 0) {
    return { status: 'end_of_line', chapterLabel };
  }
  return { status: 'in_theory', chapterLabel };
}

/**
 * Reconstructs the theory status after undo / start by scanning played positions in order.
 */
export function computeTheoryStatusFromHistory(params: {
  startFen: string;
  moves: Array<{ plyIndex: number; moveNumber: number; turn: 'w' | 'b'; san: string; fenAfter: string }>;
  index: DatabaseIndex;
  hasScopedLines: boolean;
}): TheoryExitState {
  const { startFen, moves, index, hasScopedLines } = params;
  if (!hasScopedLines) {
    return {
      mode: 'out_of_theory',
      reason: 'no_repertoire',
      exitPlyIndex: null,
      exitMoveLabel: null,
      lastChapterLabel: null,
    };
  }

  const startEval = evaluatePositionTheoryStatus(startFen, index);
  if (startEval.status !== 'in_theory') {
    return {
      mode: 'out_of_theory',
      reason: startEval.status === 'end_of_line' ? 'end_of_line' : 'user_deviated',
      exitPlyIndex: -1,
      exitMoveLabel: 'Posición inicial',
      lastChapterLabel: startEval.chapterLabel,
    };
  }

  let lastChapterLabel = startEval.chapterLabel;
  for (let i = 0; i < moves.length; i++) {
    const m = moves[i];
    const isLast = i === moves.length - 1;
    const pos = queryPosition(index, m.fenAfter);
    if (!pos.isDocumented) {
      const label = m.turn === 'w' ? `${m.moveNumber}. ${m.san}` : `${m.moveNumber}... ${m.san}`;
      return {
        mode: 'out_of_theory',
        reason: 'user_deviated',
        exitPlyIndex: m.plyIndex,
        exitMoveLabel: label,
        lastChapterLabel,
      };
    }
    const entry = pos.arrivingEntries.find((e) => e.node !== null) ?? pos.arrivingEntries[0];
    if (entry) {
      lastChapterLabel =
        entry.effectiveChapter || entry.line.provenance.chapter || entry.line.title;
    }
    if (isLast && pos.continuations.length === 0) {
      const label = m.turn === 'w' ? `${m.moveNumber}. ${m.san}` : `${m.moveNumber}... ${m.san}`;
      return {
        mode: 'out_of_theory',
        reason: 'end_of_line',
        exitPlyIndex: m.plyIndex,
        exitMoveLabel: label,
        lastChapterLabel,
      };
    }
  }

  return {
    mode: 'in_theory',
    reason: null,
    exitPlyIndex: null,
    exitMoveLabel: null,
    lastChapterLabel,
  };
}

/**
 * Helper to tell if a chapter/volume scope actually has indexed lines.
 */
export function countPlayableLines(lines: ImportedLine[]): number {
  let count = 0;
  for (const l of lines) {
    if (l.rootNodes.length > 0 && l.stats.totalMoves > 0) count++;
  }
  return count;
}
