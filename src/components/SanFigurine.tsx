import type { ReactNode } from 'react';
import { formatNag } from '../lib/chessUtils';

type PieceKey = 'K' | 'Q' | 'R' | 'B' | 'N';

const SPANISH_TO_PIECE: Record<string, PieceKey> = {
  T: 'R',
  D: 'Q',
  A: 'B',
  C: 'N',
};

const PIECE_SVGS: Record<PieceKey, ReactNode> = {
  K: (
    <path
      fill="currentColor"
      d="M11 2h2v2.5h2v2h-2v2.1c2.7-.2 4.8 1.5 4.8 4.1 0 1.8-.9 3.4-2.3 4.3l.6 2H7.9l.6-2c-1.4-.9-2.3-2.5-2.3-4.3 0-2.6 2.1-4.3 4.8-4.1V6.5H9v-2h2V2zm-3 18h8v2H8v-2z"
    />
  ),
  Q: (
    <path
      fill="currentColor"
      d="M4.2 8.2a1.7 1.7 0 1 1 2.5 1.5l2 3.3L11.2 7a1.7 1.7 0 1 1 1.6 0l2.5 6 2-3.3a1.7 1.7 0 1 1 1.8-1.4l-1.9 9.2H6.8L4.9 9.6a1.7 1.7 0 0 1-.7-1.4zM6.5 19h11v2h-11v-2z"
    />
  ),
  R: (
    <path
      fill="currentColor"
      d="M6 3h2.5v2.5h2.2V3h2.6v2.5h2.2V3H18v4.8l-2 1.8v6.2l1.8 2.2H6.2L8 15.8V9.6L6 7.8V3zm0 16h12v2H6v-2z"
    />
  ),
  B: (
    <path
      fill="currentColor"
      d="M12 2.2a1.8 1.8 0 0 1 .9 3.4c2.3 1.4 3.9 3.8 3.9 6.6 0 1.9-.7 3.5-1.9 4.7H9.1c-1.2-1.2-1.9-2.8-1.9-4.7 0-2.8 1.6-5.2 3.9-6.6a1.8 1.8 0 0 1 .9-3.4zm1.1 8.3h-2.2v1.8H9.2v2h1.7v1.7h2.2v-1.7h1.7v-2h-1.7v-1.8zM7 18.8h10v2.2H7v-2.2z"
    />
  ),
  N: (
    <path
      fill="currentColor"
      d="M8.2 4.2l3.1 1.1c2.9 1.1 5.7 3.7 5.7 7.8 0 1.8-.5 3.3-1.2 4.5H7.2l.4-2.1c.2-1.2 1.2-2.2 2.3-2.9l.8-.5-2-.2-1.9 1.3-1.5-1.9 2.3-3.1-.4-2.3 1-1.7zm3.4 4.1a.9.9 0 1 0 0 1.8.9.9 0 0 0 0-1.8zM6 19h12v2H6v-2z"
    />
  ),
};

function PieceFigurine({ piece }: { piece: PieceKey }) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className="inline-block h-[1.02em] w-[1.02em] shrink-0 align-[-0.14em]"
    >
      {PIECE_SVGS[piece]}
    </svg>
  );
}

/**
 * Renders SAN with crisp aligned chess piece figurines for leading piece letters
 * and pawn promotions (e.g. Nd5 -> ♘d5, e8=Q -> e8=♕), keeping castling and pawn moves clean.
 */
export function SanFigurine({ san }: { san: string }) {
  const trimmed = san.trim();
  if (!trimmed) return null;

  // Castling stays verbatim
  if (/^O-O(-O)?[+#]?$/i.test(trimmed)) {
    return <span>{trimmed}</span>;
  }

  let leadingPiece: PieceKey | null = null;
  let rest = trimmed;

  const first = trimmed[0];
  if (first === 'K' || first === 'Q' || first === 'R' || first === 'B' || first === 'N') {
    leadingPiece = first;
    rest = trimmed.slice(1);
  } else if (SPANISH_TO_PIECE[first]) {
    leadingPiece = SPANISH_TO_PIECE[first];
    rest = trimmed.slice(1);
  }

  // Handle promotion piece (e.g., e8=Q or exd8=N+)
  const promoMatch = rest.match(/^(.*?=)([QRBNTDAC])([+#]?)$/);
  if (promoMatch) {
    const [, beforeEq, promoChar, suffix] = promoMatch;
    const promoPiece: PieceKey =
      promoChar === 'Q' || promoChar === 'R' || promoChar === 'B' || promoChar === 'N'
        ? promoChar
        : SPANISH_TO_PIECE[promoChar] ?? 'Q';
    return (
      <span className="inline-flex items-baseline">
        {leadingPiece && (
          <span className="mr-[1px] inline-flex self-center opacity-95">
            <PieceFigurine piece={leadingPiece} />
          </span>
        )}
        <span>{beforeEq}</span>
        <span className="inline-flex self-center opacity-95">
          <PieceFigurine piece={promoPiece} />
        </span>
        {suffix && <span>{suffix}</span>}
      </span>
    );
  }

  return (
    <span className="inline-flex items-baseline">
      {leadingPiece && (
        <span className="mr-[1px] inline-flex self-center opacity-95">
          <PieceFigurine piece={leadingPiece} />
        </span>
      )}
      <span>{rest}</span>
    </span>
  );
}

export function getNagColorClass(nag: string): string {
  const sym = formatNag(nag);
  if (sym === '!' || sym === '!!') return 'text-[#6BD098]';
  if (sym === '!?') return 'text-[#7DA2D6]';
  if (sym === '?!') return 'text-[#E2A863]';
  if (sym === '?' || sym === '??') return 'text-[#E07E72]';
  if (sym === '+=' || sym === '=+' || sym === '±' || sym === '∓' || sym === '+-' || sym === '-+' || sym === 'N') {
    return 'text-[#C9A462]';
  }
  return 'text-[#9BA3B4]';
}

/**
 * Extracts a genuine PGN [%eval ...] score if present in a move's comments.
 * Returns null when no evaluation tag exists (never fabricates engine evals).
 */
export function extractEvalTag(comments: string[]): string | null {
  for (const c of comments) {
    const m = c.match(/\[%eval\s+([+-]?\d+(?:\.\d+)?|#[+-]?\d+)\]/i);
    if (!m) continue;
    const raw = m[1];
    if (raw.startsWith('#')) return raw;
    const num = Number.parseFloat(raw);
    if (!Number.isFinite(num)) continue;
    if (Math.abs(num) < 0.05) return '0.0';
    return `${num > 0 ? '+' : ''}${num.toFixed(1)}`;
  }
  return null;
}
