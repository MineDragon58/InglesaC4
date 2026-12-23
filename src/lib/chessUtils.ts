import { Chess } from 'chess.js';
import type { PathStep } from '../types/database';

export const STANDARD_STARTING_FEN =
  'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

/**
 * Normalizes a FEN to its first 4 fields (board placement, active turn,
 * castling availability, en-passant target) to detect transpositions reliably.
 */
export function normalizeFen(fen: string): string {
  const parts = fen.trim().split(/\s+/);
  return parts.slice(0, 4).join(' ');
}

export const NAG_SYMBOLS: Record<string, { symbol: string; label: string }> = {
  $1: { symbol: '!', label: 'Buena jugada' },
  $2: { symbol: '?', label: 'Error' },
  $3: { symbol: '!!', label: 'Jugada brillante' },
  $4: { symbol: '??', label: 'Error grave' },
  $5: { symbol: '!?', label: 'Jugada interesante' },
  $6: { symbol: '?!', label: 'Jugada dudosa' },
  $7: { symbol: '□', label: 'Única' },
  $10: { symbol: '=', label: 'Igualdad' },
  $11: { symbol: '=', label: 'Posición igualada' },
  $12: { symbol: '=', label: 'Igualdad dinámica' },
  $13: { symbol: '∞', label: 'Posición poco clara' },
  $14: { symbol: '+=', label: 'Ligera ventaja blanca' },
  $15: { symbol: '=+', label: 'Ligera ventaja negra' },
  $16: { symbol: '±', label: 'Ventaja blanca' },
  $17: { symbol: '∓', label: 'Ventaja negra' },
  $18: { symbol: '+-', label: 'Ventaja decisiva blanca' },
  $19: { symbol: '-+', label: 'Ventaja decisiva negra' },
  $22: { symbol: '⨀', label: 'Zugzwang' },
  $32: { symbol: '⟳', label: 'Iniciativa / desarrollo' },
  $36: { symbol: '→', label: 'Iniciativa' },
  $40: { symbol: '↑', label: 'Ataque' },
  $44: { symbol: '⇄', label: 'Contrajuego' },
  $132: { symbol: '⇄', label: 'Contrajuego' },
  $138: { symbol: '⊕', label: 'Apuro de tiempo' },
  $140: { symbol: '∆', label: 'Con la idea de' },
  $142: { symbol: '⌓', label: 'Mejor era' },
  $146: { symbol: 'N', label: 'Novedad' },
};

const SUFFIX_TO_NAG: Record<string, string> = {
  '!!': '$3',
  '??': '$4',
  '!?': '$5',
  '?!': '$6',
  '!': '$1',
  '?': '$2',
};

export function formatNag(nag: string): string {
  return NAG_SYMBOLS[nag]?.symbol ?? nag;
}

export function describeNag(nag: string): string {
  return NAG_SYMBOLS[nag]?.label ?? nag;
}

export function extractSanAndSuffixNags(token: string): {
  cleanSan: string;
  nags: string[];
} {
  const nags: string[] = [];
  let clean = token.trim();

  // Strip trailing move annotation suffixes (!?, ?!, !!, ??, !, ?)
  let changed = true;
  while (changed) {
    changed = false;
    for (const suffix of ['!!', '??', '!?', '?!', '!', '?']) {
      if (clean.endsWith(suffix)) {
        nags.unshift(SUFFIX_TO_NAG[suffix]);
        clean = clean.slice(0, -suffix.length);
        changed = true;
        break;
      }
    }
  }

  return { cleanSan: clean, nags };
}

export function getMoveNumberAndTurn(fen: string): {
  moveNumber: number;
  turn: 'w' | 'b';
} {
  const parts = fen.trim().split(/\s+/);
  const turn = parts[1] === 'b' ? 'b' : 'w';
  const moveNumber = Number.parseInt(parts[5] ?? '1', 10) || 1;
  return { moveNumber, turn };
}

export interface ParsedSequenceResult {
  steps: PathStep[];
  finalFen: string;
  normalizedFinalFen: string;
  error?: string;
}

/**
 * Parses a human-entered move sequence (e.g. "1. c4 e5 2. Nc3 Nf6" or
 * "c4 e5 Nc3 g6" or Spanish algebraic notation like "1. c4 e5 2. Cc3 Cf6")
 * from a starting FEN using chess.js strictly.
 */
export function parseMoveSequence(
  input: string,
  startingFen: string = STANDARD_STARTING_FEN
): ParsedSequenceResult {
  const cleanedInput = input
    .replace(/\{[^}]*\}/g, ' ')
    .replace(/;[^\n]*/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\$\d+/g, ' ')
    .replace(/[!?]+/g, ' ')
    // Normalize common PGN quirks like "1.c4" -> "1. c4"
    .replace(/(\d+\.+)\s*/g, ' ')
    .replace(/\s+(1-0|0-1|1\/2-1\/2|\*)\s*$/g, ' ')
    .trim();

  const chess = new Chess(startingFen);
  const steps: PathStep[] = [];

  if (!cleanedInput) {
    return {
      steps: [],
      finalFen: chess.fen(),
      normalizedFinalFen: normalizeFen(chess.fen()),
    };
  }

  const tokens = cleanedInput.split(/\s+/).filter(Boolean);

  for (let i = 0; i < tokens.length; i++) {
    const rawToken = tokens[i];
    if (rawToken === '...' || rawToken === '..') continue;
    if (/^(1-0|0-1|1\/2-1\/2|\*)$/.test(rawToken)) break;

    const candidates = getSpanishNormalizedCandidates(rawToken);
    let moved = null;
    for (const candidate of candidates) {
      try {
        moved = chess.move(candidate, { strict: false });
        if (moved) break;
      } catch {
        // try next candidate
      }
    }

    if (!moved) {
      return {
        steps,
        finalFen: chess.fen(),
        normalizedFinalFen: normalizeFen(chess.fen()),
        error: `No se reconoce la jugada ilegal o inválida "${rawToken}" en la posición actual (tras ${steps.length} jugadas).`,
      };
    }

    const beforeFen = moved.before;
    const afterFen = moved.after;
    const { moveNumber, turn } = getMoveNumberAndTurn(beforeFen);

    steps.push({
      san: moved.san,
      uci: `${moved.from}${moved.to}${moved.promotion ?? ''}`,
      from: moved.from,
      to: moved.to,
      promotion: moved.promotion,
      fenBefore: normalizeFen(beforeFen),
      fenAfter: normalizeFen(afterFen),
      fullFenAfter: afterFen,
      ply: steps.length + 1,
      moveNumber,
      turn,
      isDocumented: false,
    });
  }

  return {
    steps,
    finalFen: chess.fen(),
    normalizedFinalFen: normalizeFen(chess.fen()),
  };
}

/**
 * Supports optional Spanish SAN piece letters (C=N, A=B, T=R, D=Q, R=K)
 * alongside standard English SAN.
 */
function getSpanishNormalizedCandidates(token: string): string[] {
  const candidates = [token];
  const spanishMap: Record<string, string> = {
    C: 'N',
    A: 'B',
    T: 'R',
    D: 'Q',
    R: 'K',
  };
  if (token.length >= 2 && spanishMap[token[0]] && token[0] !== 'O') {
    const rest = token.slice(1);
    // Avoid turning "Ra1" (English rook) into "Ka1" unless rook fails first
    candidates.push(spanishMap[token[0]] + rest);
  }
  return candidates;
}

export function formatMoveSequenceText(steps: PathStep[]): string {
  if (steps.length === 0) return '';
  const parts: string[] = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.turn === 'w') {
      parts.push(`${step.moveNumber}. ${step.san}`);
    } else if (i === 0) {
      parts.push(`${step.moveNumber}... ${step.san}`);
    } else {
      parts.push(step.san);
    }
  }
  return parts.join(' ');
}

export function formatPlyPrefix(moveNumber: number, turn: 'w' | 'b', showBlackNumber = false): string {
  if (turn === 'w') return `${moveNumber}.`;
  return showBlackNumber ? `${moveNumber}...` : '';
}

export function createSimpleId(prefix = 'id'): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function getTurnFromFen(fen: string): 'w' | 'b' {
  const parts = fen.trim().split(/\s+/);
  return parts[1] === 'b' ? 'b' : 'w';
}

export function getLegalPromotion(
  fen: string,
  from: string,
  to: string
): boolean {
  const chess = new Chess(fen);
  const piece = chess.get(from as never);
  if (!piece || piece.type !== 'p') return false;
  const targetRank = to[1];
  if ((piece.color === 'w' && targetRank === '8') || (piece.color === 'b' && targetRank === '1')) {
    const moves = chess.moves({ square: from as never, verbose: true });
    return moves.some((m) => m.to === to && Boolean(m.promotion));
  }
  return false;
}
