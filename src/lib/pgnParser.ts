import { Chess } from 'chess.js';
import type {
  ImportedLine,
  IntegrityReport,
  LineStats,
  ParseWarning,
  PgnParseResult,
  Provenance,
  VariationNode,
} from '../types/database';
import {
  STANDARD_STARTING_FEN,
  createSimpleId,
  extractSanAndSuffixNags,
  formatNag,
  getMoveNumberAndTurn,
  normalizeFen,
} from './chessUtils';
import { normalizePgnOcrDraft, type PgnNormalizeChange } from './pgnSanitizer';

export interface PgnSanitizationRemoval {
  lineNumber: number;
  text: string;
  reason:
    | 'markdown_fence'
    | 'chatter_prefix'
    | 'pre_header_intro'
    | 'trailing_after_result'
    | 'dropped_header_after_result';
}

export interface PgnParseResultWithAudit extends PgnParseResult {
  originalPgn: string;
  normalizationChanges: PgnNormalizeChange[];
  sanitizationRemovedLines: PgnSanitizationRemoval[];
}

type TokenType =
  | 'COMMENT'
  | 'OPEN_PAREN'
  | 'CLOSE_PAREN'
  | 'NAG'
  | 'MOVE_NUM'
  | 'RESULT'
  | 'SYMBOL';

interface PgnToken {
  type: TokenType;
  value: string;
}

export interface PgnImportOptions {
  sourceId: string;
  defaultChapter?: string;
  defaultPage?: string;
  defaultSection?: string;
}

const RESULT_TOKENS = new Set(['1-0', '0-1', '1/2-1/2', '*']);

/**
 * Common standalone symbolic annotations encountered in ChessBase / book PGNs,
 * mapped losslessly to their standard Numeric Annotation Glyph (NAG).
 */
const STANDALONE_GLYPH_TO_NAG: Record<string, string> = {
  '!': '$1',
  '?': '$2',
  '!!': '$3',
  '??': '$4',
  '!?': '$5',
  '?!': '$6',
  '□': '$7',
  '=': '$10',
  '∞': '$13',
  '+=': '$14',
  '=+' : '$15',
  '±': '$16',
  '∓': '$17',
  '+-': '$18',
  '-+': '$19',
  'N': '$146',
  '→': '$36',
  '↑': '$40',
  '⇄': '$44',
  '∆': '$140',
  '⌓': '$142',
};

/**
 * Splits a multi-game PGN text into raw game blocks while keeping header tags,
 * block comments `{...}`, line comments `;...`, `%` directives, and nested RAV
 * variations intact. Strips any leading UTF-8 BOM.
 */
const HEADER_LINE_REGEX = /^\[\s*[A-Za-z0-9_]+\s+"(?:\\.|[^"\\])*"\s*\]\s*$/;
const EVENT_HEADER_START_REGEX = /^\[\s*Event\s+"/i;
const CHATTER_PREFIX_REGEX =
  /^(?:here(?:'s| is)|sure[,!:]?|sorry[,!:]?|wait\b[,!.:]?|note:|actually[,!:]?|correction:|oops[,!:]?|i(?:'ve| have| made| noticed)|let me|my bad|apologies[,!:]?|my apologies|of course[,!:]?|okay[,!:]?|ok[,!:]?|alright[,!:]?|got it[,!:]?|thanks[,!:]?|thank you|please note|important:|warning:|reminder:|aqu[íi] tienes|nota:|correcci[óo]n:|perd[óo]n[,!:]?|espera\b[,!.:]?|observaci[óo]n:|listo[,!:]?|disculpa[,!:]?|he corregido|lo siento[,!:]?|ups[,!:]?)/i;

const PGN_CONTINUATION_REGEX =
  /^(?:\{|;|\(|\)|\.\.\.|\d+\.+(?:\s|$|[A-Za-z♔♕♖♗♘♚♛♜♝♞O0]))/;

function updateParserScanState(
  line: string,
  state: { inBraceComment: boolean; parenDepth: number }
): void {
  if (!state.inBraceComment && line.startsWith('%')) return;
  for (let c = 0; c < line.length; c++) {
    const ch = line[c];
    if (state.inBraceComment) {
      if (ch === '}') state.inBraceComment = false;
      continue;
    }
    if (ch === ';') break;
    if (ch === '{') {
      state.inBraceComment = true;
    } else if (ch === '(') {
      state.parenDepth++;
    } else if (ch === ')') {
      if (state.parenDepth > 0) state.parenDepth--;
    }
  }
}

/**
 * Checks whether a trimmed line outside an open multiline brace comment consists
 * exclusively of PGN comment(s) (`{...}`, `;...`, or `%...`) with no movetext.
 */
function isPureCommentLine(trimmed: string): boolean {
  if (!trimmed) return false;
  if (trimmed.startsWith(';') || trimmed.startsWith('%')) return true;
  if (!trimmed.startsWith('{')) return false;
  let i = 0;
  let inBrace = false;
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (inBrace) {
      if (ch === '}') inBrace = false;
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '{') {
      inBrace = true;
      i++;
      continue;
    }
    if (ch === ';') {
      return true;
    }
    return false;
  }
  return true;
}

/**
 * Finds the first closing game result token (`*`, `1-0`, `0-1`, `1/2-1/2`)
 * outside `{...}`, `;` comments, and `(...)` RAV variations on a single line.
 */
function findResultTokenOutsideComments(
  line: string,
  initialParenDepth = 0
): { endIndex: number; remainder: string } | null {
  let inBrace = false;
  let parenDepth = initialParenDepth;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inBrace) {
      if (ch === '}') inBrace = false;
      continue;
    }
    if (ch === ';') break;
    if (ch === '{') {
      inBrace = true;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
      continue;
    }
    if (parenDepth > 0) continue;
    const prevOk = i === 0 || /\s/.test(line[i - 1]);
    if (!prevOk) continue;
    const m = line.slice(i).match(/^(?:1\/2-1\/2|1-0|0-1|\*)(?=\s|$)/);
    if (m) {
      const endIndex = i + m[0].length;
      return { endIndex, remainder: line.slice(endIndex).trim() };
    }
  }
  return null;
}

/**
 * Removes markdown fences and stray AI chatter/self-corrections strictly outside
 * `{...}` comments and `(...)` variations, while recording every removed fragment
 * in `removedLines` and preserving valid PGN continuations after result tokens.
 */
function sanitizeRawPgnTextWithAudit(raw: string): {
  cleaned: string;
  removedLines: PgnSanitizationRemoval[];
} {
  const normalized = raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

  const rawLines = normalized.split('\n');
  const hasAnyHeader = rawLines.some((l) => HEADER_LINE_REGEX.test(l.trim()));

  const queue: Array<{ text: string; lineNumber: number }> = rawLines.map((text, idx) => ({
    text,
    lineNumber: idx + 1,
  }));
  const cleaned: string[] = [];
  const removedLines: PgnSanitizationRemoval[] = [];
  const scanState = { inBraceComment: false, parenDepth: 0 };
  let seenHeader = false;
  let awaitingNextHeaderAfterResult = false;
  let sawCommentSinceResultHeader = false;

  const recordRemoval = (
    lineNumber: number,
    text: string,
    reason: PgnSanitizationRemoval['reason']
  ) => {
    if (removedLines.length < 200) {
      removedLines.push({ lineNumber, text, reason });
    }
  };

  while (queue.length > 0) {
    const entry = queue.shift()!;
    const line = entry.text;
    const trimmed = line.trim();

    if (scanState.inBraceComment) {
      cleaned.push(line);
      updateParserScanState(line, scanState);
      continue;
    }

    // Always strip markdown code fence lines outside comments and RAV variations
    if (trimmed.includes('```') && scanState.parenDepth === 0) {
      recordRemoval(entry.lineNumber, line, 'markdown_fence');
      continue;
    }

    // Preserve blank lines safely
    if (!trimmed) {
      cleaned.push(line);
      continue;
    }

    // If a conversational leak immediately precedes an inline [Event "..."], keep the header
    const inlineEventIdx = trimmed.search(/\[\s*Event\s+"/i);
    if (inlineEventIdx > 0 && CHATTER_PREFIX_REGEX.test(trimmed)) {
      recordRemoval(entry.lineNumber, trimmed.slice(0, inlineEventIdx).trim(), 'chatter_prefix');
      queue.unshift({ text: trimmed.slice(inlineEventIdx), lineNumber: entry.lineNumber });
      continue;
    }

    const isHeader = scanState.parenDepth === 0 && HEADER_LINE_REGEX.test(trimmed);
    const isCommentStart =
      trimmed.startsWith('{') || trimmed.startsWith(';') || trimmed.startsWith('%');

    if (isHeader) {
      if (
        EVENT_HEADER_START_REGEX.test(trimmed) ||
        !awaitingNextHeaderAfterResult ||
        sawCommentSinceResultHeader
      ) {
        seenHeader = true;
        awaitingNextHeaderAfterResult = false;
        sawCommentSinceResultHeader = false;
        cleaned.push(line);
      } else {
        recordRemoval(entry.lineNumber, line, 'dropped_header_after_result');
      }
      continue;
    }

    // Drop stray non-header, non-comment lines before the first header in headered PGNs
    if (hasAnyHeader && !seenHeader && !isCommentStart) {
      recordRemoval(entry.lineNumber, line, 'pre_header_intro');
      continue;
    }

    // After a result token, preserve valid PGN continuations (comments, RAVs, numbered moves)
    // and only drop stray conversational chatter.
    if (awaitingNextHeaderAfterResult) {
      if (!CHATTER_PREFIX_REGEX.test(trimmed) && PGN_CONTINUATION_REGEX.test(trimmed)) {
        if (isCommentStart) sawCommentSinceResultHeader = true;
        awaitingNextHeaderAfterResult = false;
      } else {
        recordRemoval(entry.lineNumber, line, 'trailing_after_result');
        continue;
      }
    }

    // Drop conversational leaks outside braces and outside RAV variations
    if (!isCommentStart && scanState.parenDepth === 0 && CHATTER_PREFIX_REGEX.test(trimmed)) {
      recordRemoval(entry.lineNumber, line, 'chatter_prefix');
      continue;
    }

    // Cut trailing invalid chatter on the same line right after *, 1-0, 0-1, or 1/2-1/2
    // strictly outside {...} comments and (...) RAV variations
    const resultHit = findResultTokenOutsideComments(line, scanState.parenDepth);
    if (resultHit) {
      const beforeAndResult = line.slice(0, resultHit.endIndex).trimEnd();
      cleaned.push(beforeAndResult);
      updateParserScanState(beforeAndResult, scanState);
      awaitingNextHeaderAfterResult = true;
      sawCommentSinceResultHeader = false;
      if (resultHit.remainder) {
        if (
          !CHATTER_PREFIX_REGEX.test(resultHit.remainder) &&
          (EVENT_HEADER_START_REGEX.test(resultHit.remainder) ||
            PGN_CONTINUATION_REGEX.test(resultHit.remainder))
        ) {
          queue.unshift({ text: resultHit.remainder, lineNumber: entry.lineNumber });
        } else {
          recordRemoval(entry.lineNumber, resultHit.remainder, 'trailing_after_result');
        }
      }
      continue;
    }

    cleaned.push(line);
    updateParserScanState(line, scanState);
  }

  return { cleaned: cleaned.join('\n').trim(), removedLines };
}

/**
 * Strips spaces before move evaluation suffixes (!, ?, !?, ?!, !!, ??)
 * strictly outside `{...}`, `;...`, and `%...` comments.
 */
function normalizeSpacingOutsideComments(body: string): string {
  let out = '';
  let i = 0;
  const len = body.length;
  let inBrace = false;

  while (i < len) {
    const ch = body[i];
    if (inBrace) {
      out += ch;
      if (ch === '}') inBrace = false;
      i++;
      continue;
    }
    if (ch === '{') {
      inBrace = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === ';' || (ch === '%' && (i === 0 || body[i - 1] === '\n'))) {
      while (i < len && body[i] !== '\n') {
        out += body[i++];
      }
      continue;
    }
    out += ch;
    i++;
  }

  // Collapse whitespace before ! / ? / !? / ?! / !! / ?? only outside comment segments
  // Re-walk segments cleanly to guarantee zero mutation inside `{...}`
  let result = '';
  let idx = 0;
  inBrace = false;
  let chunkStart = 0;

  const flushPlain = (end: number) => {
    if (end <= chunkStart) return;
    const plain = out.slice(chunkStart, end);
    result += plain.replace(/[ \t]+([!?]{1,2})(?=[\s(){};]|$)/g, '$1');
  };

  while (idx < out.length) {
    const ch = out[idx];
    if (inBrace) {
      result += ch;
      if (ch === '}') {
        inBrace = false;
        chunkStart = idx + 1;
      }
      idx++;
    } else if (ch === '{') {
      flushPlain(idx);
      inBrace = true;
      result += ch;
      idx++;
    } else {
      idx++;
    }
  }
  if (!inBrace) {
    flushPlain(out.length);
  }
  return result;
}

/**
 * Extracts trailing Unicode/ASCII evaluation glyphs directly attached to a SAN move
 * (e.g. "Ne4±", "Ne4+=", "Be2=") without corrupting pawn promotions like "e8=Q".
 */
function splitAttachedEvalGlyphs(raw: string): { core: string; extraNags: string[] } {
  let core = raw;
  const extraNags: string[] = [];
  const attachedGlyphs = ['+=', '=+', '+-', '-+', '±', '∓', '∞', '□', '→', '↑', '⇄', '∆', '⌓', '='];

  let changed = true;
  while (changed && core.length > 1) {
    changed = false;
    for (const g of attachedGlyphs) {
      if (core.endsWith(g)) {
        // Never strip '=' if it is the entire token or preceded only by empty string
        const prefix = core.slice(0, -g.length);
        if (!prefix) continue;
        const nag = STANDALONE_GLYPH_TO_NAG[g];
        if (nag) {
          extraNags.unshift(nag);
          core = prefix;
          changed = true;
          break;
        }
      }
    }
  }

  return { core, extraNags };
}

function parseMoveNumToken(val: string): { moveNumber: number; isBlack: boolean } | null {
  const m = val.match(/^(\d+)(\.+)$/);
  if (!m) return null;
  return {
    moveNumber: Number.parseInt(m[1], 10),
    isBlack: m[2].length >= 2,
  };
}

/**
 * Deduplicates consecutive redundant move numbers in a token stream:
 * - "12. 12. e3" -> "12. e3"
 * - "12. e3 12... Ne7" -> "12. e3 Ne7"
 */
function deduplicateMoveNumberTokens(tokens: PgnToken[]): PgnToken[] {
  const out: PgnToken[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type === 'MOVE_NUM') {
      const prev = out[out.length - 1];
      if (prev && prev.type === 'MOVE_NUM') {
        // Keep the latest move number token
        out[out.length - 1] = tok;
        continue;
      }

      const parsedCur = parseMoveNumToken(tok.value);
      if (parsedCur && parsedCur.isBlack) {
        // Look backwards past NAGs to see if we just had "<N>. <whiteMove>"
        let j = out.length - 1;
        while (j >= 0 && out[j].type === 'NAG') j--;
        const maybeWhiteMove = j >= 0 ? out[j] : null;
        const maybeWhiteNum = j >= 1 ? out[j - 1] : null;
        if (maybeWhiteMove?.type === 'SYMBOL' && maybeWhiteNum?.type === 'MOVE_NUM') {
          const parsedPrev = parseMoveNumToken(maybeWhiteNum.value);
          if (parsedPrev && !parsedPrev.isBlack && parsedPrev.moveNumber === parsedCur.moveNumber) {
            // Drop redundant "N..." immediately following "N. <whiteMove>"
            continue;
          }
        }
      }
    }
    out.push(tok);
  }
  return out;
}

function splitPgnGamesWithAudit(raw: string): {
  games: string[];
  removedLines: PgnSanitizationRemoval[];
} {
  const { cleaned: normalized, removedLines } = sanitizeRawPgnTextWithAudit(raw);
  if (!normalized) return { games: [], removedLines };

  const lines = normalized.split('\n');
  const games: string[] = [];
  let current: string[] = [];
  let inHeaders = false;
  let seenMoves = false;
  let seenCommentOnly = false;
  let inBraceComment = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    const isHeaderLine =
      !inBraceComment &&
      /^\[\s*[A-Za-z0-9_]+\s+"(?:\\.|[^"\\])*"\s*\]\s*$/.test(trimmed);
    const isEventHeader = isHeaderLine && EVENT_HEADER_START_REGEX.test(trimmed);

    // Preserve split headers across page breaks: a standalone comment like `{[%page PDF p. 2]}`
    // between `[Event "..."]` and `[White "..."]` must NOT split the header block into two games.
    // A new `[Event "..."]` after moves or after a comment-only block starts a new game.
    if (
      isHeaderLine &&
      (seenMoves || (isEventHeader && seenCommentOnly)) &&
      current.some((l) => l.trim().length > 0)
    ) {
      games.push(current.join('\n').trim());
      current = [];
      seenMoves = false;
      seenCommentOnly = false;
      inHeaders = true;
    } else if (isHeaderLine) {
      inHeaders = true;
    } else if (trimmed.length > 0 && !isHeaderLine) {
      if (!inBraceComment && isPureCommentLine(trimmed)) {
        seenCommentOnly = true;
      } else {
        inHeaders = false;
        seenMoves = true;
      }
    } else if (trimmed.length === 0 && !inHeaders && !seenMoves && !seenCommentOnly) {
      continue;
    }

    // Track `{...}` block comments while ignoring `;` rest-of-line comments
    // and `%` escaped lines so stray braces inside line comments cannot corrupt splitting.
    if (!inBraceComment && line.startsWith('%')) {
      current.push(line);
      continue;
    }
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (inBraceComment) {
        if (ch === '}') inBraceComment = false;
      } else {
        if (ch === ';') break;
        if (ch === '{') inBraceComment = true;
      }
    }

    current.push(line);
  }

  if (current.some((l) => l.trim().length > 0)) {
    games.push(current.join('\n').trim());
  }

  return { games, removedLines };
}

function parseHeadersAndBody(gameText: string): {
  headers: Record<string, string>;
  body: string;
} {
  const headers: Record<string, string> = {};
  const lines = gameText.split('\n');
  const interleavedComments: string[] = [];
  let bodyStart = 0;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      bodyStart = i + 1;
      continue;
    }
    const match = trimmed.match(/^\[\s*([A-Za-z0-9_]+)\s+"((?:\\.|[^"\\])*)"\s*\]\s*$/);
    if (match) {
      headers[match[1]] = match[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      bodyStart = i + 1;
    } else if (isPureCommentLine(trimmed)) {
      // Keep page-marker or note comments interleaved inside split headers without
      // prematurely ending header parsing; prepend them back to the game body verbatim.
      interleavedComments.push(lines[i]);
      bodyStart = i + 1;
    } else {
      bodyStart = i;
      break;
    }
  }

  const mainBody = lines.slice(bodyStart).join('\n');
  const body =
    interleavedComments.length > 0
      ? `${interleavedComments.join('\n')}${mainBody ? `\n${mainBody}` : ''}`
      : mainBody;

  return { headers, body };
}

function tokenizeMovetext(
  rawBody: string,
  gameIndex: number,
  warnings: ParseWarning[]
): PgnToken[] {
  const body = normalizeSpacingOutsideComments(rawBody);
  const tokens: PgnToken[] = [];
  let i = 0;
  const len = body.length;

  while (i < len) {
    const ch = body[i];

    // Whitespace
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Block comment { ... }
    if (ch === '{') {
      i++;
      let comment = '';
      let closed = false;
      while (i < len) {
        if (body[i] === '}') {
          closed = true;
          i++;
          break;
        }
        comment += body[i];
        i++;
      }
      if (!closed) {
        warnings.push({
          gameIndex,
          severity: 'error',
          category: 'unclosed_comment',
          message: 'Comentario "{" sin cerrar antes del final de la partida.',
        });
      }
      const cleanComment = comment.replace(/\s+/g, ' ').trim();
      if (cleanComment.length > 0) {
        tokens.push({ type: 'COMMENT', value: cleanComment });
      }
      continue;
    }

    // Stray closing brace outside a comment
    if (ch === '}') {
      warnings.push({
        gameIndex,
        severity: 'warning',
        category: 'unclosed_comment',
        message: 'Se encontró una llave de cierre "}" inesperada fuera de un comentario.',
        token: '}',
      });
      i++;
      continue;
    }

    // Rest-of-line comment ; ...
    if (ch === ';') {
      i++;
      let comment = '';
      while (i < len && body[i] !== '\n') {
        comment += body[i];
        i++;
      }
      const cleanComment = comment.trim();
      if (cleanComment.length > 0) {
        tokens.push({ type: 'COMMENT', value: cleanComment });
      }
      continue;
    }

    // Escaped line comment % at start of line
    if (ch === '%' && (i === 0 || body[i - 1] === '\n')) {
      while (i < len && body[i] !== '\n') i++;
      continue;
    }

    // Variation delimiters
    if (ch === '(') {
      tokens.push({ type: 'OPEN_PAREN', value: '(' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'CLOSE_PAREN', value: ')' });
      i++;
      continue;
    }

    // NAG token ($1, $14, etc.)
    if (ch === '$') {
      let sym = '$';
      i++;
      while (i < len && !/[\s{}();]/.test(body[i])) {
        sym += body[i];
        i++;
      }
      if (/^\$\d+$/.test(sym)) {
        tokens.push({ type: 'NAG', value: sym });
      } else {
        warnings.push({
          gameIndex,
          severity: 'warning',
          category: 'invalid_nag',
          message: `Glifo NAG inválido ignorado: "${sym}".`,
          token: sym,
        });
      }
      continue;
    }

    // Symbol, move number, standalone glyph, or result
    let sym = '';
    while (i < len && !/[\s{}();]/.test(body[i])) {
      sym += body[i];
      i++;
    }

    if (!sym) continue;

    if (RESULT_TOKENS.has(sym)) {
      tokens.push({ type: 'RESULT', value: sym });
    } else if (/^\d+\.+$/.test(sym) || sym === '...') {
      tokens.push({ type: 'MOVE_NUM', value: sym });
    } else if (/^\d+\.+/.test(sym)) {
      // Handle compact form like "1.c4" or "2...Nf6"
      const m = sym.match(/^(\d+\.+)(.+)$/);
      if (m) {
        tokens.push({ type: 'MOVE_NUM', value: m[1] });
        if (RESULT_TOKENS.has(m[2])) {
          tokens.push({ type: 'RESULT', value: m[2] });
        } else {
          tokens.push({ type: 'SYMBOL', value: m[2] });
        }
      }
    } else {
      tokens.push({ type: 'SYMBOL', value: sym });
    }
  }

  return deduplicateMoveNumberTokens(tokens);
}

/**
 * Extracts optional inline provenance tags from a comment such as
 * `[%chapter Cap. 3]`, `[%page 45]`, `[%section Main Line]`, while leaving
 * the remaining prose verbatim.
 */
function extractInlineMeta(comment: string): {
  text: string;
  chapter?: string;
  page?: string;
  section?: string;
} {
  let chapter: string | undefined;
  let page: string | undefined;
  let section: string | undefined;

  const text = comment
    .replace(/\[%(chapter|cap|capitulo)\s+([^\]]+)\]/gi, (_, __, val: string) => {
      chapter = val.trim();
      return '';
    })
    .replace(/\[%(page|pag|pagina|p)\s+([^\]]+)\]/gi, (_, __, val: string) => {
      page = val.trim();
      return '';
    })
    .replace(/\[%(section|seccion|subchapter)\s+([^\]]+)\]/gi, (_, __, val: string) => {
      section = val.trim();
      return '';
    })
    .replace(/\s+/g, ' ')
    .trim();

  return { text, chapter, page, section };
}

function buildLineTitle(headers: Record<string, string>, fallbackIndex: number): string {
  if (headers.Chapter && headers.Variation) {
    return `${headers.Chapter} — ${headers.Variation}`;
  }
  if (headers.White && headers.Black && headers.White !== '?' && headers.Black !== '?') {
    const event = headers.Event && headers.Event !== '?' ? ` (${headers.Event})` : '';
    return `${headers.White} – ${headers.Black}${event}`;
  }
  if (headers.Event && headers.Event !== '?') {
    return headers.Event;
  }
  if (headers.Variation) {
    return headers.Variation;
  }
  return `Línea importada #${fallbackIndex + 1}`;
}

/**
 * Validates structural integrity of a parsed line tree:
 * - ensures every node ID appears exactly once (no duplicate nodes)
 * - ensures every parentId matches its actual parent node
 * - ensures child fenBefore matches parent fenAfter
 * - recalculates exact node, comment, NAG, variation, and depth counts
 */
export function validateLineTree(
  line: ImportedLine,
  gameIndex = 0
): {
  issues: ParseWarning[];
  duplicateNodes: number;
  brokenParents: number;
  fenMismatches: number;
  nodeCount: number;
  commentCount: number;
  nagCount: number;
  maxDepth: number;
} {
  const issues: ParseWarning[] = [];
  const seenIds = new Set<string>();
  let duplicateNodes = 0;
  let brokenParents = 0;
  let fenMismatches = 0;
  let nodeCount = 0;
  let commentCount = line.rootComments.length;
  let nagCount = 0;
  let maxDepth = 0;

  const expectedStartNorm = normalizeFen(line.startingFen);

  const walk = (
    nodes: VariationNode[],
    expectedParentId: string | null,
    expectedParentFen: string,
    depth: number
  ) => {
    if (nodes.length > 0 && depth > maxDepth) {
      maxDepth = depth;
    }

    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      nodeCount++;

      if (seenIds.has(node.id)) {
        duplicateNodes++;
        issues.push({
          gameIndex,
          severity: 'error',
          category: 'duplicate_node',
          message: `Nodo duplicado detectado en el árbol: "${node.san}" (${node.id}).`,
          token: node.san,
        });
      } else {
        seenIds.add(node.id);
      }

      if (node.parentId !== expectedParentId) {
        brokenParents++;
        issues.push({
          gameIndex,
          severity: 'error',
          category: 'broken_parent',
          message: `Referencia parentId inconsistente en "${node.san}" (${node.id}).`,
          token: node.san,
        });
      }

      if (node.fenBefore !== expectedParentFen) {
        fenMismatches++;
        issues.push({
          gameIndex,
          severity: 'error',
          category: 'fen_mismatch',
          message: `Inconsistencia de FEN previo en la jugada "${node.san}".`,
          token: node.san,
        });
      }

      commentCount += node.commentBefore.length + node.commentAfter.length;
      nagCount += node.nags.length;

      if (node.children.length > 0) {
        const [mainChild, ...altChildren] = node.children;
        walk([mainChild], node.id, node.fenAfter, depth);
        for (const alt of altChildren) {
          walk([alt], node.id, node.fenAfter, depth + 1);
        }
      }
    }
  };

  if (line.rootNodes.length > 0) {
    const [mainRoot, ...altRoots] = line.rootNodes;
    walk([mainRoot], null, expectedStartNorm, 0);
    for (const alt of altRoots) {
      walk([alt], null, expectedStartNorm, 1);
    }
  }

  return {
    issues,
    duplicateNodes,
    brokenParents,
    fenMismatches,
    nodeCount,
    commentCount,
    nagCount,
    maxDepth,
  };
}

/**
 * Computes a complete integrity report for a set of parsed lines and warnings.
 * Marks status as `pending_review` if ANY error, illegal move, duplicate node,
 * structural issue, or reading warning occurred.
 */
export function buildIntegrityReport(
  lines: ImportedLine[],
  warnings: ParseWarning[]
): IntegrityReport {
  let totalMoves = 0;
  let totalVariations = 0;
  let maxDepth = 0;
  let commentsPreserved = 0;
  let nagsPreserved = 0;
  let duplicateNodes = 0;
  let structuralIssues = 0;

  const allIssues: ParseWarning[] = [...warnings];

  lines.forEach((line, idx) => {
    totalMoves += line.stats.totalMoves;
    totalVariations += line.stats.totalVariations;
    if (line.stats.maxDepth > maxDepth) maxDepth = line.stats.maxDepth;
    commentsPreserved += line.stats.totalComments;
    nagsPreserved += line.stats.totalNags;

    const validation = validateLineTree(line, idx);
    duplicateNodes += validation.duplicateNodes;
    structuralIssues += validation.brokenParents + validation.fenMismatches;
    if (validation.issues.length > 0) {
      allIssues.push(...validation.issues);
    }
  });

  const illegalMoves = allIssues.filter((w) => w.category === 'illegal_move').length;
  const invalidFens = allIssues.filter((w) => w.category === 'invalid_fen').length;
  const errorsCount = allIssues.filter((w) => w.severity === 'error').length;
  const warningsCount = allIssues.filter((w) => w.severity === 'warning').length;
  const needsReview =
    errorsCount > 0 || warningsCount > 0 || duplicateNodes > 0 || structuralIssues > 0;

  return {
    status: needsReview ? 'pending_review' : 'verified',
    needsReview,
    totalGames: lines.length,
    totalMoves,
    totalVariations,
    maxDepth,
    illegalMoves,
    warningsCount,
    errorsCount,
    duplicateNodes,
    commentsPreserved,
    nagsPreserved,
    invalidFens,
    structuralIssues,
    issues: allIssues,
  };
}

/**
 * Lossless recursive-descent PGN parser. Preserves all RAV variations,
 * subvariations at arbitrary depth in exact original order, NAGs, comments
 * before/after moves, custom starting FENs, and all PGN headers.
 */
export function parsePgnText(rawPgn: string, options: PgnImportOptions): PgnParseResultWithAudit {
  const normalizeResult = normalizePgnOcrDraft(rawPgn);
  const { games, removedLines: sanitizationRemovedLines } = splitPgnGamesWithAudit(
    normalizeResult.pgn
  );
  const lines: ImportedLine[] = [];
  const warnings: ParseWarning[] = [];

  let aggMoves = 0;
  let aggVariations = 0;
  let aggMaxDepth = 0;
  let aggComments = 0;
  let aggNags = 0;

  games.forEach((gameText, gameIndex) => {
    const gameWarningsStart = warnings.length;
    const { headers, body } = parseHeadersAndBody(gameText);
    const tokens = tokenizeMovetext(body, gameIndex, warnings);

    const startingFen = headers.FEN?.trim() || STANDARD_STARTING_FEN;
    let initialChess: Chess;
    try {
      initialChess = new Chess(startingFen);
    } catch {
      warnings.push({
        gameIndex,
        severity: 'error',
        category: 'invalid_fen',
        message: `FEN inicial inválido ("${headers.FEN}"). Se usó la posición inicial estándar.`,
        token: headers.FEN,
      });
      initialChess = new Chess(STANDARD_STARTING_FEN);
    }

    const validStartingFen = initialChess.fen();
    const lineId = createSimpleId('line');
    const nowIso = new Date().toISOString();

    const chapter =
      headers.Chapter ||
      headers.Capitulo ||
      options.defaultChapter?.trim() ||
      'Sin capítulo asignado';
    const page =
      headers.Page ||
      headers.Pagina ||
      options.defaultPage?.trim() ||
      'Sin página';
    const section =
      headers.Section ||
      headers.Variation ||
      options.defaultSection?.trim() ||
      undefined;

    const provenance: Provenance = {
      sourceId: options.sourceId,
      chapter,
      page,
      section,
      gameTitle: buildLineTitle(headers, gameIndex),
      importedAt: nowIso,
      pgnHeaders: { ...headers },
    };

    const stats: LineStats = {
      totalMoves: 0,
      totalVariations: 0,
      maxDepth: 0,
      totalComments: 0,
      totalNags: 0,
    };

    let result = '*';
    const rootComments: string[] = [];
    let cursor = 0;
    let nodeSeq = 0;
    const parentMap = new Map<string, VariationNode>();

    /**
     * Parses a move sequence starting from `startFen`.
     * IMPORTANT invariant: NEVER mutates `initialParent.children` inside the
     * recursive call. Instead, returns `seqRoots` (all direct first moves —
     * main first move plus any nested sibling RAVs generated inside this
     * sequence) so the caller attaches them to the exact parent in exact
     * original PGN order with zero duplication.
     */
    const parseSequence = (
      startFen: string,
      initialParent: VariationNode | null,
      depth: number
    ): VariationNode[] => {
      const chess = new Chess(startFen);
      const seqRoots: VariationNode[] = [];
      let currentParent: VariationNode | null = initialParent;
      let lastNode: VariationNode | null = null;
      let pendingComments: string[] = [];
      let pendingMeta: { chapter?: string; page?: string; section?: string } = {};
      let sequenceHasMoves = false;

      if (depth > stats.maxDepth) {
        stats.maxDepth = depth;
      }

      while (cursor < tokens.length) {
        const token = tokens[cursor];

        if (token.type === 'CLOSE_PAREN') {
          cursor++;
          if (depth === 0) {
            // Never break out of depth 0 — preserve the rest of the game and warn!
            warnings.push({
              gameIndex,
              severity: 'error',
              category: 'unexpected_close_paren',
              message: 'Paréntesis de cierre ")" inesperado fuera de una variante.',
              token: ')',
            });
            continue;
          }
          if (pendingComments.length > 0) {
            if (lastNode) {
              lastNode.commentAfter.push(...pendingComments);
              stats.totalComments += pendingComments.length;
            } else {
              warnings.push({
                gameIndex,
                severity: 'warning',
                category: 'orphan_comment',
                message: `Comentario sin jugada asociada dentro de variante: "${pendingComments.join(' ')}".`,
              });
            }
            pendingComments = [];
          }
          return seqRoots;
        }

        if (token.type === 'RESULT') {
          if (depth === 0) {
            result = token.value;
          } else {
            warnings.push({
              gameIndex,
              severity: 'warning',
              category: 'unexpected_result',
              message: `Resultado "${token.value}" encontrado dentro de una variante.`,
              token: token.value,
            });
          }
          cursor++;
          continue;
        }

        if (token.type === 'MOVE_NUM') {
          cursor++;
          continue;
        }

        if (token.type === 'COMMENT') {
          cursor++;
          const meta = extractInlineMeta(token.value);
          if (meta.chapter) pendingMeta.chapter = meta.chapter;
          if (meta.page) pendingMeta.page = meta.page;
          if (meta.section) pendingMeta.section = meta.section;

          if (meta.text.length > 0) {
            if (!lastNode) {
              if (depth === 0) {
                rootComments.push(meta.text);
                stats.totalComments++;
              } else {
                pendingComments.push(meta.text);
              }
            } else {
              lastNode.commentAfter.push(meta.text);
              stats.totalComments++;
              if (meta.chapter) lastNode.chapterOverride = meta.chapter;
              if (meta.page) lastNode.pageOverride = meta.page;
              if (meta.section) lastNode.sectionOverride = meta.section;
            }
          } else if (lastNode) {
            if (meta.chapter) lastNode.chapterOverride = meta.chapter;
            if (meta.page) lastNode.pageOverride = meta.page;
            if (meta.section) lastNode.sectionOverride = meta.section;
          }
          continue;
        }

        if (token.type === 'NAG') {
          cursor++;
          if (lastNode) {
            lastNode.nags.push(token.value);
            stats.totalNags++;
          } else {
            warnings.push({
              gameIndex,
              severity: 'warning',
              category: 'invalid_nag',
              message: `Glifo NAG "${token.value}" sin jugada precedente.`,
              token: token.value,
            });
          }
          continue;
        }

        if (token.type === 'OPEN_PAREN') {
          cursor++;
          const prevDepth = stats.maxDepth;

          // Standard PGN RAV rule: a variation branches from the position BEFORE `lastNode`
          // and attaches as a sibling of `lastNode` in exact original order.
          let branchFen = startFen;
          let targetSiblings: VariationNode[] = seqRoots;
          let ravParent: VariationNode | null = initialParent;

          if (lastNode) {
            branchFen = getExactFenBefore(lastNode, startFen, parentMap);
            const isLastInSeqRoots = seqRoots.includes(lastNode);
            if (isLastInSeqRoots) {
              ravParent = initialParent;
              targetSiblings = seqRoots;
            } else {
              ravParent = lastNode.parentId
                ? (parentMap.get(lastNode.parentId) ?? null)
                : null;
              targetSiblings = ravParent ? ravParent.children : seqRoots;
            }
          }

          const ravRoots = parseSequence(branchFen, ravParent, depth + 1);
          if (ravRoots.length === 0) {
            stats.maxDepth = prevDepth;
            warnings.push({
              gameIndex,
              severity: 'warning',
              category: 'empty_variation',
              message: 'Variante vacía "()" encontrada y omitida.',
            });
          } else {
            stats.totalVariations++;
            for (const ravFirst of ravRoots) {
              ravFirst.isMainLineOfParent = false;
              targetSiblings.push(ravFirst);
            }
          }
          continue;
        }

        if (token.type === 'SYMBOL') {
          cursor++;

          // Handle standalone annotation glyph (e.g. "+=", "±", "∞", "N") after a move
          const standaloneNag = STANDALONE_GLYPH_TO_NAG[token.value];
          if (standaloneNag) {
            if (lastNode) {
              lastNode.nags.push(standaloneNag);
              stats.totalNags++;
            } else {
              warnings.push({
                gameIndex,
                severity: 'warning',
                category: 'invalid_nag',
                message: `Símbolo de anotación "${token.value}" sin jugada precedente.`,
                token: token.value,
              });
            }
            continue;
          }

          // Handle explicit illegible/missing-move placeholder "[?]" from Vision OCR
          if (/^\[\?+\][.,;:]?$/.test(token.value)) {
            const expected = getMoveNumberAndTurn(chess.fen());
            const lineLabel = buildLineTitle(headers, gameIndex);
            const expectedLabel = `${expected.moveNumber}${expected.turn === 'w' ? '.' : '...'} (${expected.turn === 'w' ? 'blancas' : 'negras'})`;
            warnings.push({
              gameIndex,
              severity: 'warning',
              category: 'unknown_token',
              message: `Jugada faltante en el PDF en "${lineLabel}" (${expectedLabel}): marcador "${token.value}" para revisión manual. Se conservaron ${stats.totalMoves} jugadas válidas previas.`,
              token: token.value,
            });

            if (depth === 0) {
              while (cursor < tokens.length) {
                const rem = tokens[cursor++];
                if (rem.type === 'RESULT') {
                  result = rem.value;
                }
              }
              return seqRoots;
            } else {
              let parenDepth = 1;
              while (cursor < tokens.length && parenDepth > 0) {
                const rem = tokens[cursor++];
                if (rem.type === 'OPEN_PAREN') parenDepth++;
                else if (rem.type === 'CLOSE_PAREN') parenDepth--;
              }
              return seqRoots;
            }
          }

          const { cleanSan: afterSuffix, nags: suffixNags } = extractSanAndSuffixNags(token.value);
          const { core: cleanSan, extraNags: evalNags } = splitAttachedEvalGlyphs(afterSuffix);
          const { cleanSan: finalSan, nags: suffixNags2 } = extractSanAndSuffixNags(cleanSan);
          const combinedNags = [...suffixNags2, ...evalNags, ...suffixNags];

          if (!finalSan || finalSan === '--') {
            warnings.push({
              gameIndex,
              severity: 'warning',
              category: 'unknown_token',
              message: `Símbolo no estándar ignorado: "${token.value}".`,
              token: token.value,
            });
            continue;
          }

          // Normalize Unicode chess figurines (white/black) and zero castling ("0-0" / "0-0-0")
          // strictly on the move notation passed to chess.move — never touching comments/headers.
          const normalizedSan = finalSan
            .replace(/[♔♚]/g, 'K')
            .replace(/[♕♛]/g, 'Q')
            .replace(/[♖♜]/g, 'R')
            .replace(/[♗♝]/g, 'B')
            .replace(/[♘♞]/g, 'N')
            .replace(/^0-0-0/, 'O-O-O')
            .replace(/^0-0/, 'O-O');

          let moved;
          try {
            moved = chess.move(normalizedSan, { strict: false });
          } catch {
            moved = null;
          }

          if (!moved) {
            const expected = getMoveNumberAndTurn(chess.fen());
            const lineLabel = buildLineTitle(headers, gameIndex);
            const expectedLabel = `${expected.moveNumber}${expected.turn === 'w' ? '.' : '...'} (${expected.turn === 'w' ? 'blancas' : 'negras'})`;
            warnings.push({
              gameIndex,
              severity: 'error',
              category: 'illegal_move',
              message: `Se detuvo "${lineLabel}" en ${expectedLabel}: jugada ilegal o falta una jugada intermedia ("${token.value}"). Se conservaron ${stats.totalMoves} jugadas válidas previas.`,
              token: token.value,
            });

            // Fault tolerance: preserve all valid moves parsed so far without cascading bogus errors
            if (depth === 0) {
              while (cursor < tokens.length) {
                const rem = tokens[cursor++];
                if (rem.type === 'RESULT') {
                  result = rem.value;
                }
              }
              return seqRoots;
            } else {
              let parenDepth = 1;
              while (cursor < tokens.length && parenDepth > 0) {
                const rem = tokens[cursor++];
                if (rem.type === 'OPEN_PAREN') parenDepth++;
                else if (rem.type === 'CLOSE_PAREN') parenDepth--;
              }
              return seqRoots;
            }
          }

          const { moveNumber, turn } = getMoveNumberAndTurn(moved.before);
          const node: VariationNode = {
            id: `${lineId}_n${++nodeSeq}`,
            parentId: currentParent ? currentParent.id : null,
            lineId,
            sourceId: options.sourceId,
            san: moved.san,
            uci: `${moved.from}${moved.to}${moved.promotion ?? ''}`,
            from: moved.from,
            to: moved.to,
            promotion: moved.promotion,
            fenBefore: normalizeFen(moved.before),
            fenAfter: normalizeFen(moved.after),
            fullFenAfter: moved.after,
            ply: getPlyFromFen(moved.before),
            moveNumber,
            turn,
            nags: [...combinedNags],
            commentBefore: pendingComments.length > 0 ? [...pendingComments] : [],
            commentAfter: [],
            children: [],
            isMainLineOfParent: true,
            chapterOverride: pendingMeta.chapter,
            pageOverride: pendingMeta.page,
            sectionOverride: pendingMeta.section,
          };

          if (pendingComments.length > 0) {
            stats.totalComments += pendingComments.length;
            pendingComments = [];
          }
          pendingMeta = {};
          stats.totalMoves++;
          stats.totalNags += combinedNags.length;
          sequenceHasMoves = true;

          parentMap.set(node.id, node);

          if (currentParent === initialParent) {
            seqRoots.push(node);
          } else if (currentParent) {
            currentParent.children.push(node);
          }

          currentParent = node;
          lastNode = node;
        }
      }

      // If we reach EOF while inside a variation (depth > 0), the "(" was never closed!
      if (depth > 0) {
        warnings.push({
          gameIndex,
          severity: 'error',
          category: 'unclosed_variation',
          message: 'Paréntesis de variante "(" sin cerrar antes del final de la partida.',
        });
      }

      if (pendingComments.length > 0) {
        if (lastNode) {
          lastNode.commentAfter.push(...pendingComments);
          stats.totalComments += pendingComments.length;
        } else if (!sequenceHasMoves && depth === 0) {
          rootComments.push(...pendingComments);
          stats.totalComments += pendingComments.length;
        } else {
          warnings.push({
            gameIndex,
            severity: 'warning',
            category: 'orphan_comment',
            message: `Comentario sin jugada asociada al final: "${pendingComments.join(' ')}".`,
          });
        }
      }

      return seqRoots;
    };

    // Detect mid-game continuation blocks starting after move 1 without a [FEN] header
    let linkedAnchor: { line: ImportedLine; node: VariationNode } | null = null;
    if (!headers.FEN) {
      let firstMoveNumInfo: { moveNumber: number; isBlack: boolean } | null = null;
      let firstMoveSan: string | null = null;
      for (const t of tokens) {
        if (t.type === 'COMMENT' || t.type === 'NAG') continue;
        if (t.type === 'MOVE_NUM' && !firstMoveNumInfo) {
          firstMoveNumInfo = parseMoveNumToken(t.value);
          continue;
        }
        if (t.type === 'SYMBOL' && !STANDALONE_GLYPH_TO_NAG[t.value]) {
          firstMoveSan = splitAttachedEvalGlyphs(extractSanAndSuffixNags(t.value).cleanSan)
            .core
            .replace(/[♔♚]/g, 'K')
            .replace(/[♕♛]/g, 'Q')
            .replace(/[♖♜]/g, 'R')
            .replace(/[♗♝]/g, 'B')
            .replace(/[♘♞]/g, 'N')
            .replace(/^0-0-0/, 'O-O-O')
            .replace(/^0-0/, 'O-O');
          break;
        }
        break;
      }

      const isMidGameStart =
        firstMoveNumInfo !== null &&
        (firstMoveNumInfo.moveNumber > 1 || (firstMoveNumInfo.moveNumber === 1 && firstMoveNumInfo.isBlack));

      if (isMidGameStart && firstMoveNumInfo && firstMoveSan) {
        const targetPrevMoveNum = firstMoveNumInfo.isBlack
          ? firstMoveNumInfo.moveNumber
          : firstMoveNumInfo.moveNumber - 1;
        const targetPrevTurn: 'w' | 'b' = firstMoveNumInfo.isBlack ? 'w' : 'b';
        const lineLabel = buildLineTitle(headers, gameIndex);
        const startLabel = `${firstMoveNumInfo.moveNumber}${firstMoveNumInfo.isBlack ? '...' : '.'} ${firstMoveSan}`;

        // Conservative anchor resolution: collect ALL legally matching candidate nodes
        // across preceding lines (most recent line first) and auto-link ONLY if unique.
        const findAnchorCandidatesInLine = (candidateLine: ImportedLine): VariationNode[] => {
          const allNodes: VariationNode[] = [];
          const collectMainFirst = (nodes: VariationNode[]) => {
            if (nodes.length === 0) return;
            const [main, ...alts] = nodes;
            allNodes.push(main);
            if (main.children.length > 0) collectMainFirst(main.children);
            for (const alt of alts) collectMainFirst([alt]);
          };
          collectMainFirst(candidateLine.rootNodes);

          const matches: VariationNode[] = [];
          for (const n of allNodes) {
            if (n.moveNumber !== targetPrevMoveNum || n.turn !== targetPrevTurn) continue;
            try {
              const probe = new Chess(n.fullFenAfter);
              if (probe.move(firstMoveSan!, { strict: false })) {
                matches.push(n);
              }
            } catch {
              // skip non-matching anchor
            }
          }
          return matches;
        };

        let ambiguousCandidateCount = 0;
        for (let lIdx = lines.length - 1; lIdx >= 0; lIdx--) {
          const matches = findAnchorCandidatesInLine(lines[lIdx]);
          if (matches.length === 1) {
            linkedAnchor = { line: lines[lIdx], node: matches[0] };
            break;
          }
          if (matches.length > 1) {
            ambiguousCandidateCount = matches.length;
            break;
          }
        }

        if (!linkedAnchor) {
          // Preserve raw continuation for manual review without aborting the chapter or guessing
          const reasonMsg =
            ambiguousCandidateCount > 1
              ? `Ambigüedad de continuidad en "${lineLabel}" (empieza en ${startLabel} sin [FEN]): ${ambiguousCandidateCount} posiciones candidatas legales encontradas. No se enlazó automáticamente; conservado para revisión manual.`
              : `Fragmento de continuación "${lineLabel}" (empieza en ${startLabel} sin [FEN]) conservado para revisión manual sin abortar el capítulo.`;
          warnings.push({
            gameIndex,
            severity: 'warning',
            category: 'unknown_token',
            message: reasonMsg,
            token: startLabel,
          });
          lines.push({
            id: lineId,
            sourceId: options.sourceId,
            title: provenance.gameTitle || `Línea #${gameIndex + 1}`,
            startingFen: validStartingFen,
            normalizedStartingFen: normalizeFen(validStartingFen),
            rootComments: body.trim() ? [`[Fragmento ${startLabel}] ${body.trim()}`] : [],
            rootNodes: [],
            result,
            headers,
            provenance,
            rawPgn: gameText,
            stats,
            reviewStatus: 'pending_review',
            integrityIssues: warnings.slice(gameWarningsStart),
          });
          return;
        }
      }
    }

    const effectiveStartFen = linkedAnchor ? linkedAnchor.node.fullFenAfter : validStartingFen;
    const effectiveParent = linkedAnchor ? linkedAnchor.node : null;
    const rootNodes = parseSequence(effectiveStartFen, effectiveParent, 0);

    if (linkedAnchor && rootNodes.length > 0) {
      // Attach auto-linked fragment directly onto the matched anchor node inside the preceding line
      const anchorLine = linkedAnchor.line;
      const anchorNode = linkedAnchor.node;
      let attachSeq = anchorLine.stats.totalMoves + 100;

      const reindexSubtree = (
        nodes: VariationNode[],
        targetParentId: string | null,
        existingIds: Set<string>
      ) => {
        for (const n of nodes) {
          if (existingIds.has(n.id)) {
            n.id = `${anchorLine.id}_lnk${++attachSeq}`;
          }
          existingIds.add(n.id);
          n.lineId = anchorLine.id;
          n.parentId = targetParentId;
          reindexSubtree(n.children, n.id, existingIds);
        }
      };

      const existingIds = new Set<string>();
      const collectIds = (nodes: VariationNode[]) => {
        for (const n of nodes) {
          existingIds.add(n.id);
          collectIds(n.children);
        }
      };
      collectIds(anchorLine.rootNodes);
      reindexSubtree(rootNodes, anchorNode.id, existingIds);

      for (const r of rootNodes) {
        const dup = anchorNode.children.find((c) => c.uci === r.uci);
        if (dup) {
          dup.commentBefore.push(...r.commentBefore.filter((c) => !dup.commentBefore.includes(c)));
          dup.commentAfter.push(...r.commentAfter.filter((c) => !dup.commentAfter.includes(c)));
          for (const g of r.nags) {
            if (!dup.nags.includes(g)) dup.nags.push(g);
          }
          for (const ch of r.children) {
            ch.parentId = dup.id;
            dup.children.push(ch);
          }
        } else {
          r.isMainLineOfParent = anchorNode.children.length === 0;
          anchorNode.children.push(r);
        }
      }

      const revalidated = validateLineTree(anchorLine, gameIndex);
      anchorLine.stats.totalMoves = revalidated.nodeCount;
      anchorLine.stats.totalComments = revalidated.commentCount;
      anchorLine.stats.totalNags = revalidated.nagCount;
      anchorLine.stats.maxDepth = revalidated.maxDepth;
      anchorLine.stats.totalVariations += stats.totalVariations + (anchorNode.children.length > 1 ? 1 : 0);

      warnings.push({
        gameIndex,
        severity: 'warning',
        category: 'unknown_token',
        message: `Fragmento "${buildLineTitle(headers, gameIndex)}" enlazado automáticamente tras ${anchorNode.moveNumber}${anchorNode.turn === 'w' ? '.' : '...'} ${anchorNode.san} en "${anchorLine.title}".`,
      });
      return;
    }

    if (rootNodes.length === 0 && rootComments.length === 0) {
      warnings.push({
        gameIndex,
        severity: 'warning',
        category: 'empty_game',
        message: `La entrada #${gameIndex + 1} no contiene jugadas válidas.`,
      });
      return;
    }

    const lineIssues = warnings.slice(gameWarningsStart);
    const line: ImportedLine = {
      id: lineId,
      sourceId: options.sourceId,
      title: provenance.gameTitle || `Línea #${gameIndex + 1}`,
      startingFen: validStartingFen,
      normalizedStartingFen: normalizeFen(validStartingFen),
      rootComments,
      rootNodes,
      result,
      headers,
      provenance,
      rawPgn: gameText,
      stats,
    };

    const treeValidation = validateLineTree(line, gameIndex);
    line.stats.maxDepth = treeValidation.maxDepth;
    if (treeValidation.issues.length > 0) {
      warnings.push(...treeValidation.issues);
    }
    const allLineIssues = [...lineIssues, ...treeValidation.issues];
    line.integrityIssues = allLineIssues;
    line.reviewStatus = allLineIssues.length > 0 ? 'pending_review' : 'verified';

    lines.push(line);
  });

  // Compute aggregate stats directly from finalized lines (accurate after auto-linked fragments)
  for (const line of lines) {
    aggMoves += line.stats.totalMoves;
    aggVariations += line.stats.totalVariations;
    if (line.stats.maxDepth > aggMaxDepth) aggMaxDepth = line.stats.maxDepth;
    aggComments += line.stats.totalComments;
    aggNags += line.stats.totalNags;
  }

  const integrityReport = buildIntegrityReport(lines, warnings);

  return {
    lines,
    warnings,
    totalMoves: aggMoves,
    totalVariations: aggVariations,
    maxDepth: aggMaxDepth,
    totalComments: aggComments,
    totalNags: aggNags,
    integrityReport,
    originalPgn: rawPgn,
    normalizationChanges: normalizeResult.changes,
    sanitizationRemovedLines,
  };
}

function getExactFenBefore(
  node: VariationNode,
  startingFen: string,
  nodeMap: Map<string, VariationNode>
): string {
  if (!node.parentId) return startingFen;
  const parent = nodeMap.get(node.parentId);
  return parent ? parent.fullFenAfter : startingFen;
}

function getPlyFromFen(fenBefore: string): number {
  const { moveNumber, turn } = getMoveNumberAndTurn(fenBefore);
  return (moveNumber - 1) * 2 + (turn === 'w' ? 1 : 2);
}

/**
 * Lossless PGN serializer: exports a line with every nested RAV variation,
 * comment, NAG, starting FEN, and provenance header preserved.
 */
export function exportLineToPgn(line: ImportedLine, bookTitle?: string): string {
  const headerObj: Record<string, string> = {
    ...line.headers,
    Event: line.headers.Event || line.title,
    Chapter: line.provenance.chapter,
    Page: line.provenance.page,
  };
  if (bookTitle && !headerObj.Book) headerObj.Book = bookTitle;
  if (line.provenance.section) headerObj.Section = line.provenance.section;
  if (line.startingFen !== STANDARD_STARTING_FEN) {
    headerObj.FEN = line.startingFen;
    headerObj.SetUp = '1';
  }
  headerObj.Result = line.result || '*';

  const headerLines = Object.entries(headerObj).map(
    ([k, v]) => `[${k} "${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`
  );

  const serializeNode = (node: VariationNode, forceMoveNum: boolean): string => {
    const chunks: string[] = [];
    if (node.commentBefore.length > 0) {
      for (const c of node.commentBefore) {
        chunks.push(`{${c}}`);
      }
    }

    if (node.turn === 'w') {
      chunks.push(`${node.moveNumber}. ${node.san}`);
    } else if (forceMoveNum) {
      chunks.push(`${node.moveNumber}... ${node.san}`);
    } else {
      chunks.push(node.san);
    }

    for (const nag of node.nags) {
      if (nag.startsWith('$')) {
        chunks.push(nag);
      } else {
        chunks.push(formatNag(nag));
      }
    }

    if (node.commentAfter.length > 0) {
      for (const c of node.commentAfter) {
        chunks.push(`{${c}}`);
      }
    }

    return chunks.join(' ');
  };

  const serializeBranch = (
    siblings: VariationNode[],
    forceFirstNum: boolean
  ): string => {
    if (siblings.length === 0) return '';
    const [main, ...alts] = siblings;
    const parts: string[] = [];

    parts.push(serializeNode(main, forceFirstNum));

    for (const alt of alts) {
      const altText = serializeBranch([alt], true);
      if (altText) {
        parts.push(`(${altText})`);
      }
    }

    if (main.children.length > 0) {
      const forceNext = alts.length > 0 || main.commentAfter.length > 0;
      const rest = serializeBranch(
        main.children,
        forceNext && main.children[0].turn === 'b'
      );
      if (rest) {
        parts.push(rest);
      }
    }

    return parts.join(' ');
  };

  const rootParts: string[] = [];
  for (const rc of line.rootComments) {
    rootParts.push(`{${rc}}`);
  }

  if (line.rootNodes.length > 0) {
    rootParts.push(serializeBranch(line.rootNodes, true));
  }
  rootParts.push(line.result || '*');

  return `${headerLines.join('\n')}\n\n${rootParts.join(' ')}\n`;
}

/**
 * Counts how many nodes exist inside a subtree (including the node itself).
 */
export function countSubtreeNodes(node: VariationNode): number {
  let count = 1;
  for (const child of node.children) {
    count += countSubtreeNodes(child);
  }
  return count;
}

/**
 * Finds the exact path of VariationNodes from a line root to a target node ID.
 */
export function findNodePathInLine(
  line: ImportedLine,
  targetNodeId: string
): VariationNode[] | null {
  const dfs = (nodes: VariationNode[], acc: VariationNode[]): VariationNode[] | null => {
    for (const n of nodes) {
      const next = [...acc, n];
      if (n.id === targetNodeId) return next;
      const found = dfs(n.children, next);
      if (found) return found;
    }
    return null;
  };
  return dfs(line.rootNodes, []);
}
