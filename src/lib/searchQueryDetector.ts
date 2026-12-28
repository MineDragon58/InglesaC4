import { Chess } from 'chess.js';
import {
  STANDARD_STARTING_FEN,
  normalizeFen,
  parseMoveSequence,
} from './chessUtils';
import type { ImportedLine, VariationNode } from '../types/database';
import { findNodePathInLine } from './pgnParser';

export type DetectedSearchMode =
  | { mode: 'text' }
  | {
      mode: 'fen';
      normalizedFen: string;
      fullFen: string;
      inputUciOrder: null;
      displayLabel: string;
    }
  | {
      mode: 'san';
      normalizedFen: string;
      fullFen: string;
      inputUciOrder: string[];
      movesCount: number;
      displayLabel: string;
    };

const FEN_RANKS_REGEX = /^[pnbrqkPNBRQK1-8]{1,8}(?:\/[pnbrqkPNBRQK1-8]{1,8}){7}$/;

/**
 * Checks whether a trimmed string looks like a 4-to-6 field chess FEN and
 * validates legality via chess.js.
 */
function tryParseFenQuery(trimmed: string): { normalizedFen: string; fullFen: string } | null {
  const parts = trimmed.split(/\s+/);
  if (parts.length < 4 || parts.length > 6) return null;
  if (!FEN_RANKS_REGEX.test(parts[0])) return null;
  if (parts[1] !== 'w' && parts[1] !== 'b') return null;
  if (!/^(?:-|[KQkq]{1,4})$/.test(parts[2])) return null;
  if (!/^(?:-|[a-h][36])$/.test(parts[3])) return null;

  const candidate =
    parts.length === 4 ? `${parts.join(' ')} 0 1` : parts.length === 5 ? `${parts.join(' ')} 1` : parts.join(' ');
  try {
    const chess = new Chess(candidate);
    const full = chess.fen();
    return { normalizedFen: normalizeFen(full), fullFen: full };
  } catch {
    return null;
  }
}

/**
 * Automatically detects whether a search box query is:
 *  - a FEN position (4-6 fields)
 *  - a legal PGN/SAN move sequence from the starting position
 *  - plain text (default)
 */
export function detectSearchQueryMode(rawQuery: string): DetectedSearchMode {
  const trimmed = rawQuery.trim();
  if (!trimmed) return { mode: 'text' };

  const fenMatch = tryParseFenQuery(trimmed);
  if (fenMatch) {
    return {
      mode: 'fen',
      normalizedFen: fenMatch.normalizedFen,
      fullFen: fenMatch.fullFen,
      inputUciOrder: null,
      displayLabel: fenMatch.normalizedFen,
    };
  }

  // Only attempt SAN parsing if the query contains chess move-like characters (avoid wasting work on prose)
  if (!/^[0-9.\sKQRBNabcdefghxO=+!?#-]+$/.test(trimmed)) {
    return { mode: 'text' };
  }

  const parsed = parseMoveSequence(trimmed, STANDARD_STARTING_FEN);
  if (!parsed.error && parsed.steps.length > 0) {
    const last = parsed.steps[parsed.steps.length - 1];
    const formatted = parsed.steps
      .map((s) => (s.turn === 'w' ? `${s.moveNumber}. ${s.san}` : s.san))
      .join(' ');
    return {
      mode: 'san',
      normalizedFen: normalizeFen(last.fullFenAfter),
      fullFen: last.fullFenAfter,
      inputUciOrder: parsed.steps.map((s) => s.uci),
      movesCount: parsed.steps.length,
      displayLabel: formatted,
    };
  }

  return { mode: 'text' };
}

/**
 * Computes the formatted move order and UCI sequence leading to a specific node
 * inside an ImportedLine.
 */
export function getLineMoveOrderToNode(
  line: ImportedLine,
  node: VariationNode | null
): { moveOrderText: string; uciOrder: string[] } {
  if (!node) return { moveOrderText: 'Posición inicial', uciOrder: [] };
  const path = findNodePathInLine(line, node.id);
  if (!path || path.length === 0) {
    return { moveOrderText: node.san, uciOrder: [node.uci] };
  }

  const parts: string[] = [];
  const uciOrder: string[] = [];
  for (let i = 0; i < path.length; i++) {
    const n = path[i];
    uciOrder.push(n.uci);
    if (n.turn === 'w') {
      parts.push(`${n.moveNumber}. ${n.san}`);
    } else if (i === 0) {
      parts.push(`${n.moveNumber}... ${n.san}`);
    } else {
      parts.push(n.san);
    }
  }
  return {
    moveOrderText: parts.join(' '),
    uciOrder,
  };
}
