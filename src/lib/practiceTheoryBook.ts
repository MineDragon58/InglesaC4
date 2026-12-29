import { Chess } from 'chess.js';
import type { ContinuationEntry, ImportedLine, VariationNode } from '../types/database';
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

export interface TheoreticalMoveStep {
  plyOffset: number;
  moveNumber: number;
  turn: 'w' | 'b';
  san: string;
  uci: string;
  from: string;
  to: string;
  promotion?: 'q' | 'r' | 'b' | 'n';
  fenBefore: string;
  fenAfter: string;
  comment: string | null;
}

export interface TheoreticalAlternative {
  san: string;
  uci: string;
  from: string;
  to: string;
  promotion?: 'q' | 'r' | 'b' | 'n';
  isMainLine: boolean;
  chapterLabel: string;
  sourceLabel: string;
  variantTitle: string;
  comment: string | null;
  line: ImportedLine;
  node: VariationNode;
  continuation: TheoreticalMoveStep[];
}

export interface GameTheoryAnalysis {
  status:
    | 'no_repertoire'
    | 'user_deviated'
    | 'opponent_deviated'
    | 'end_of_line'
    | 'kept_all_moves';
  deviationPlyIndex: number | null;
  deviationMoveLabel: string | null;
  fenBeforeDeviation: string | null;
  lastInTheoryPlyIndex: number | null;
  lastInTheoryMoveLabel: string | null;
  lastInTheoryMoveNumber: number | null;
  chapterLabel: string | null;
  sourceLabel: string | null;
  variantTitle: string | null;
  primaryMove: TheoreticalAlternative | null;
  alternatives: TheoreticalAlternative[];
  targetLine: ImportedLine | null;
  targetNode: VariationNode | null;
  comment: string | null;
}

function joinNodeComments(node: VariationNode | null | undefined): string | null {
  if (!node) return null;
  const parts = [...(node.commentBefore ?? []), ...(node.commentAfter ?? [])]
    .map((c) => c.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  return parts.join(' ');
}

function buildTheoreticalContinuationFromNode(
  startNode: VariationNode,
  maxPlies: number
): TheoreticalMoveStep[] {
  const steps: TheoreticalMoveStep[] = [];
  let curr: VariationNode | undefined = startNode;
  let offset = 0;

  while (curr && offset < maxPlies) {
    const promotion =
      curr.promotion === 'q' ||
      curr.promotion === 'r' ||
      curr.promotion === 'b' ||
      curr.promotion === 'n'
        ? curr.promotion
        : undefined;
    steps.push({
      plyOffset: offset,
      moveNumber: curr.moveNumber,
      turn: curr.turn,
      san: curr.san,
      uci: curr.uci,
      from: curr.from,
      to: curr.to,
      promotion,
      fenBefore: curr.fenBefore,
      fenAfter: curr.fullFenAfter,
      comment: joinNodeComments(curr),
    });
    curr = curr.children[0];
    offset++;
  }

  return steps;
}

function formatMoveLabel(m: { moveNumber: number; turn: 'w' | 'b'; san: string }): string {
  return m.turn === 'w' ? `${m.moveNumber}. ${m.san}` : `${m.moveNumber}... ${m.san}`;
}

/**
 * Finds the first move where the user stepped outside the uploaded repertoire
 * using the exact same normalized 4-field FEN index as live play.
 * Returns the main theoretical move, valid alternatives, continuation (up to `maxContinuationPlies`
 * half-moves), provenance (chapter / variant / book), and any book comment.
 */
export function analyzeGameTheoryDeviation(params: {
  startFen: string;
  moves: Array<{
    plyIndex: number;
    moveNumber: number;
    turn: 'w' | 'b';
    san: string;
    uci: string;
    fenBefore: string;
    fenAfter: string;
  }>;
  userColor: 'w' | 'b';
  index: DatabaseIndex;
  hasScopedLines: boolean;
  maxContinuationPlies?: number;
}): GameTheoryAnalysis {
  const {
    startFen,
    moves,
    userColor,
    index,
    hasScopedLines,
    maxContinuationPlies = 8,
  } = params;

  const emptyBase: GameTheoryAnalysis = {
    status: 'no_repertoire',
    deviationPlyIndex: null,
    deviationMoveLabel: null,
    fenBeforeDeviation: null,
    lastInTheoryPlyIndex: null,
    lastInTheoryMoveLabel: null,
    lastInTheoryMoveNumber: null,
    chapterLabel: null,
    sourceLabel: null,
    variantTitle: null,
    primaryMove: null,
    alternatives: [],
    targetLine: null,
    targetNode: null,
    comment: null,
  };

  if (!hasScopedLines || moves.length === 0) {
    return emptyBase;
  }

  const startPos = queryPosition(index, startFen);
  if (!startPos.isDocumented) {
    return {
      ...emptyBase,
      status: 'opponent_deviated',
    };
  }

  const firstStartEntry =
    startPos.arrivingEntries.find((e) => e.node !== null) ?? startPos.arrivingEntries[0];

  let lastInTheoryPlyIndex: number | null = null;
  let lastInTheoryMoveLabel: string | null = null;
  let lastInTheoryMoveNumber: number | null = null;
  let lastChapterLabel: string | null = firstStartEntry
    ? firstStartEntry.effectiveChapter ||
      firstStartEntry.line.provenance.chapter ||
      firstStartEntry.line.title
    : null;
  let lastSourceLabel: string | null = firstStartEntry
    ? firstStartEntry.source.shortLabel || firstStartEntry.source.title
    : null;
  let lastVariantTitle: string | null = firstStartEntry?.line.title ?? null;
  let lastTargetLine: ImportedLine | null = firstStartEntry?.line ?? null;
  let lastTargetNode: VariationNode | null = firstStartEntry?.node ?? null;

  for (let i = 0; i < moves.length; i++) {
    const m = moves[i];
    const posBefore = queryPosition(index, m.fenBefore);
    const posAfter = queryPosition(index, m.fenAfter);

    if (!posAfter.isDocumented) {
      // Theory ended before this move was played (no transposition found after it either)
      if (posBefore.isDocumented && posBefore.continuations.length === 0) {
        return {
          ...emptyBase,
          status: 'end_of_line',
          lastInTheoryPlyIndex,
          lastInTheoryMoveLabel,
          lastInTheoryMoveNumber,
          chapterLabel: lastChapterLabel,
          sourceLabel: lastSourceLabel,
          variantTitle: lastVariantTitle,
          targetLine: lastTargetLine,
          targetNode: lastTargetNode,
        };
      }

      if (m.turn !== userColor) {
        return {
          ...emptyBase,
          status: 'opponent_deviated',
          lastInTheoryPlyIndex,
          lastInTheoryMoveLabel,
          lastInTheoryMoveNumber,
          chapterLabel: lastChapterLabel,
          sourceLabel: lastSourceLabel,
          variantTitle: lastVariantTitle,
          targetLine: lastTargetLine,
          targetNode: lastTargetNode,
        };
      }

      // First USER deviation! Gather all legal theoretical continuations from posBefore
      const alternatives: TheoreticalAlternative[] = [];
      let chess: Chess | null = null;
      try {
        chess = new Chess(m.fenBefore);
      } catch {
        chess = null;
      }

      for (const cont of posBefore.continuations) {
        const promotion =
          cont.promotion === 'q' ||
          cont.promotion === 'r' ||
          cont.promotion === 'b' ||
          cont.promotion === 'n'
            ? cont.promotion
            : undefined;
        let san = cont.san;
        let from = cont.from;
        let to = cont.to;
        let uci = cont.uci;
        if (chess) {
          try {
            const testChess = new Chess(chess.fen());
            const moved = testChess.move({ from: cont.from, to: cont.to, promotion });
            if (!moved) continue;
            san = moved.san;
            from = moved.from;
            to = moved.to;
            uci = `${moved.from}${moved.to}${moved.promotion ?? ''}`;
          } catch {
            continue;
          }
        }

        const mainEntry = cont.entries.find((e) => e.node.isMainLineOfParent);
        const chosenEntry = mainEntry ?? cont.entries[0];
        if (!chosenEntry) continue;

        const chapterLabel =
          chosenEntry.effectiveChapter ||
          chosenEntry.line.provenance.chapter ||
          chosenEntry.line.title;
        const sourceLabel = chosenEntry.source.shortLabel || chosenEntry.source.title;
        const continuation = buildTheoreticalContinuationFromNode(
          chosenEntry.node,
          maxContinuationPlies
        );

        alternatives.push({
          san,
          uci,
          from,
          to,
          promotion,
          isMainLine: Boolean(mainEntry),
          chapterLabel,
          sourceLabel,
          variantTitle: chosenEntry.line.title,
          comment: joinNodeComments(chosenEntry.node),
          line: chosenEntry.line,
          node: chosenEntry.node,
          continuation,
        });
      }

      // Main line moves first, preserving repertoire order on ties
      alternatives.sort((a, b) => Number(b.isMainLine) - Number(a.isMainLine));
      const primaryMove = alternatives[0] ?? null;

      const arrivingEntry =
        posBefore.arrivingEntries.find((e) => e.node !== null) ?? posBefore.arrivingEntries[0];
      const positionComment =
        joinNodeComments(arrivingEntry?.node) ?? primaryMove?.comment ?? null;

      // Prefer opening Estudio on the node right before deviation (parent of primaryMove.node),
      // or the arriving node itself, so Estudio displays the exact deviation position.
      let studyTargetLine = primaryMove?.line ?? arrivingEntry?.line ?? lastTargetLine;
      let studyTargetNode: VariationNode | null = null;
      if (primaryMove) {
        studyTargetLine = primaryMove.line;
        studyTargetNode = primaryMove.node.parentId
          ? (index.nodeById.get(primaryMove.node.parentId) ?? arrivingEntry?.node ?? null)
          : null;
      } else if (arrivingEntry) {
        studyTargetLine = arrivingEntry.line;
        studyTargetNode = arrivingEntry.node;
      }

      return {
        status: 'user_deviated',
        deviationPlyIndex: m.plyIndex,
        deviationMoveLabel: formatMoveLabel(m),
        fenBeforeDeviation: m.fenBefore,
        lastInTheoryPlyIndex,
        lastInTheoryMoveLabel,
        lastInTheoryMoveNumber,
        chapterLabel: primaryMove?.chapterLabel ?? lastChapterLabel,
        sourceLabel: primaryMove?.sourceLabel ?? lastSourceLabel,
        variantTitle: primaryMove?.variantTitle ?? lastVariantTitle,
        primaryMove,
        alternatives,
        targetLine: studyTargetLine,
        targetNode: studyTargetNode,
        comment: positionComment,
      };
    }

    // Move stayed inside theory
    lastInTheoryPlyIndex = m.plyIndex;
    lastInTheoryMoveLabel = formatMoveLabel(m);
    lastInTheoryMoveNumber = m.moveNumber;

    const arrivingEntry =
      posAfter.arrivingEntries.find((e) => e.node !== null) ?? posAfter.arrivingEntries[0];
    if (arrivingEntry) {
      lastChapterLabel =
        arrivingEntry.effectiveChapter ||
        arrivingEntry.line.provenance.chapter ||
        arrivingEntry.line.title;
      lastSourceLabel = arrivingEntry.source.shortLabel || arrivingEntry.source.title;
      lastVariantTitle = arrivingEntry.line.title;
      lastTargetLine = arrivingEntry.line;
      lastTargetNode = arrivingEntry.node;
    }
  }

  const finalPos = queryPosition(index, moves[moves.length - 1].fenAfter);
  return {
    ...emptyBase,
    status: finalPos.continuations.length === 0 ? 'end_of_line' : 'kept_all_moves',
    lastInTheoryPlyIndex,
    lastInTheoryMoveLabel,
    lastInTheoryMoveNumber,
    chapterLabel: lastChapterLabel,
    sourceLabel: lastSourceLabel,
    variantTitle: lastVariantTitle,
    targetLine: lastTargetLine,
    targetNode: lastTargetNode,
  };
}
