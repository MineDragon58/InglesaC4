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
function splitPgnGames(raw: string): string[] {
  const normalized = raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
  if (!normalized) return [];

  const lines = normalized.split('\n');
  const games: string[] = [];
  let current: string[] = [];
  let inHeaders = false;
  let seenMoves = false;
  let inBraceComment = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    const isHeaderLine =
      !inBraceComment &&
      /^\[\s*[A-Za-z0-9_]+\s+"(?:\\.|[^"\\])*"\s*\]\s*$/.test(trimmed);

    if (isHeaderLine && seenMoves && current.some((l) => l.trim().length > 0)) {
      games.push(current.join('\n').trim());
      current = [];
      seenMoves = false;
      inHeaders = true;
    } else if (isHeaderLine) {
      inHeaders = true;
    } else if (trimmed.length > 0 && !isHeaderLine) {
      inHeaders = false;
      seenMoves = true;
    } else if (trimmed.length === 0 && !inHeaders && !seenMoves) {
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

  return games;
}

function parseHeadersAndBody(gameText: string): {
  headers: Record<string, string>;
  body: string;
} {
  const headers: Record<string, string> = {};
  const lines = gameText.split('\n');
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
    } else {
      bodyStart = i;
      break;
    }
  }

  return {
    headers,
    body: lines.slice(bodyStart).join('\n'),
  };
}

function tokenizeMovetext(
  body: string,
  gameIndex: number,
  warnings: ParseWarning[]
): PgnToken[] {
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

  return tokens;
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
export function parsePgnText(rawPgn: string, options: PgnImportOptions): PgnParseResult {
  const games = splitPgnGames(rawPgn);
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
            branchFen = getExactFenBefore(lastNode, validStartingFen, parentMap);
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

          const { cleanSan, nags: suffixNags } = extractSanAndSuffixNags(token.value);
          if (!cleanSan || cleanSan === '--') {
            warnings.push({
              gameIndex,
              severity: 'warning',
              category: 'unknown_token',
              message: `Símbolo no estándar ignorado: "${token.value}".`,
              token: token.value,
            });
            continue;
          }

          // Normalize zero castling "0-0" / "0-0-0" -> "O-O" / "O-O-O"
          const normalizedSan = cleanSan
            .replace(/^0-0-0/, 'O-O-O')
            .replace(/^0-0/, 'O-O');

          let moved;
          try {
            moved = chess.move(normalizedSan, { strict: false });
          } catch {
            moved = null;
          }

          if (!moved) {
            warnings.push({
              gameIndex,
              severity: 'error',
              category: 'illegal_move',
              message: `Jugada inválida o ilegal: "${token.value}".`,
              token: token.value,
            });
            continue;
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
            nags: [...suffixNags],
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
          stats.totalNags += suffixNags.length;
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

    const rootNodes = parseSequence(validStartingFen, null, 0);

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

    aggMoves += stats.totalMoves;
    aggVariations += stats.totalVariations;
    if (line.stats.maxDepth > aggMaxDepth) aggMaxDepth = line.stats.maxDepth;
    aggComments += stats.totalComments;
    aggNags += stats.totalNags;
  });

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
