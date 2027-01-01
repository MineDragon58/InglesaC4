import { Chess } from 'chess.js';
import type {
  ContinuationGroup,
  MyGameColor,
  MyGameMove,
  MyGameRecord,
  PositionEntry,
  PositionRecord,
} from '../types/database';
import type { DatabaseIndex } from './databaseIndex';
import { queryPosition } from './databaseIndex';
import {
  createSimpleId,
  getMoveNumberAndTurn,
  normalizeFen,
  STANDARD_STARTING_FEN,
} from './chessUtils';

export interface ParsedUserGamesResult {
  games: MyGameRecord[];
  errors: string[];
}

export interface RepertoireDeviation {
  plyIndex: number;
  moveNumber: number;
  turn: 'w' | 'b';
  playedSan: string;
  playedUci: string;
  playedFrom: string;
  playedTo: string;
  fenBefore: string;
  recommended: ContinuationGroup[];
}

export interface RepertoireComparisonResult {
  /** -2 if even starting FEN is not in repertoire; -1 if start FEN matches but move 1 leaves book; otherwise 0-based last in-book ply */
  lastMatchedPly: number;
  /** True if every played move stayed inside the repertoire */
  allInBook: boolean;
  /** Exact ply indices belonging to the continuous opening match from the start */
  inBookPlySet: Set<number>;
  /** All ply indices anywhere in the game whose position exists in the repertoire (for info) */
  anyMatchPlySet: Set<number>;
  /** Matched PositionRecord for each ply in anyMatchPlySet */
  matchedRecordByPly: Map<number, PositionRecord>;
  /** Best PositionEntry to jump straight into Estudio for each ply in anyMatchPlySet */
  matchedEntryByPly: Map<number, PositionEntry>;
  /** First ply index after leaving book where the game re-enters the repertoire by transposition */
  firstReentryPly: number | null;
  /** Highest ply index anywhere in the game matching the repertoire (-1 if none) */
  lastAnyMatchPly: number;
  /** Best entry at lastAnyMatchPly (includes post-deviation transpositions) */
  lastAnyMatchEntry: PositionEntry | null;
  /** Unique comments at lastAnyMatchPly */
  lastAnyMatchComments: Array<{ sourceLabel: string; chapterLabel: string; pageLabel: string; text: string }>;
  /** Last matched PositionRecord (for chapter/page/comments) */
  lastMatchedRecord: PositionRecord | null;
  /** Best entry to jump straight into Estudio */
  lastMatchedEntry: PositionEntry | null;
  /** Unique human-readable chapter/source comments at the last matched position */
  lastMatchedComments: Array<{ sourceLabel: string; chapterLabel: string; pageLabel: string; text: string }>;
  /** First move leaving the repertoire (null if allInBook or empty game or start FEN not in book) */
  firstDeviation: RepertoireDeviation | null;
}

const HEADER_REGEX = /^\s*\[\s*([A-Za-z0-9_]+)\s+"((?:\\.|[^"\\])*)"\s*\]\s*$/;

function stripCommentsAndVariations(movetext: string): string {
  let out = '';
  let i = 0;
  let inBrace = false;
  let parenDepth = 0;

  while (i < movetext.length) {
    const ch = movetext[i];

    if (inBrace) {
      if (ch === '}') {
        inBrace = false;
        out += ' ';
      }
      i++;
      continue;
    }

    if (ch === ';') {
      const nl = movetext.indexOf('\n', i);
      if (nl === -1) break;
      i = nl + 1;
      out += '\n';
      continue;
    }

    if (ch === '{') {
      inBrace = true;
      out += ' ';
      i++;
      continue;
    }

    if (ch === '(') {
      parenDepth++;
      out += ' ';
      i++;
      continue;
    }

    if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
      out += ' ';
      i++;
      continue;
    }

    if (parenDepth === 0) {
      out += ch;
    }
    i++;
  }

  return out;
}

function splitRawGames(rawText: string): string[] {
  const cleaned = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!cleaned) return [];

  const lines = cleaned.split('\n');
  const games: string[] = [];
  let current: string[] = [];
  let seenMovesInCurrent = false;

  for (const line of lines) {
    const trimmed = line.trim();
    const isHeader = HEADER_REGEX.test(trimmed);

    if (isHeader) {
      if (seenMovesInCurrent && current.some((l) => l.trim().length > 0)) {
        games.push(current.join('\n').trim());
        current = [];
        seenMovesInCurrent = false;
      }
      current.push(line);
      continue;
    }

    if (trimmed.length > 0) {
      seenMovesInCurrent = true;
    }
    current.push(line);
  }

  if (current.some((l) => l.trim().length > 0)) {
    games.push(current.join('\n').trim());
  }

  return games;
}

function inferUserColor(
  white: string,
  black: string,
  username?: string
): MyGameColor | null {
  const target = (username ?? '').trim().toLowerCase();
  if (!target) return null;
  const w = white.trim().toLowerCase();
  const b = black.trim().toLowerCase();
  if (w === target) return 'w';
  if (b === target) return 'b';
  if (w.includes(target) && !b.includes(target)) return 'w';
  if (b.includes(target) && !w.includes(target)) return 'b';
  return null;
}

function parseSingleGameBlock(
  block: string,
  gameIdx: number,
  username?: string
): { game: MyGameRecord } | { error: string } {
  const lines = block.split('\n');
  const headers: Record<string, string> = {};
  const bodyLines: string[] = [];
  let inBody = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inBody && HEADER_REGEX.test(trimmed)) {
      const m = trimmed.match(HEADER_REGEX);
      if (m) {
        headers[m[1]] = m[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      }
      continue;
    }
    if (!inBody && trimmed === '') {
      continue;
    }
    inBody = true;
    bodyLines.push(line);
  }

  const rawFen = headers.FEN?.trim();
  const startingFen = rawFen || STANDARD_STARTING_FEN;
  let chess: Chess;
  try {
    chess = new Chess(startingFen);
  } catch {
    return { error: `Partida ${gameIdx + 1}: el FEN inicial "${rawFen}" no es válido.` };
  }

  const bodyText = stripCommentsAndVariations(bodyLines.join('\n'));
  const rawTokens = bodyText.split(/\s+/).filter(Boolean);

  const moves: MyGameMove[] = [];
  let detectedResult: string | null = null;

  for (const rawTok of rawTokens) {
    if (rawTok === '1-0' || rawTok === '0-1' || rawTok === '1/2-1/2' || rawTok === '*') {
      detectedResult = rawTok;
      break;
    }
    // Skip move numbers, NAGs, stray dots
    if (/^\d+\.+$/.test(rawTok) || /^\$\d+$/.test(rawTok) || rawTok === '...') {
      continue;
    }
    // Handle move numbers glued to SAN like "1.c4" or "12...Nf6"
    const stripped = rawTok.replace(/^\d+\.+/, '').replace(/[!?]+$/, '').trim();
    if (!stripped) continue;

    try {
      const moved = chess.move(stripped);
      if (!moved) {
        return {
          error: `Partida ${gameIdx + 1}: jugada no válida "${rawTok}".`,
        };
      }
      const { moveNumber, turn } = getMoveNumberAndTurn(moved.before);
      moves.push({
        plyIndex: moves.length,
        moveNumber,
        turn,
        san: moved.san,
        uci: `${moved.from}${moved.to}${moved.promotion ?? ''}`,
        from: moved.from,
        to: moved.to,
        promotion: moved.promotion,
        fenBefore: moved.before,
        fenAfter: moved.after,
      });
    } catch {
      // Stop gracefully only if token looks like non-move footer; otherwise report error
      if (/^[a-zA-Z0-9=+#-]+$/.test(stripped)) {
        return {
          error: `Partida ${gameIdx + 1}: no se pudo interpretar la jugada "${rawTok}".`,
        };
      }
    }
  }

  if (moves.length === 0) {
    return {
      error: `Partida ${gameIdx + 1}: no contiene jugadas válidas.`,
    };
  }

  const white = headers.White?.trim() || 'Blancas';
  const black = headers.Black?.trim() || 'Negras';
  const event = headers.Event?.trim() || 'Partida importada';
  const site = headers.Site?.trim() || undefined;
  const date = headers.Date?.trim() || '';
  const result = headers.Result?.trim() || detectedResult || '*';
  const eco = headers.ECO?.trim() || undefined;
  const opening = headers.Opening?.trim() || undefined;

  return {
    game: {
      id: createSimpleId('mygame'),
      event,
      site,
      date,
      white,
      black,
      result,
      eco,
      opening,
      startingFen: normalizeFen(startingFen) === normalizeFen(STANDARD_STARTING_FEN)
        ? STANDARD_STARTING_FEN
        : startingFen,
      userColor: inferUserColor(white, black, username),
      pgn: block.trim(),
      moves,
      importedAt: new Date().toISOString(),
    },
  };
}

/**
 * Parses one or more standard PGN games pasted as text or uploaded from a .pgn file
 * (Lichess, Chess.com, etc.). Does not touch the book PGN parser.
 */
export function parseUserGamesPgn(rawText: string, username?: string): ParsedUserGamesResult {
  const blocks = splitRawGames(rawText);
  if (blocks.length === 0) {
    return { games: [], errors: ['No se encontraron partidas PGN en el texto proporcionado.'] };
  }

  const games: MyGameRecord[] = [];
  const errors: string[] = [];

  blocks.forEach((block, idx) => {
    const parsed = parseSingleGameBlock(block, idx, username);
    if ('game' in parsed) {
      games.push(parsed.game);
    } else {
      errors.push(parsed.error);
    }
  });

  return { games, errors };
}

function collectCommentsFromRecord(
  record: PositionRecord
): Array<{ sourceLabel: string; chapterLabel: string; pageLabel: string; text: string }> {
  const out: Array<{ sourceLabel: string; chapterLabel: string; pageLabel: string; text: string }> = [];
  const seen = new Set<string>();

  for (const entry of record.arrivingEntries) {
    for (const comment of entry.comments) {
      const text = comment.trim();
      if (!text) continue;
      const key = `${entry.line.id}::${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        sourceLabel: entry.source.shortLabel || entry.source.title,
        chapterLabel: entry.effectiveChapter || entry.line.title,
        pageLabel: entry.effectivePage || '',
        text,
      });
    }
  }

  return out;
}

function pickPreferredEntry(record: PositionRecord): PositionEntry | null {
  return (
    record.arrivingEntries.find((e) => e.node !== null && e.comments.length > 0) ??
    record.arrivingEntries.find((e) => e.node !== null) ??
    record.arrivingEntries[0] ??
    null
  );
}

/**
 * Compares a user game against the loaded repertoire DatabaseIndex using
 * normalized 4-field FEN matching so transpositions are detected automatically.
 */
export function compareGameWithRepertoire(
  game: MyGameRecord,
  index: DatabaseIndex
): RepertoireComparisonResult {
  const inBookPlySet = new Set<number>();
  const anyMatchPlySet = new Set<number>();
  const matchedRecordByPly = new Map<number, PositionRecord>();
  const matchedEntryByPly = new Map<number, PositionEntry>();

  const startRec = queryPosition(index, game.startingFen);
  if (!startRec.isDocumented) {
    return {
      lastMatchedPly: -2,
      allInBook: false,
      inBookPlySet,
      anyMatchPlySet,
      matchedRecordByPly,
      matchedEntryByPly,
      firstReentryPly: null,
      lastAnyMatchPly: -1,
      lastAnyMatchEntry: null,
      lastAnyMatchComments: [],
      lastMatchedRecord: null,
      lastMatchedEntry: null,
      lastMatchedComments: [],
      firstDeviation: null,
    };
  }

  let lastMatchedPly = -1;
  let lastMatchedRecord: PositionRecord = startRec;
  let firstReentryPly: number | null = null;
  let lastAnyMatchPly = -1;
  let lastAnyMatchRecord: PositionRecord | null = null;
  let firstDeviation: RepertoireDeviation | null = null;
  let stillInOpeningPrefix = true;

  for (let i = 0; i < game.moves.length; i++) {
    const move = game.moves[i];
    const afterRec = queryPosition(index, move.fenAfter);

    if (afterRec.isDocumented) {
      anyMatchPlySet.add(i);
      matchedRecordByPly.set(i, afterRec);
      const entry = pickPreferredEntry(afterRec);
      if (entry) {
        matchedEntryByPly.set(i, entry);
      }
      lastAnyMatchPly = i;
      lastAnyMatchRecord = afterRec;

      if (stillInOpeningPrefix) {
        inBookPlySet.add(i);
        lastMatchedPly = i;
        lastMatchedRecord = afterRec;
      } else if (firstReentryPly === null) {
        firstReentryPly = i;
      }
    } else if (stillInOpeningPrefix) {
      stillInOpeningPrefix = false;
      const beforeRec = queryPosition(index, move.fenBefore);
      firstDeviation = {
        plyIndex: i,
        moveNumber: move.moveNumber,
        turn: move.turn,
        playedSan: move.san,
        playedUci: move.uci,
        playedFrom: move.from,
        playedTo: move.to,
        fenBefore: move.fenBefore,
        recommended: beforeRec.continuations,
      };
    }
  }

  const allInBook = firstDeviation === null;
  const preferredEntry = pickPreferredEntry(lastMatchedRecord);
  const lastAnyMatchEntry =
    lastAnyMatchPly >= 0
      ? matchedEntryByPly.get(lastAnyMatchPly) ?? null
      : null;

  return {
    lastMatchedPly,
    allInBook,
    inBookPlySet,
    anyMatchPlySet,
    matchedRecordByPly,
    matchedEntryByPly,
    firstReentryPly,
    lastAnyMatchPly,
    lastAnyMatchEntry,
    lastAnyMatchComments: lastAnyMatchRecord
      ? collectCommentsFromRecord(lastAnyMatchRecord)
      : [],
    lastMatchedRecord,
    lastMatchedEntry: preferredEntry,
    lastMatchedComments: collectCommentsFromRecord(lastMatchedRecord),
    firstDeviation,
  };
}
