import { Chess } from 'chess.js';
import type {
  BookSource,
  ChapterRecord,
  ExtractedPage,
  ExtractedSegment,
  ExtractionStats,
  IntegrityReport,
  PdfExtractedLine,
} from '../types/database';
import {
  STANDARD_STARTING_FEN,
  createSimpleId,
  extractSanAndSuffixNags,
  getMoveNumberAndTurn,
  normalizeFen,
} from './chessUtils';
import { parsePgnText } from './pgnParser';

/**
 * Pure, deterministic documentary extraction engine.
 * Priorities:
 *  1. NEVER alter or guess unknown/corrupted glyphs (`f3`, `ti)c6`, custom font encodings).
 *  2. Separate diagrams (coordinates a-h / 1-8, board glyph runs, images) and captions from text.
 *  3. Separate chapter/section headings and running headers from body content.
 *  4. Keep PDF physical page numbers strictly separate from printed book page numbers.
 *  5. Split mixed lines into typed blocks (moves, variations, explanatory text, ambiguous).
 *  6. NEVER inject general explanatory text, headings, or diagrams into PGN comments.
 */

const UNICODE_FIGURINES = /[♔♕♖♗♘♚♛♜♝♞]/;
const REPLACEMENT_OR_PUA_REGEX = /[\uFFFD\uE000-\uF8FF\x00-\x08\x0B\x0C\x0E-\x1F]/g;

/**
 * Common corrupted ligature/font-encoding artifacts emitted by Quality Chess /
 * chess-figurine subset PDFs when `ToUnicode` CMap is incomplete or custom-mapped.
 * We DETECT these strictly — we NEVER replace or guess what piece they meant!
 */
const CORRUPTED_NOTATION_TOKEN_REGEX =
  /(?:[a-z]{1,2}\)[a-h][1-8]|[£§¤¡¶¿†‡°µ¬•□◊♦♠♣♥~^`|\\][a-h]?[1-8]|^\d+\.[^.\s]*[\uFFFD\uE000-\uF8FF])/i;

const FIGURINE_FONT_NAME_REGEX =
  /(?:chess|figur|merida|alpha|linares|hastings|fritz|inform|qcfig|diagram|board|glyph|wingding|symbol|zapf|pi\b)/i;

const FEN_REGEX =
  /\b([pnbrqkPNBRQK1-8]{1,8}(?:\/[pnbrqkPNBRQK1-8]{1,8}){7}\s+[wb]\s+(?:-|[KQkq]{1,4})\s+(?:-|[a-h][36])(?:\s+\d+\s+\d+)?)\b/;

const FILE_COORDS_REGEX =
  /^[\s|¦│+\-]*a\s*b\s*c\s*d\s*e\s*f\s*g\s*h[\s|¦│+\-]*$/i;

const STANDALONE_RANK_REGEX =
  /^[\s|¦│]*[1-8][\s|¦│]*$/;

const RANK_ROW_WITH_GRID_REGEX =
  /^[1-8]\s+(?:[KQRBNPkqrbnp.·□▪■▫◆◇\uE000-\uF8FF\uFFFD♔♕♖♗♘♚♛♜♝♞+\-|¦│]{4,})/;

const DIAGRAM_CAPTION_REGEX =
  /^(?:diagrama?\b|fig(?:ura)?\.?(?=\s|\d|$)|posici[oó]n(?:\s+(?:tras|despu[eé]s))?\b|position\s+after\b|after\s+\d+\.+(?=\s|$)|tras\s+\d+\.+(?=\s|$)|white\s+to\s+move\b|black\s+to\s+move\b|juegan\s+(?:blancas|negras)\b)/i;

const HEADING_KEYWORD_REGEX =
  /^(?:cap[ií]tulo|chapter|parte|part|secci[oó]n|section|introducci[oó]n|introduction|conclusi[oó]n|conclusion|resumen|summary|partida\s+\d+|game\s+\d+)\b/i;

const NUMBERED_HEADING_REGEX =
  /^\d+\.\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ]{2,}/;

const STANDALONE_PAGE_NUM_REGEX =
  /^(?:\d{1,4}|[ivxlcdm]{1,6})$/i;

const LETTERED_SECTION_REGEX =
  /^[A-Z]\)\s+[A-Z0-9]/;

export function isFigurineFont(fontName?: string, fontFamily?: string): boolean {
  if (!fontName && !fontFamily) return false;
  return (
    FIGURINE_FONT_NAME_REGEX.test(fontName ?? '') ||
    FIGURINE_FONT_NAME_REGEX.test(fontFamily ?? '')
  );
}

/**
 * Collects verbatim unresolved/suspicious glyph strings from text WITHOUT
 * modifying or guessing their intended meaning.
 */
export function findUnresolvedGlyphs(text: string): string[] {
  const found = new Set<string>();

  const badChars = text.match(REPLACEMENT_OR_PUA_REGEX);
  if (badChars) {
    for (const ch of badChars) found.add(ch === '\uFFFD' ? 'U+FFFD' : `U+${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  }

  // Capture tokens containing replacement/PUA chars or garbled figurine ligatures like "ti)c6"
  const tokens = text.split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    if (
      /[\uFFFD\uE000-\uF8FF]/.test(tok) ||
      CORRUPTED_NOTATION_TOKEN_REGEX.test(tok)
    ) {
      found.add(tok);
    }
  }

  return [...found];
}

/**
 * Checks whether a single token looks like a clean, unambiguous SAN chess move,
 * move number, castling, result, or standard annotation glyph.
 * Note: does NOT accept corrupted characters or unknown ASCII prefixes!
 */
function isCleanChessToken(token: string): boolean {
  const stripped = token.replace(/^[([{]+|[)\]}.,;]+$/g, '');
  if (!stripped) return false;
  if (/[\uFFFD\uE000-\uF8FF]/.test(stripped)) return false;
  if (CORRUPTED_NOTATION_TOKEN_REGEX.test(stripped)) return false;
  if (/^\d+\.+$/.test(token) || token === '...') return true;
  if (/^\$\d+$/.test(token)) return true;
  if (/^(1-0|0-1|1\/2-1\/2|\*)$/.test(stripped)) return true;
  if (/^(?:\d+\.+)?(?:O-O-O|O-O|0-0-0|0-0)[+#!?]*$/i.test(stripped)) return true;
  if (/^(?:\+=|=\+|±|∓|∞|\+-|-\+|=|□|N|!\?|!!|\?\?|\?!|!|\?|→|↑|⇄)$/.test(stripped)) {
    return true;
  }
  // Standard English SAN move or Unicode figurine SAN (preserves figurine verbatim!)
  // NOTE: Spanish prefixes like "C", "T", "D" and ambiguous "A" are flagged unless clean move context
  if (/^(?:\d+\.+)?(?:[KQRBN♔♕♖♗♘♚♛♜♝♞])?[a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN♔♕♖♗♘♚♛♜♝♞])?[+#!?]*$/.test(stripped)) {
    return true;
  }
  return false;
}

/**
 * Checks whether a token looks like a Spanish SAN move (e.g., Ag2, Cf3, Dd2, Tb1, Rd1).
 * Notice the user specifically flagged `Ag2` appearing in Marin's English book PDF
 * (where `A` is actually a custom figurine font glyph OR a Spanish translation!).
 * In an English-language book or mixed figurine context, we detect these separately
 * so we do NOT silently assume `Ag2` is `Bg2` without verifying!
 */
function isAmbiguousPrefixMove(token: string): boolean {
  const stripped = token.replace(/^[([{]+|[)\]}.,;]+$/g, '');
  return /^(?:\d+\.+)?[ACDT][a-h]?[1-8]?x?[a-h][1-8](?:=[ACDTQRBN])?[+#!?]*$/.test(stripped);
}

/**
 * Detects a printed book page number inside top/bottom margin lines of a PDF page.
 * Returns null if no unambiguous printed page number is found.
 */
export function detectPrintedPageNumber(
  lines: PdfExtractedLine[]
): { printedPageNumber: string | null; matchedLineIndex: number | null } {
  // Check top and bottom margin lines first (most reliable)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.isInTopMargin && !line.isInBottomMargin) continue;
    const trimmed = line.text.trim();

    // Standalone number or roman numeral ("14", "15", "xii")
    if (STANDALONE_PAGE_NUM_REGEX.test(trimmed)) {
      return { printedPageNumber: trimmed, matchedLineIndex: i };
    }

    // Running header with trailing or leading page number: "Chapter 1   15" or "14   The English Opening"
    const leadingMatch = trimmed.match(/^(\d{1,4})\s{2,}\S/);
    if (leadingMatch) {
      return { printedPageNumber: leadingMatch[1], matchedLineIndex: i };
    }
    const trailingMatch = trimmed.match(/\S\s{2,}(\d{1,4})$/);
    if (trailingMatch) {
      return { printedPageNumber: trailingMatch[1], matchedLineIndex: i };
    }
    // Single space edge case in top margin when flanked by clearly alphabetical header text
    const topLeading = line.isInTopMargin && trimmed.match(/^(\d{1,4})\s+[A-Z][A-Za-z]/);
    if (topLeading && !/^\d+\./.test(trimmed)) {
      return { printedPageNumber: topLeading[1], matchedLineIndex: i };
    }
    const topTrailing = line.isInTopMargin && trimmed.match(/[A-Za-z.)]\s+(\d{1,4})$/);
    if (topTrailing) {
      return { printedPageNumber: topTrailing[1], matchedLineIndex: i };
    }
  }

  return { printedPageNumber: null, matchedLineIndex: null };
}

function isDiagramLine(text: string, hasFigurineFont: boolean): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (FILE_COORDS_REGEX.test(trimmed)) return true;
  if (STANDALONE_RANK_REGEX.test(trimmed)) return true;
  if (RANK_ROW_WITH_GRID_REGEX.test(trimmed)) return true;

  // Board-square glyph row (6+ consecutive diagram/PUA/figurine chars with no spaces or dots)
  if (
    hasFigurineFont &&
    trimmed.replace(/\s+/g, '').length >= 6 &&
    !/\d+\./.test(trimmed) &&
    !/[a-z]{3,}/i.test(trimmed)
  ) {
    return true;
  }

  // Long run of PUA / chess square unicode chars typical of vector chess diagrams
  const boardCharCount = (trimmed.match(/[\uE000-\uF8FF♔♕♖♗♘♚♛♜♝♞▪■▫□◆◇┼─│¦]/g) ?? []).length;
  if (boardCharCount >= 5 && !/\d+\./.test(trimmed)) {
    return true;
  }

  return false;
}

/**
 * Splits a single line/block containing a mix of moves, balanced parenthetical
 * chess variations `(...)`, and explanatory prose into ordered sub-blocks,
 * keeping every single character verbatim!
 */
function splitMixedLineIntoTypedChunks(
  text: string,
  hasFigurineFont: boolean
): Array<{
  kind: ExtractedSegment['kind'];
  rawText: string;
  reason?: string;
  unresolvedGlyphs?: string[];
  nestingDepth?: number;
}> {
  const trimmed = text.trim();
  if (!trimmed) return [];

  // Step 1: Check for explicit unresolved/corrupted glyphs first
  const unresolved = findUnresolvedGlyphs(trimmed);
  const containsAmbiguousPrefix = trimmed
    .split(/\s+/)
    .some((tok) => isAmbiguousPrefixMove(tok));

  // If line has figurine font issues OR corrupted glyphs (e.g., "f3", "ti)c6")
  // keep verbatim and flag explicitly as ambiguous — NEVER guess!
  if (unresolved.length > 0) {
    return [
      {
        kind: 'ambiguous',
        rawText: trimmed,
        unresolvedGlyphs: unresolved,
        reason: `Se detectaron símbolos sin decodificar o glifos dañados (${unresolved.slice(0, 5).join(', ')}). Revisar visualmente en la página original; no se han sustituido ni inventado jugadas.`,
      },
    ];
  }

  // If line looks like Spanish/ambiguous piece letters ("Ag2", "Cf3") mixed with move numbers
  const hasMoveNumbers = /\b\d+\.+\s*/.test(trimmed);
  if (hasMoveNumbers && containsAmbiguousPrefix) {
    const tokens = trimmed.split(/\s+/).filter((t) => isAmbiguousPrefixMove(t));
    return [
      {
        kind: 'ambiguous',
        rawText: trimmed,
        unresolvedGlyphs: tokens,
        reason: `Posible codificación de fuente figurativa o notación no inglesa (${tokens.slice(0, 5).join(', ')}). Verificar contra la página original antes de convertir a SAN estándar.`,
      },
    ];
  }

  // Step 2: Tokenize respecting balanced parentheses so nested variations stay intact
  const chunks: Array<{
    kind: ExtractedSegment['kind'];
    rawText: string;
    reason?: string;
    unresolvedGlyphs?: string[];
    nestingDepth?: number;
  }> = [];

  // Scan top-level balanced parenthetical segments `(...)`
  let buf = '';
  let i = 0;

  const flushPlainRun = (rawRun: string) => {
    const run = rawRun.trim();
    if (!run) return;

    const tokens = run.split(/\s+/).filter(Boolean);
    let currentKind: 'move' | 'prose' | null = null;
    let currentTokens: string[] = [];

    const pushChunk = (kind: ExtractedSegment['kind'], rawText: string) => {
      const prev = chunks[chunks.length - 1];
      if (kind === 'explanatory_text' && prev?.kind === 'explanatory_text') {
        prev.rawText = `${prev.rawText} ${rawText}`;
        return;
      }
      chunks.push({ kind, rawText });
    };

    const commitCurrent = () => {
      if (currentTokens.length === 0 || !currentKind) return;
      const joined = currentTokens.join(' ').trim();
      if (!joined) return;
      if (currentKind === 'move') {
        const hasMoveNum = /\b\d+\.+/.test(joined);
        const prevChunk = chunks[chunks.length - 1];
        const followsMoves =
          prevChunk?.kind === 'move_sequence' || prevChunk?.kind === 'variation';
        // Very short single non-numbered token belongs to prose unless it follows moves/variation or figurine font
        if (
          !hasMoveNum &&
          currentTokens.length === 1 &&
          !followsMoves &&
          !hasFigurineFont &&
          !UNICODE_FIGURINES.test(joined)
        ) {
          pushChunk('explanatory_text', joined);
        } else {
          pushChunk('move_sequence', joined);
        }
      } else {
        pushChunk('explanatory_text', joined);
      }
      currentTokens = [];
    };

    const isMoveOrConfirmedFigurine = (rawTok: string): boolean => {
      if (isCleanChessToken(rawTok)) return true;
      const stripped = rawTok.replace(/^[([{]+|[)\]}.,;]+$/g, '');
      const afterNum = stripped.replace(/^\d+\.+/, '');
      return normalizeConfirmedFigurineMove(afterNum) !== null;
    };

    for (let t = 0; t < tokens.length; t++) {
      const tok = tokens[t];
      const tokIsMove = isMoveOrConfirmedFigurine(tok);
      const nextIsMove = t + 1 < tokens.length ? isMoveOrConfirmedFigurine(tokens[t + 1]) : false;
      const prevIsMove = t > 0 ? isMoveOrConfirmedFigurine(tokens[t - 1]) : false;

      // Single-letter words like "a", "I", or standalone numbers inside prose stay prose
      const isAmbiguousProseWord =
        /^[a-z]$/i.test(tok) && !prevIsMove && !nextIsMove;
      const isPlainYearOrNum =
        /^\d+$/.test(tok) && !nextIsMove;
      const isIsolatedConfirmedFigurine =
        !isCleanChessToken(tok) && !/^\d+\.+/.test(tok) && !prevIsMove && !nextIsMove;

      const classifyTok: 'move' | 'prose' =
        tokIsMove && !isAmbiguousProseWord && !isPlainYearOrNum && !isIsolatedConfirmedFigurine
          ? 'move'
          : 'prose';

      if (currentKind !== classifyTok) {
        commitCurrent();
        currentKind = classifyTok;
      }
      currentTokens.push(tok);
    }
    commitCurrent();
  };

  while (i < trimmed.length) {
    if (trimmed[i] === '(') {
      // Find matching closing paren
      let depth = 0;
      let start = i;
      let maxNestedDepth = 1;
      let closed = false;
      while (i < trimmed.length) {
        if (trimmed[i] === '(') {
          depth++;
          if (depth > maxNestedDepth) maxNestedDepth = depth;
        } else if (trimmed[i] === ')') {
          depth--;
          if (depth === 0) {
            i++;
            closed = true;
            break;
          }
        }
        i++;
      }

      if (!closed) {
        // Unclosed parenthesis — flag verbatim as ambiguous
        flushPlainRun(buf);
        buf = '';
        const rest = trimmed.slice(start).trim();
        chunks.push({
          kind: 'ambiguous',
          rawText: rest,
          reason: 'Paréntesis de variante "(" sin cerrar en el bloque original.',
        });
        break;
      }

      const parenText = trimmed.slice(start, i).trim();
      const inner = parenText.slice(1, -1).trim();
      const innerTokens = inner.split(/\s+/).filter(Boolean);
      const innerMoveCount = innerTokens.filter((tk) => isCleanChessToken(tk)).length;
      const innerRatio = innerTokens.length > 0 ? innerMoveCount / innerTokens.length : 0;
      const innerHasMoveNum = /\b\d+\.+\s*/.test(inner);

      if (innerHasMoveNum || (innerRatio >= 0.65 && innerMoveCount >= 2)) {
        // Real chess variation!
        flushPlainRun(buf);
        buf = '';
        chunks.push({
          kind: 'variation',
          rawText: parenText,
          nestingDepth: maxNestedDepth,
        });
      } else {
        // Parenthetical prose (e.g., "(see Chapter 3)" or "(en inglés)") stays in prose!
        buf += parenText;
      }
    } else {
      buf += trimmed[i];
      i++;
    }
  }
  flushPlainRun(buf);

  return chunks;
}

/**
 * Extracts typed documentary blocks from rich PDF line metadata (font sizes,
 * margins, figurine fonts, unresolved glyphs, diagram grids, captions).
 * NEVER discards text and NEVER guesses unknown glyphs.
 */
function buildLineBounds(line: PdfExtractedLine): {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
} {
  return {
    xMin: Number(line.xMin.toFixed(1)),
    xMax: Number(line.xMax.toFixed(1)),
    yMin: Number((line.yMin ?? line.y).toFixed(1)),
    yMax: Number((line.yMax ?? line.y + line.fontSize).toFixed(1)),
  };
}

/**
 * Verifies every non-whitespace token from the reconstructed PDF lines is
 * preserved verbatim inside the emitted segments (or recorded margin markers).
 * Purely deterministic losslessness check — never invents or alters text.
 */
export function findMissingTokensFromLines(
  pdfLines: PdfExtractedLine[],
  segments: ExtractedSegment[],
  marginMarkers: Array<{ text: string }>
): string[] {
  const haystack = [
    ...segments.map((s) => s.rawText),
    ...marginMarkers.map((m) => m.text),
  ]
    .join('\n')
    .replace(/\s+/g, '');

  const missing: string[] = [];
  const seen = new Set<string>();
  for (const line of pdfLines) {
    const tokens = line.text.split(/\s+/).filter(Boolean);
    for (const tok of tokens) {
      if (!haystack.includes(tok) && !seen.has(tok)) {
        seen.add(tok);
        missing.push(tok);
      }
    }
  }
  return missing;
}

export function segmentPdfLines(
  pdfLines: PdfExtractedLine[],
  pdfPageNumber: number,
  options?: {
    hasImages?: boolean;
    imageCount?: number;
    needsOcr?: boolean;
    medianFontSize?: number;
  }
): {
  segments: ExtractedSegment[];
  printedPageNumber: string | null;
  unresolvedGlyphCount: number;
  marginMarkers: Array<{
    text: string;
    y: number;
    xMin: number;
    xMax: number;
    reason: string;
  }>;
  missingTokens: string[];
  recoveredBlocksCount: number;
} {
  const segments: ExtractedSegment[] = [];
  const marginMarkers: Array<{
    text: string;
    y: number;
    xMin: number;
    xMax: number;
    reason: string;
  }> = [];
  let order = 0;

  const { printedPageNumber, matchedLineIndex } = detectPrintedPageNumber(pdfLines);
  const medianFont = options?.medianFontSize || 10;
  let unresolvedGlyphCount = 0;

  let pendingDiagramLines: PdfExtractedLine[] = [];

  const flushDiagram = () => {
    if (pendingDiagramLines.length === 0) return;
    const xMin = Math.min(...pendingDiagramLines.map((l) => l.xMin));
    const xMax = Math.max(...pendingDiagramLines.map((l) => l.xMax));
    const yMin = Math.min(...pendingDiagramLines.map((l) => l.yMin ?? l.y));
    const yMax = Math.max(...pendingDiagramLines.map((l) => l.yMax ?? l.y + l.fontSize));
    const lineIndices = pendingDiagramLines
      .map((l) => l.lineIndex)
      .filter((v): v is number => typeof v === 'number');
    const itemIndices = [
      ...new Set(pendingDiagramLines.flatMap((l) => l.sourceItemIndices ?? [])),
    ];
    const fontNames = [...new Set(pendingDiagramLines.flatMap((l) => l.fontNames))];

    segments.push({
      id: createSimpleId('seg'),
      kind: 'diagram',
      rawText: pendingDiagramLines.map((l) => l.text.trim()).join('\n'),
      pageNumber: pdfPageNumber,
      pdfPageNumber,
      printedPageNumber,
      orderIndex: order++,
      fontNames: fontNames.length > 0 ? fontNames : undefined,
      sourceBounds: {
        xMin: Number(xMin.toFixed(1)),
        xMax: Number(xMax.toFixed(1)),
        yMin: Number(yMin.toFixed(1)),
        yMax: Number(yMax.toFixed(1)),
      },
      sourceLineIndices: lineIndices.length > 0 ? lineIndices : undefined,
      sourceItemIndices: itemIndices.length > 0 ? itemIndices : undefined,
      reason: 'Coordenadas o rejilla de tablero detectadas (separadas del texto y jugadas).',
    });
    pendingDiagramLines = [];
  };

  for (let i = 0; i < pdfLines.length; i++) {
    const line = pdfLines[i];
    const trimmed = line.text.trim();
    if (!trimmed) continue;

    const bounds = buildLineBounds(line);
    const lineIndices = typeof line.lineIndex === 'number' ? [line.lineIndex] : undefined;
    const itemIndices =
      line.sourceItemIndices && line.sourceItemIndices.length > 0
        ? line.sourceItemIndices
        : undefined;

    // Record standalone printed page number explicitly in marginMarkers (never silently discarded!)
    if (i === matchedLineIndex && STANDALONE_PAGE_NUM_REGEX.test(trimmed)) {
      marginMarkers.push({
        text: trimmed,
        y: Number(line.y.toFixed(1)),
        xMin: bounds.xMin,
        xMax: bounds.xMax,
        reason: 'Número de página impreso detectado en el margen (registrado en paginación dual).',
      });
      continue;
    }

    // Check explicit FEN
    const fenMatch = trimmed.match(FEN_REGEX);
    if (fenMatch) {
      flushDiagram();
      segments.push({
        id: createSimpleId('seg'),
        kind: 'diagram',
        rawText: trimmed,
        pageNumber: pdfPageNumber,
        pdfPageNumber,
        printedPageNumber,
        orderIndex: order++,
        fenCandidate: fenMatch[1],
        fontNames: line.fontNames,
        sourceBounds: bounds,
        sourceLineIndices: lineIndices,
        sourceItemIndices: itemIndices,
      });
      continue;
    }

    // Diagram coordinates / board grid rows -> group cleanly into diagram block
    if (isDiagramLine(trimmed, line.hasFigurineFont)) {
      pendingDiagramLines.push(line);
      continue;
    } else {
      flushDiagram();
    }

    // Diagram caption / image label
    if (DIAGRAM_CAPTION_REGEX.test(trimmed)) {
      segments.push({
        id: createSimpleId('seg'),
        kind: 'caption',
        rawText: trimmed,
        pageNumber: pdfPageNumber,
        pdfPageNumber,
        printedPageNumber,
        orderIndex: order++,
        fontNames: line.fontNames,
        sourceBounds: bounds,
        sourceLineIndices: lineIndices,
        sourceItemIndices: itemIndices,
      });
      continue;
    }

    const hasChessMovePattern =
      /\b\d+\.+\s*(?:[KQRBN♔♕♖♗♘a-h]|(?:O-O|0-0)(?:-[O0])?(?=$|[\s+#!?.,;)\]]))/.test(
        trimmed
      );

    // Running page header (top margin line, NEVER swallow lines containing chess moves)
    if (
      line.isInTopMargin &&
      !line.hasInvalidGlyph &&
      !hasChessMovePattern &&
      trimmed.length <= 100
    ) {
      segments.push({
        id: createSimpleId('seg'),
        kind: 'heading',
        rawText: trimmed,
        pageNumber: pdfPageNumber,
        pdfPageNumber,
        printedPageNumber,
        orderIndex: order++,
        fontNames: line.fontNames,
        isRunningHeader: true,
        sourceBounds: bounds,
        sourceLineIndices: lineIndices,
        sourceItemIndices: itemIndices,
        reason: 'Encabezado corrido de página.',
      });
      continue;
    }

    // Large-font chapter or section heading
    const isLargeHeading =
      line.fontSize >= medianFont * 1.18 &&
      trimmed.length <= 110 &&
      !hasChessMovePattern;

    const isKeywordHeading =
      trimmed.length <= 95 &&
      !hasChessMovePattern &&
      (HEADING_KEYWORD_REGEX.test(trimmed) ||
        NUMBERED_HEADING_REGEX.test(trimmed) ||
        LETTERED_SECTION_REGEX.test(trimmed));

    if ((isLargeHeading || isKeywordHeading) && !line.hasInvalidGlyph) {
      segments.push({
        id: createSimpleId('seg'),
        kind: 'heading',
        rawText: trimmed,
        pageNumber: pdfPageNumber,
        pdfPageNumber,
        printedPageNumber,
        orderIndex: order++,
        fontNames: line.fontNames,
        sourceBounds: bounds,
        sourceLineIndices: lineIndices,
        sourceItemIndices: itemIndices,
      });
      continue;
    }

    // Line flagged by PDF font inspection with invalid/missing ToUnicode glyphs
    if (line.hasInvalidGlyph) {
      const unresolved = findUnresolvedGlyphs(trimmed);
      unresolvedGlyphCount += Math.max(1, unresolved.length);
      segments.push({
        id: createSimpleId('seg'),
        kind: 'ambiguous',
        rawText: trimmed,
        pageNumber: pdfPageNumber,
        pdfPageNumber,
        printedPageNumber,
        orderIndex: order++,
        fontNames: line.fontNames,
        hasFigurineFont: line.hasFigurineFont,
        unresolvedGlyphs: unresolved,
        sourceBounds: bounds,
        sourceLineIndices: lineIndices,
        sourceItemIndices: itemIndices,
        reason:
          'Caracteres sin codificación Unicode válida detectados en la fuente del PDF (p. ej. símbolos figurativos). Texto original conservado sin alteraciones para revisión manual.',
      });
      continue;
    }

    // Split regular line into typed blocks (move_sequence, variation, explanatory_text, ambiguous)
    const chunks = splitMixedLineIntoTypedChunks(trimmed, line.hasFigurineFont);
    if (chunks.length === 0) {
      // Defensive: never drop a non-empty line silently
      segments.push({
        id: createSimpleId('seg'),
        kind: 'ambiguous',
        rawText: trimmed,
        pageNumber: pdfPageNumber,
        pdfPageNumber,
        printedPageNumber,
        orderIndex: order++,
        fontNames: line.fontNames,
        hasFigurineFont: line.hasFigurineFont,
        sourceBounds: bounds,
        sourceLineIndices: lineIndices,
        sourceItemIndices: itemIndices,
        reason: 'Línea no clasificada automáticamente; conservada literal para revisión manual.',
      });
      continue;
    }

    for (const ch of chunks) {
      if (ch.kind === 'ambiguous') {
        unresolvedGlyphCount += Math.max(1, ch.unresolvedGlyphs?.length ?? 1);
      }
      segments.push({
        id: createSimpleId('seg'),
        kind: ch.kind,
        rawText: ch.rawText,
        pageNumber: pdfPageNumber,
        pdfPageNumber,
        printedPageNumber,
        orderIndex: order++,
        reason: ch.reason,
        fontNames: line.fontNames,
        hasFigurineFont: line.hasFigurineFont,
        unresolvedGlyphs: ch.unresolvedGlyphs,
        nestingDepth: ch.nestingDepth,
        sourceBounds: bounds,
        sourceLineIndices: lineIndices,
        sourceItemIndices: itemIndices,
      });
    }
  }

  flushDiagram();

  // Losslessness invariant: verify every token from pdfLines exists in segments/marginMarkers
  let missingTokens = findMissingTokensFromLines(pdfLines, segments, marginMarkers);
  let recoveredBlocksCount = 0;
  if (missingTokens.length > 0) {
    segments.push({
      id: createSimpleId('seg'),
      kind: 'ambiguous',
      rawText: missingTokens.join(' '),
      pageNumber: pdfPageNumber,
      pdfPageNumber,
      printedPageNumber,
      orderIndex: order++,
      reason: `Recuperación automática de integridad: estos fragmentos aparecían en el texto extraído pero no figuraban en los bloques reconstruidos (${missingTokens.length}).`,
    });
    recoveredBlocksCount = 1;
    unresolvedGlyphCount += missingTokens.length;
    missingTokens = findMissingTokensFromLines(pdfLines, segments, marginMarkers);
  }

  // OCR warning: NEVER discard real extracted text! Append notice alongside any extracted blocks.
  if (options?.needsOcr) {
    segments.push({
      id: createSimpleId('seg'),
      kind: 'ambiguous',
      rawText:
        pdfLines.length === 0
          ? `Página física PDF ${pdfPageNumber} sin suficiente texto seleccionable.`
          : `Aviso OCR (PDF p. ${pdfPageNumber}): se extrajo poco texto seleccionable en esta página; el texto detectado se ha conservado en los bloques anteriores.`,
      pageNumber: pdfPageNumber,
      pdfPageNumber,
      printedPageNumber,
      orderIndex: order++,
      reason:
        pdfLines.length === 0
          ? 'Página escaneada sin capa de texto seleccionable: requiere OCR antes de extraer contenido.'
          : 'Página por debajo del umbral de caracteres de texto seleccionable: revisar visualmente por si hay contenido gráfico o escaneado adicional.',
    });
  }

  // Also record raster image XObjects if no diagram block was already detected
  if (options?.hasImages && (options.imageCount ?? 0) > 0) {
    const existingDiagrams = segments.filter((s) => s.kind === 'diagram').length;
    if (existingDiagrams === 0) {
      segments.push({
        id: createSimpleId('seg'),
        kind: 'diagram',
        rawText: `Objeto(s) de imagen detectados en la página PDF ${pdfPageNumber}: ${options.imageCount} (posible diagrama gráfico).`,
        pageNumber: pdfPageNumber,
        pdfPageNumber,
        printedPageNumber,
        orderIndex: order++,
        reason: 'Imagen incrustada en el PDF (confirmar visualmente si corresponde a un diagrama).',
      });
    }
  }

  return {
    segments,
    printedPageNumber,
    unresolvedGlyphCount,
    marginMarkers,
    missingTokens,
    recoveredBlocksCount,
  };
}

/**
 * Text-only segmentation fallback (used for EPUB XHTML and manual test chapters).
 * Preserves verbatim raw text and strictly classifies all 7 block types.
 */
export function segmentPageText(
  rawText: string,
  pageNumber: number,
  options?: {
    hasImages?: boolean;
    imageCount?: number;
    embeddedImages?: ExtractedPage['embeddedImages'];
    needsOcr?: boolean;
    printedPageNumber?: string | null;
  }
): ExtractedSegment[] {
  const printedPageNumber = options?.printedPageNumber ?? null;
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  const rawLines = normalized.split('\n');
  const syntheticPdfLines: PdfExtractedLine[] = rawLines
    .map((l) => l.trim())
    .filter(Boolean)
    .map((text, idx, arr) => ({
      text,
      y: (arr.length - idx) * 14,
      xMin: 0,
      xMax: 400,
      fontSize: 10,
      fontNames: [],
      isBold: false,
      isInTopMargin: idx === 0 && STANDALONE_PAGE_NUM_REGEX.test(text),
      isInBottomMargin: idx === arr.length - 1 && STANDALONE_PAGE_NUM_REGEX.test(text),
      hasFigurineFont: UNICODE_FIGURINES.test(text),
      hasInvalidGlyph: /[\uFFFD\uE000-\uF8FF]/.test(text),
      runs: [],
    }));

  const { segments } = segmentPdfLines(syntheticPdfLines, pageNumber, {
    hasImages: options?.hasImages,
    imageCount: options?.imageCount,
    needsOcr: options?.needsOcr,
    medianFontSize: 10,
  });

  // Override printedPageNumber if explicitly supplied by caller
  if (printedPageNumber !== null) {
    for (const seg of segments) {
      seg.printedPageNumber = printedPageNumber;
    }
  }

  // Add embedded EPUB diagram images as explicit diagram blocks
  if (options?.embeddedImages && options.embeddedImages.length > 0) {
    let order = segments.length;
    for (const img of options.embeddedImages) {
      segments.push({
        id: createSimpleId('seg'),
        kind: 'diagram',
        rawText: img.alt || `Imagen / diagrama detectado en página ${pageNumber}`,
        pageNumber,
        pdfPageNumber: pageNumber,
        printedPageNumber: printedPageNumber ?? segments[0]?.printedPageNumber ?? null,
        orderIndex: order++,
        imageDataUrl: img.dataUrl,
        reason: 'Imagen incrustada extraída del EPUB.',
      });
    }
  }

  return segments;
}

/**
 * Computes the 6 core extraction statistics requested for pre-PGN review.
 */
export function computeExtractionStats(pages: ExtractedPage[]): ExtractionStats {
  let explanatoryBlocks = 0;
  let headingBlocks = 0;
  let captionBlocks = 0;
  let moveSequences = 0;
  let variations = 0;
  let diagrams = 0;
  let ambiguousFragments = 0;
  let ocrPendingPages = 0;
  let printedPagesDetected = 0;
  let pagesWithGlyphIssues = 0;

  for (const page of pages) {
    if (page.needsOcr) ocrPendingPages++;
    if (page.printedPageNumber) printedPagesDetected++;
    if ((page.unresolvedGlyphCount ?? 0) > 0) pagesWithGlyphIssues++;

    for (const seg of page.segments) {
      switch (seg.kind) {
        case 'explanatory_text':
          explanatoryBlocks++;
          break;
        case 'heading':
          headingBlocks++;
          break;
        case 'caption':
          captionBlocks++;
          break;
        case 'move_sequence':
          moveSequences++;
          break;
        case 'variation':
          variations++;
          break;
        case 'diagram':
          diagrams++;
          break;
        case 'ambiguous':
          ambiguousFragments++;
          break;
      }
    }
  }

  return {
    pagesProcessed: pages.length,
    textBlocks: explanatoryBlocks + headingBlocks + captionBlocks,
    explanatoryBlocks,
    headingBlocks,
    captionBlocks,
    moveSequences,
    variations,
    diagrams,
    ambiguousFragments,
    ocrPendingPages,
    printedPagesDetected,
    pagesWithGlyphIssues,
  };
}

export interface PendingPgnItem {
  rawText: string;
  pdfPageNumber: number;
  printedPageNumber: string | null;
  reason: string;
}

export interface SiblingChoiceBranch {
  san: string;
  label: string;
  preview: string;
}

export interface SiblingChoicePoint {
  choiceKey: string;
  moveNumber: number;
  turn: 'w' | 'b';
  afterMoveLabel: string;
  selectedSan: string | null;
  branches: SiblingChoiceBranch[];
}

interface RawOffsetToken {
  text: string;
  start: number;
  end: number;
}

interface DraftMoveNode {
  san: string;
  moveNumber: number;
  turn: 'w' | 'b';
  fenBefore: string;
  fenAfter: string;
  suffix: string;
  annotations: string[];
  commentsAfter: Array<{ text: string; pageTag: string }>;
  pageTag: string;
  isFromBookVariation: boolean;
  children: DraftMoveNode[];
}

const STANDALONE_PGN_ANNOTATION_REGEX =
  /^(?:\$\d+|\+=|=\+|±|∓|∞|\+-|-\+|=|□|N|→|↑|⇄|!\?|!!|\?\?|\?!|!|\?)$/;

const PGN_RESULT_REGEX = /^(?:1-0|0-1|1\/2-1\/2|\*)$/;

/**
 * Confirmed complete figurine symbols ONLY (ordered longest-first so "i."
 * matches before "i"). Never applied to prose/explanations and never guessed
 * for any other symbol.
 */
const CONFIRMED_FIGURINE_PREFIXES: ReadonlyArray<{ raw: string; piece: 'N' | 'B' }> = [
  // Knight (N)
  { raw: 'ti)', piece: 'N' },
  { raw: 'ltJ', piece: 'N' },
  { raw: 'l2J', piece: 'N' },
  { raw: 'tiJ', piece: 'N' },
  { raw: 'ttJ', piece: 'N' },
  { raw: '4J', piece: 'N' },
  // Bishop (B)
  { raw: 'i.', piece: 'B' },
  { raw: 'j,', piece: 'B' },
  { raw: 'A', piece: 'B' },
  { raw: 'i', piece: 'B' },
];

const CONFIRMED_FIGURINE_REST_REGEX = /^(?:[a-h]|[1-8])?x?[a-h][1-8][+#!?]*$/;

/**
 * Maps a move token (without its move-number prefix) ONLY if it begins with
 * one of the complete confirmed knight/bishop symbols immediately attached to
 * a square (with or without "x"). Returns null otherwise.
 */
function normalizeConfirmedFigurineMove(token: string): string | null {
  for (const { raw, piece } of CONFIRMED_FIGURINE_PREFIXES) {
    if (!token.startsWith(raw)) continue;
    const rest = token.slice(raw.length);
    if (rest && CONFIRMED_FIGURINE_REST_REGEX.test(rest)) {
      return `${piece}${rest}`;
    }
  }
  return null;
}

function isUnreadableMoveToken(token: string): boolean {
  const stripped = token.replace(/^[([{]+|[)\]}.,;]+$/g, '');
  if (!stripped) return false;
  if (/[\uFFFD\uE000-\uF8FF\x00-\x08\x0B\x0C\x0E-\x1F]/.test(token)) return true;
  if (CORRUPTED_NOTATION_TOKEN_REGEX.test(token)) return true;
  if (CORRUPTED_NOTATION_TOKEN_REGEX.test(stripped)) return true;
  if (isAmbiguousPrefixMove(token)) return true;
  return false;
}

/**
 * Checks whether a token (without move number) has the syntactic shape of a
 * standard English SAN move (used to gate reading "l ." / "l." as "1.").
 */
function looksLikeEnglishSanMove(token: string): boolean {
  const cleaned = token
    .replace(/^[([{]+|[)\]}.,;]+$/g, '')
    .replace(/[+#!?]+$/g, '');
  if (!cleaned) return false;
  if (isUnreadableMoveToken(token)) return false;
  if (/^(?:O-O-O|O-O|0-0-0|0-0)$/i.test(cleaned)) return true;
  return /^(?:[KQRBN])?[a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?$/.test(cleaned);
}

/**
 * Parses a move-number token, including OCR'd "l." / "l..." only when the
 * caller has already confirmed a move token follows it.
 */
function parseMoveNumberPart(
  numStr: string
): { moveNumber: number; turn: 'w' | 'b' } | null {
  const m = numStr.match(/^(\d+)(\.+)$/);
  if (!m) return null;
  const moveNumber = Number.parseInt(m[1], 10);
  if (!Number.isFinite(moveNumber) || moveNumber < 1) return null;
  return { moveNumber, turn: m[2].length >= 2 ? 'b' : 'w' };
}

function tokenizeWithOffsets(input: string): RawOffsetToken[] {
  const out: RawOffsetToken[] = [];
  const re = /\S+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(input)) !== null) {
    out.push({
      text: match[0],
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  return out;
}

function isOcrNoticeSegment(seg: ExtractedSegment): boolean {
  return (
    seg.kind === 'ambiguous' &&
    (seg.rawText.startsWith('Página física PDF ') ||
      seg.rawText.startsWith('Aviso OCR ('))
  );
}

const ALTERNATIVE_FOLLOWING_PROSE_REGEX =
  /^(?:is\s+(?:another\s+(?:possible|playable|good|decent|move\s+order)|a\s+(?:possible|good|playable|common|decent|reasonable|well-known)?\s*(?:alternative|move\s+order)|an?\s+alternative|also\s+(?:possible|playable|good|common|played))|can\s+also\s+be\s+played|represents\s+(?:another|an?\s+alternative|a\s+possible)|es\s+(?:otra|una\s+alternativa|también\s+posible)|también\s+es\s+(?:posible|jugable))/i;

const RETURN_TO_THEORY_PROSE_REGEX =
  /\b(?:let'?s\s+(?:start|begin|continue|return|look|examine)\s+(?:with|at|to)|now\s+let'?s\s+(?:look|examine|start|check)|back\s+to\s+the\s+(?:main|theory|line)|returning\s+to|volvamos\s+a|empecemos\s+con|continuemos\s+con|veamos\s+ahora)\b/i;

const NON_PLAYER_HEADER_WORDS =
  /^(?:chapter|cap[ií]tulo|section|secci[oó]n|part|parte|volume|volumen|main|line|l[ií]nea|opening|apertura|english|inglesa|diagram|diagrama|introduction|introducci[oó]n|conclusion|conclusi[oó]n|summary|resumen|variation|variante|appendix|ap[eé]ndice|index|contents|notes|notas|example|ejemplo|exercise|ejercicio|pdf|page|p[aá]gina|libro|book|white|black|blancas|negras|step|move|moves|table|fig|figure|figura|kingside|queenside|king|queen)$/i;

function isPlayerNameSegment(seg: string): boolean {
  const words = seg.trim().split(/\s+/).filter(Boolean);
  if (words.length < 1 || words.length > 4) return false;
  if (words.some((w) => NON_PLAYER_HEADER_WORDS.test(w.replace(/[.,:;()]/g, '')))) {
    return false;
  }
  return (
    words.every((w) =>
      /^(?:[A-ZÁÉÍÓÚÑÀ-Ÿ][A-Za-zÁÉÍÓÚÑà-ÿ'’-]*|[A-Z]\.|de|del|van|von|la|le|da|di)$/u.test(w)
    ) && /^[A-ZÁÉÍÓÚÑÀ-Ÿ]/u.test(words[words.length - 1])
  );
}

/**
 * Detects a standalone illustrative game header (e.g. "Marin - Bondre",
 * "Marin – Bondre, Bucharest 2008", "Game 1: Marin - Bondre") so its moves
 * are never mixed into the active theoretical opening tree.
 */
function isIllustrativeGameHeader(rawText: string): boolean {
  const trimmed = rawText.trim().replace(/\s+/g, ' ');
  if (!trimmed || trimmed.length > 90) return false;
  if (/\d+\.+\s*(?:[KQRBN♔♕♖♗♘a-h]|O-O|0-0)/.test(trimmed)) return false;
  if (/^\d{1,3}\.\s+[A-Z]/.test(trimmed)) return false;

  if (/^(?:game|partida)\s+\d+(?:\s*[:–—-]\s*.+)?$/i.test(trimmed)) {
    return true;
  }

  const beforeMeta = trimmed
    .replace(/,\s*[^,]{2,40}$/, '')
    .replace(/\s*\([^)]{2,40}\)\s*$/, '');
  const parts = beforeMeta.split(/\s+[–—-]\s+/);
  if (parts.length !== 2) return false;

  return isPlayerNameSegment(parts[0]) && isPlayerNameSegment(parts[1]);
}

function peekFirstExplicitMoveNumber(
  rawText: string
): { moveNumber: number; turn: 'w' | 'b' } | null {
  const tokens = tokenizeWithOffsets(rawText);
  if (tokens.length === 0) return null;
  const t0 = tokens[0].text;
  const standalone = parseMoveNumberPart(t0);
  if (standalone) return standalone;
  const compact = t0.match(/^(\d+\.+)(.+)$/);
  if (compact) return parseMoveNumberPart(compact[1]);
  if (
    (t0 === 'l' && tokens.length > 1 && /^\.+/.test(tokens[1].text)) ||
    /^l\.+/.test(t0)
  ) {
    return {
      moveNumber: 1,
      turn: t0.includes('...') || tokens[1]?.text.startsWith('...') ? 'b' : 'w',
    };
  }
  return null;
}

function canResumeTheoreticalCursor(
  rawText: string,
  cursorPath: DraftMoveNode[],
  startingFen: string
): boolean {
  const firstNum = peekFirstExplicitMoveNumber(rawText);
  if (!firstNum) return false;
  const curFen =
    cursorPath.length > 0 ? cursorPath[cursorPath.length - 1].fenAfter : startingFen;
  const expected = getMoveNumberAndTurn(curFen);
  return firstNum.moveNumber === expected.moveNumber && firstNum.turn === expected.turn;
}

/**
 * Finds or appends a child move under `parentChildren` without duplicating
 * identical SAN moves from the same position.
 */
function upsertChildMove(
  parentChildren: DraftMoveNode[],
  candidate: Omit<DraftMoveNode, 'children' | 'commentsAfter'>
): DraftMoveNode {
  const existing = parentChildren.find((c) => c.san === candidate.san);
  if (existing) {
    if (!candidate.isFromBookVariation) {
      existing.isFromBookVariation = false;
    }
    return existing;
  }
  const node: DraftMoveNode = { ...candidate, commentsAfter: [], children: [] };
  parentChildren.push(node);
  return node;
}

/**
 * Formats a short readable preview of a branch starting at `node`
 * (used in the UI mainline selector buttons).
 */
function buildBranchPreview(node: DraftMoveNode, maxPlies = 8): string {
  const parts: string[] = [];
  let cur: DraftMoveNode | undefined = node;
  let lastWasWhite = false;
  let plies = 0;

  while (cur && plies < maxPlies) {
    if (cur.turn === 'w') {
      parts.push(`${cur.moveNumber}.${cur.san}`);
      lastWasWhite = true;
    } else if (plies === 0 || !lastWasWhite) {
      parts.push(`${cur.moveNumber}...${cur.san}`);
      lastWasWhite = false;
    } else {
      parts.push(cur.san);
      lastWasWhite = false;
    }
    plies++;
    cur = cur.children[0];
  }
  if (cur && plies === maxPlies) {
    parts.push('…');
  }
  return parts.join(' ');
}

function makeChoiceKey(parentFen: string, moveNumber: number, turn: 'w' | 'b'): string {
  return `${normalizeFen(parentFen)}|${moveNumber}${turn}`;
}

/**
 * Splits a move-sequence or variation raw string into validated legal moves
 * attached to a `DraftMoveNode` tree.
 *
 * - Never alters `rawText`.
 * - Never renumbers mismatched moves (e.g. "5.e3 d5" without prior moves stays pending).
 * - When a move has the same `(moveNumber, turn)` as an ancestor on `cursorPath`,
 *   rewinds to that ancestor's parent and creates/enters a sibling branch!
 * - Stops at the first unreadable, unconfirmed, ambiguous, mismatched, or illegal token.
 */
function consumeValidatedMovesIntoTree(
  rawText: string,
  rootChildren: DraftMoveNode[],
  startingFen: string,
  cursorPath: DraftMoveNode[],
  options: {
    requireExplicitNumberFirst: boolean;
    pageTag: string;
    isFromBookVariation: boolean;
    allowBacktrackOnSameMove: boolean;
    lockBranchAtFirstMove?: boolean;
  }
): {
  acceptedCount: number;
  stoppedAtOffset: number | null;
  stopReason: string | null;
  lastAcceptedNode?: DraftMoveNode | null;
} {
  const tokens = tokenizeWithOffsets(rawText);
  let acceptedCount = 0;
  let lastNode: DraftMoveNode | null =
    cursorPath.length > 0 ? cursorPath[cursorPath.length - 1] : null;

  let pendingNum: { moveNumber: number; turn: 'w' | 'b'; startOffset: number } | null = null;
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i];
    let text = tok.text;

    if (text === '(' || text === ')') {
      return {
        acceptedCount,
        stoppedAtOffset: pendingNum ? pendingNum.startOffset : tok.start,
        stopReason: `Delimitador de variante inesperado "${text}".`,
      };
    }

    if (PGN_RESULT_REGEX.test(text)) {
      break;
    }

    const canStartWithMove = (candidate: string) =>
      looksLikeEnglishSanMove(candidate) ||
      normalizeConfirmedFigurineMove(candidate.replace(/[.,;]+$/g, '')) !== null;

    // Rule 2: Read OCR'd "l ." / "l." / "l.c4" / "l .c4" as "1." ONLY when followed by a move
    if (text === 'l' && i + 1 < tokens.length) {
      const next = tokens[i + 1].text;
      const attachedNext = next.match(/^(\.+)(\S+)$/);
      if (attachedNext && canStartWithMove(attachedNext[2])) {
        pendingNum = {
          moveNumber: 1,
          turn: attachedNext[1].length >= 2 ? 'b' : 'w',
          startOffset: tok.start,
        };
        text = attachedNext[2];
        i += 1;
      } else if (/^\.+$/.test(next) && i + 2 < tokens.length && canStartWithMove(tokens[i + 2].text)) {
        pendingNum = {
          moveNumber: 1,
          turn: next.length >= 2 ? 'b' : 'w',
          startOffset: tok.start,
        };
        i += 2;
        text = tokens[i].text;
      } else {
        return {
          acceptedCount,
          stoppedAtOffset: pendingNum ? pendingNum.startOffset : tok.start,
          stopReason: `Símbolo ilegible o no reconocido "${text}".`,
        };
      }
    } else if (/^l\.+$/.test(text) && i + 1 < tokens.length && canStartWithMove(tokens[i + 1].text)) {
      pendingNum = {
        moveNumber: 1,
        turn: text.length >= 3 ? 'b' : 'w',
        startOffset: tok.start,
      };
      i += 1;
      text = tokens[i].text;
    } else {
      const lCompact = text.match(/^(l\.+)(\S+)$/);
      if (lCompact && canStartWithMove(lCompact[2])) {
        pendingNum = {
          moveNumber: 1,
          turn: lCompact[1].length >= 3 ? 'b' : 'w',
          startOffset: tok.start,
        };
        text = lCompact[2];
      }
    }

    // Standalone annotation / NAG glyph attaches to the previous accepted move
    if (STANDALONE_PGN_ANNOTATION_REGEX.test(text) && !pendingNum) {
      if (lastNode && acceptedCount > 0) {
        lastNode.annotations.push(text);
        i++;
        continue;
      }
      return {
        acceptedCount,
        stoppedAtOffset: tok.start,
        stopReason: `Anotación "${text}" sin jugada previa válida.`,
      };
    }

    // Pure ellipsis "..." indicates black to move
    if (text === '...') {
      const curFen =
        cursorPath.length > 0 ? cursorPath[cursorPath.length - 1].fenAfter : startingFen;
      if (pendingNum) {
        pendingNum = { ...pendingNum, turn: 'b' };
      } else {
        const cur = getMoveNumberAndTurn(curFen);
        pendingNum = { moveNumber: cur.moveNumber, turn: 'b', startOffset: tok.start };
      }
      i++;
      continue;
    }

    // Standalone move number token ("1.", "2...", "5.")
    const standaloneNum = parseMoveNumberPart(text);
    if (standaloneNum) {
      if (pendingNum) {
        return {
          acceptedCount,
          stoppedAtOffset: pendingNum.startOffset,
          stopReason: `Número de jugada consecutivo inesperado "${text}".`,
        };
      }
      pendingNum = { ...standaloneNum, startOffset: tok.start };
      i++;
      continue;
    }

    // Compact move number + move ("1.c4", "2...Nc6", "3.ti)c3")
    let inlineMoveToken = text;
    let moveStartOffset = pendingNum ? pendingNum.startOffset : tok.start;
    const compactMatch = text.match(/^(\d+\.+)(.+)$/);
    if (compactMatch) {
      const parsedNum = parseMoveNumberPart(compactMatch[1]);
      if (!parsedNum) {
        return {
          acceptedCount,
          stoppedAtOffset: moveStartOffset,
          stopReason: `Número de jugada inválido en "${text}".`,
        };
      }
      if (pendingNum) {
        return {
          acceptedCount,
          stoppedAtOffset: pendingNum.startOffset,
          stopReason: `Número de jugada duplicado en "${text}".`,
        };
      }
      pendingNum = { ...parsedNum, startOffset: tok.start };
      moveStartOffset = tok.start;
      inlineMoveToken = compactMatch[2];
    }

    // Apply ONLY confirmed complete knight/bishop figurine equivalences (untouched!)
    const strippedInline = inlineMoveToken.replace(/[.,;]+$/g, '');
    const confirmedMove = normalizeConfirmedFigurineMove(strippedInline);

    if (!confirmedMove && (isUnreadableMoveToken(inlineMoveToken) || isUnreadableMoveToken(text))) {
      return {
        acceptedCount,
        stoppedAtOffset: moveStartOffset,
        stopReason: `Símbolo ilegible o ambiguo "${text}"; el resto queda pendiente sin adivinar piezas.`,
      };
    }

    const { cleanSan, nags } = extractSanAndSuffixNags(
      confirmedMove ?? strippedInline
    );
    const normalizedCastling = cleanSan
      .replace(/^0-0-0/, 'O-O-O')
      .replace(/^0-0/, 'O-O');

    if (!looksLikeEnglishSanMove(normalizedCastling)) {
      return {
        acceptedCount,
        stoppedAtOffset: moveStartOffset,
        stopReason: `No se reconoce la jugada "${text}"; el resto queda pendiente.`,
      };
    }

    const cursorFen =
      cursorPath.length > 0 ? cursorPath[cursorPath.length - 1].fenAfter : startingFen;
    const current = getMoveNumberAndTurn(cursorFen);

    let targetPathLen = cursorPath.length;
    let targetParentFen = cursorFen;
    let isSiblingBacktrack = false;

    if (pendingNum) {
      if (pendingNum.moveNumber !== current.moveNumber || pendingNum.turn !== current.turn) {
        // Look backwards on the active cursorPath for an existing node with the same (moveNumber, turn)
        let matchIdx = -1;
        if (options.allowBacktrackOnSameMove) {
          for (let k = cursorPath.length - 1; k >= 0; k--) {
            if (
              cursorPath[k].moveNumber === pendingNum.moveNumber &&
              cursorPath[k].turn === pendingNum.turn
            ) {
              matchIdx = k;
              break;
            }
          }
        }

        if (matchIdx === -1) {
          const expectedLabel = `${current.moveNumber}${current.turn === 'w' ? '.' : '...'}`;
          const gotLabel = `${pendingNum.moveNumber}${pendingNum.turn === 'w' ? '.' : '...'}`;
          return {
            acceptedCount,
            stoppedAtOffset: moveStartOffset,
            stopReason: `Pendiente de ubicar: la jugada "${gotLabel}${cleanSan}" no coincide con la posición actual (${expectedLabel} ${current.turn === 'w' ? 'blancas' : 'negras'}) ni con ninguna variante activa.`,
          };
        }

        // Backtrack to the parent position right BEFORE that ancestor node
        targetPathLen = matchIdx;
        targetParentFen = matchIdx > 0 ? cursorPath[matchIdx - 1].fenAfter : startingFen;
        isSiblingBacktrack = true;
      }
    } else if (acceptedCount === 0 && options.requireExplicitNumberFirst) {
      return {
        acceptedCount,
        stoppedAtOffset: moveStartOffset,
        stopReason: `Pendiente de ubicar: "${text}" no tiene número de jugada que confirme su posición.`,
      };
    }

    // Validate strict legality against targetParentFen using chess.js
    const probeChess = new Chess(targetParentFen);
    let moved = null;
    try {
      moved = probeChess.move(normalizedCastling, { strict: true });
    } catch {
      moved = null;
    }

    if (!moved) {
      const targetPos = getMoveNumberAndTurn(targetParentFen);
      return {
        acceptedCount,
        stoppedAtOffset: moveStartOffset,
        stopReason: `Jugada ilegal en la posición actual (${targetPos.moveNumber}${targetPos.turn === 'w' ? '.' : '...'}): "${text}".`,
      };
    }

    const targetPos = getMoveNumberAndTurn(targetParentFen);
    const suffixStr = nags
      .map((n) => (n === '$1' ? '!' : n === '$2' ? '?' : n === '$3' ? '!!' : n === '$4' ? '??' : n === '$5' ? '!?' : n === '$6' ? '?!' : ` ${n}`))
      .join('');

    if (isSiblingBacktrack) {
      cursorPath.length = targetPathLen;
    }

    const parentChildren =
      cursorPath.length > 0 ? cursorPath[cursorPath.length - 1].children : rootChildren;

    const node = upsertChildMove(parentChildren, {
      san: moved.san,
      moveNumber: targetPos.moveNumber,
      turn: targetPos.turn,
      fenBefore: targetParentFen,
      fenAfter: probeChess.fen(),
      suffix: suffixStr,
      annotations: [],
      pageTag: options.pageTag,
      isFromBookVariation:
        options.isFromBookVariation && (!options.lockBranchAtFirstMove || acceptedCount === 0),
    });

    cursorPath.push(node);
    lastNode = node;
    acceptedCount++;
    pendingNum = null;
    i++;
  }

  if (pendingNum) {
    return {
      acceptedCount,
      stoppedAtOffset: pendingNum.startOffset,
      stopReason: 'Número de jugada sin movimiento válido a continuación.',
    };
  }

  return {
    acceptedCount,
    stoppedAtOffset: null,
    stopReason: null,
    lastAcceptedNode: acceptedCount > 0 ? lastNode : null,
  };
}

/**
 * Parses a balanced parenthetical variation `(...)` from the book and attaches
 * it strictly as a sibling branch under the matching ancestor on `outerPath`
 * WITHOUT moving `outerPath`.
 */
function insertBookVariationIntoTree(
  rawParenText: string,
  rootChildren: DraftMoveNode[],
  startingFen: string,
  outerPath: DraftMoveNode[],
  pageTag: string,
  pdfPageNumber: number,
  printedPageNumber: string | null,
  pendingItems: PendingPgnItem[]
): { attached: boolean; lastAcceptedNode?: DraftMoveNode | null; hasError?: boolean } {
  const trimmed = rawParenText.trim();
  const inner =
    trimmed.startsWith('(') && trimmed.endsWith(')')
      ? trimmed.slice(1, -1).trim()
      : trimmed;

  if (!inner) return { attached: false };

  // Clone outerPath so we never mutate the mainline cursor
  const varPath = [...outerPath];
  const outerLen = outerPath.length;
  let totalAccepted = 0;
  let pos = 0;

  // Peek first move number to verify the variation clearly specifies where it attaches
  const firstTokens = tokenizeWithOffsets(inner);
  let branchNum: { moveNumber: number; turn: 'w' | 'b' } | null = null;
  if (firstTokens.length > 0) {
    const t0 = firstTokens[0].text;
    const standalone = parseMoveNumberPart(t0);
    if (standalone) {
      branchNum = standalone;
    } else {
      const compact = t0.match(/^(\d+\.+)(.+)$/);
      if (compact) {
        branchNum = parseMoveNumberPart(compact[1]);
      } else if (
        (t0 === 'l' && firstTokens.length > 1 && /^\.+/.test(firstTokens[1].text)) ||
        /^l\.+/.test(t0)
      ) {
        branchNum = {
          moveNumber: 1,
          turn: t0.includes('...') || firstTokens[1]?.text.startsWith('...') ? 'b' : 'w',
        };
      }
    }
  }

  if (!branchNum) {
    pendingItems.push({
      rawText: trimmed,
      pdfPageNumber,
      printedPageNumber,
      reason: 'Pendiente de ubicar: la variante no indica número y color de jugada para enlazarla con el árbol.',
    });
    return { attached: false };
  }

  // Must match an ancestor on the active path (or the current cursor position)
  const curFen = varPath.length > 0 ? varPath[varPath.length - 1].fenAfter : startingFen;
  const curPos = getMoveNumberAndTurn(curFen);
  let foundBranch = curPos.moveNumber === branchNum.moveNumber && curPos.turn === branchNum.turn;
  if (!foundBranch) {
    for (let k = varPath.length - 1; k >= 0; k--) {
      if (varPath[k].moveNumber === branchNum.moveNumber && varPath[k].turn === branchNum.turn) {
        foundBranch = true;
        break;
      }
    }
  }
  if (!foundBranch) {
    pendingItems.push({
      rawText: trimmed,
      pdfPageNumber,
      printedPageNumber,
      reason: `Pendiente de ubicar: la variante empieza en ${branchNum.moveNumber}${branchNum.turn === 'w' ? '.' : '...'} y no existe esa posición en la línea actual.`,
    });
    return { attached: false };
  }

  let lastAcceptedNode: DraftMoveNode | null = null;
  let hasError = false;

  while (pos < inner.length) {
    const nextOpen = inner.indexOf('(', pos);
    const segmentEnd = nextOpen === -1 ? inner.length : nextOpen;
    const chunk = inner.slice(pos, segmentEnd).trim();

    if (chunk) {
      const res = consumeValidatedMovesIntoTree(chunk, rootChildren, startingFen, varPath, {
        requireExplicitNumberFirst: totalAccepted === 0,
        pageTag,
        isFromBookVariation: true,
        allowBacktrackOnSameMove: true,
        lockBranchAtFirstMove: true,
      });
      totalAccepted += res.acceptedCount;
      if (res.stoppedAtOffset !== null) {
        hasError = true;
        const chunkOffsetInInner = inner.slice(pos, segmentEnd).indexOf(chunk);
        pendingItems.push({
          rawText: inner.slice(pos + Math.max(0, chunkOffsetInInner) + res.stoppedAtOffset).trim(),
          pdfPageNumber,
          printedPageNumber,
          reason: res.stopReason ?? 'Fragmento de variante pendiente de revisión.',
        });
        break;
      }
      if (res.lastAcceptedNode) {
        lastAcceptedNode = res.lastAcceptedNode;
      }
    }

    if (nextOpen === -1) break;

    // Extract balanced nested sub-variation
    let depth = 0;
    let closeIdx = -1;
    for (let k = nextOpen; k < inner.length; k++) {
      if (inner[k] === '(') depth++;
      else if (inner[k] === ')') {
        depth--;
        if (depth === 0) {
          closeIdx = k;
          break;
        }
      }
    }
    if (closeIdx === -1) {
      hasError = true;
      pendingItems.push({
        rawText: inner.slice(nextOpen).trim(),
        pdfPageNumber,
        printedPageNumber,
        reason: 'Paréntesis de subvariante sin cerrar.',
      });
      break;
    }

    const nestedText = inner.slice(nextOpen, closeIdx + 1);
    const nestedRes = insertBookVariationIntoTree(
      nestedText,
      rootChildren,
      startingFen,
      varPath,
      pageTag,
      pdfPageNumber,
      printedPageNumber,
      pendingItems
    );
    if (nestedRes.hasError) {
      hasError = true;
    } else if (nestedRes.lastAcceptedNode) {
      lastAcceptedNode = nestedRes.lastAcceptedNode;
    }
    pos = closeIdx + 1;
  }

  return {
    attached: totalAccepted > 0 && varPath.length >= Math.min(outerLen, 1),
    lastAcceptedNode,
    hasError,
  };
}

/**
 * Serializes a `DraftMoveNode` tree into standard PGN movetext while
 * collecting every sibling branch point where multiple non-parenthetical
 * alternatives exist and letting `mainlineSelections` decide which one is
 * the main line. Never guesses which alternative is principal.
 */
function serializeDraftTree(
  rootChildren: DraftMoveNode[],
  startingFen: string,
  mainlineSelections: Record<string, string>
): { movetextParts: string[]; siblingChoices: SiblingChoicePoint[] } {
  const parts: string[] = [];
  const siblingChoices: SiblingChoicePoint[] = [];
  let lastPageTag: string | null = null;

  const maybeEmitPageTag = (pageTag: string) => {
    if (pageTag && lastPageTag !== pageTag) {
      parts.push(`{[%page ${pageTag}]}`);
      lastPageTag = pageTag;
    }
  };

  const emitSequence = (
    children: DraftMoveNode[],
    parentNode: DraftMoveNode | null,
    isVariationStart: boolean,
    prevWasWhiteMove: boolean
  ) => {
    let curChildren = children;
    let curParent = parentNode;
    let needBlackNum = isVariationStart || !prevWasWhiteMove;

    while (curChildren.length > 0) {
      const parentFen = curParent ? curParent.fenAfter : startingFen;
      let ordered = [...curChildren];

      // Determine whether this split requires an explicit user choice of mainline
      const nonBookVarCount = curChildren.filter((c) => !c.isFromBookVariation).length;
      const requiresUserChoice = curChildren.length > 1 && nonBookVarCount >= 2;

      if (requiresUserChoice) {
        const ref = curChildren[0];
        const choiceKey = makeChoiceKey(parentFen, ref.moveNumber, ref.turn);
        const requestedSan = mainlineSelections[choiceKey];
        const chosen = requestedSan
          ? curChildren.find((c) => c.san === requestedSan) ?? null
          : null;

        const afterMoveLabel = curParent
          ? `${curParent.moveNumber}${curParent.turn === 'w' ? '.' : '...'}${curParent.san}`
          : 'Posición inicial';

        siblingChoices.push({
          choiceKey,
          moveNumber: ref.moveNumber,
          turn: ref.turn,
          afterMoveLabel,
          selectedSan: chosen ? chosen.san : null,
          branches: curChildren.map((c) => ({
            san: c.san,
            label: `${c.moveNumber}${c.turn === 'w' ? '.' : '...'}${c.san}`,
            preview: buildBranchPreview(c),
          })),
        });

        if (chosen) {
          ordered = [chosen, ...curChildren.filter((c) => c !== chosen)];
        } else {
          // Clearly mark that no sibling has been promoted as the principal line yet
          const labels = curChildren
            .map((c) => `${c.moveNumber}${c.turn === 'w' ? '.' : '...'}${c.san}`)
            .join(' | ');
          parts.push(`{[%choice_pending ${labels}]}`);
        }
      } else if (curChildren.length > 1) {
        // Explicit parenthetical variations from the book stay after the non-variation move
        const mainIdx = curChildren.findIndex((c) => !c.isFromBookVariation);
        if (mainIdx > 0) {
          const mainNode = curChildren[mainIdx];
          ordered = [mainNode, ...curChildren.filter((c) => c !== mainNode)];
        }
      }

      const mainNode = ordered[0];
      const siblings = ordered.slice(1);

      maybeEmitPageTag(mainNode.pageTag);
      const prefix =
        mainNode.turn === 'w'
          ? `${mainNode.moveNumber}.`
          : needBlackNum
            ? `${mainNode.moveNumber}...`
            : '';
      parts.push(`${prefix}${mainNode.san}${mainNode.suffix}`);
      for (const ann of mainNode.annotations) {
        parts.push(ann);
      }
      for (const cm of mainNode.commentsAfter) {
        const cleanText = cm.text.replace(/\s+/g, ' ').trim();
        if (cleanText) {
          parts.push(cm.pageTag ? `{[%page ${cm.pageTag}] ${cleanText}}` : `{${cleanText}}`);
        }
      }

      // Emit sibling alternatives as standard RAV variations immediately after the move
      const savedPageTag = lastPageTag;
      for (const sib of siblings) {
        parts.push('(');
        const sibPartsStart = parts.length;
        // Temporarily emit inside variation starting with explicit move number/color
        lastPageTag = savedPageTag;
        emitVariationBranch(sib);
        // Merge opening paren cleanly onto first token inside
        if (parts.length > sibPartsStart) {
          const openIdx = sibPartsStart - 1;
          parts[sibPartsStart] = `(${parts[sibPartsStart]}`;
          parts.splice(openIdx, 1);
          parts[parts.length - 1] = `${parts[parts.length - 1]})`;
        } else {
          parts.pop();
        }
      }
      lastPageTag = savedPageTag;

      const wasWhite = mainNode.turn === 'w';
      needBlackNum = !wasWhite || siblings.length > 0 || mainNode.commentsAfter.length > 0;
      curParent = mainNode;
      curChildren = mainNode.children;
    }
  };

  const emitVariationBranch = (startNode: DraftMoveNode) => {
    maybeEmitPageTag(startNode.pageTag);
    const prefix =
      startNode.turn === 'w'
        ? `${startNode.moveNumber}.`
        : `${startNode.moveNumber}...`;
    parts.push(`${prefix}${startNode.san}${startNode.suffix}`);
    for (const ann of startNode.annotations) {
      parts.push(ann);
    }
    for (const cm of startNode.commentsAfter) {
      const cleanText = cm.text.replace(/\s+/g, ' ').trim();
      if (cleanText) {
        parts.push(cm.pageTag ? `{[%page ${cm.pageTag}] ${cleanText}}` : `{${cleanText}}`);
      }
    }
    if (startNode.children.length > 0) {
      emitSequence(
        startNode.children,
        startNode,
        startNode.commentsAfter.length > 0 && startNode.turn === 'w',
        startNode.turn === 'w'
      );
    }
  };

  emitSequence(rootChildren, null, true, false);
  return { movetextParts: parts, siblingChoices };
}

/**
 * Builds a draft PGN strictly from validated legal moves whose move number
 * and color match the exact board position (or create a sibling branch when
 * the same move number and color already exist on the active path).
 *
 * CRITICAL GUARANTEES:
 * - Never chains detached loose moves or renumbers mismatched moves (e.g. "5.e3 d5"
 *   without prior moves stays pending, never becomes "1.e3 d5").
 * - Reads OCR'd "l ." / "l." as "1." only when followed by a move, while always
 *   preserving the original extracted text verbatim.
 * - Creates sibling branches when duplicate (moveNumber, turn) moves appear
 *   (e.g. 5.e3, 5.a3, 5.Nf3 after 4...Bc5) and hangs subsequent moves under the
 *   correct branch.
 * - Never decides which sibling branch is principal just because it came first;
 *   returns `siblingChoices` so the user can choose explicitly with a button.
 * - Does NOT put general explanatory text, headings, running headers, diagrams,
 *   or captions inside PGN comments.
 */
export function convertChapterToPgn(
  chapter: Pick<
    ChapterRecord,
    'number' | 'title' | 'startPage' | 'endPage' | 'sourceFormat' | 'sourceFileName' | 'pages'
  > & { mainlineSelections?: Record<string, string> },
  book: BookSource,
  options?: { mainlineSelections?: Record<string, string> }
): {
  pgn: string;
  extractedMovesCount: number;
  unparsedItemsCount: number;
  detectedDiagrams: number;
  ocrPendingPagesCount: number;
  canGenerateDefinitivePgn: boolean;
  pendingItems: PendingPgnItem[];
  siblingChoices: SiblingChoicePoint[];
  commentStats: {
    totalExplanatoryBlocks: number;
    associatedExplanatoryBlocks: number;
    pendingExplanatoryBlocks: number;
  };
} {
  const stats = computeExtractionStats(chapter.pages);
  const firstPrinted = chapter.pages.find((p) => p.printedPageNumber)?.printedPageNumber ?? null;
  const lastPrinted =
    [...chapter.pages].reverse().find((p) => p.printedPageNumber)?.printedPageNumber ?? null;

  const pdfRange =
    chapter.startPage === chapter.endPage
      ? `PDF p. ${chapter.startPage}`
      : `PDF pp. ${chapter.startPage}–${chapter.endPage}`;

  const printedRange =
    firstPrinted && lastPrinted
      ? firstPrinted === lastPrinted
        ? `p. ${firstPrinted}`
        : `pp. ${firstPrinted}–${lastPrinted}`
      : pdfRange;

  const escapeHeader = (val: string) => val.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

  const headers: string[] = [
    `[Event "${escapeHeader(`${chapter.number}: ${chapter.title}`)}"]`,
    `[Book "${escapeHeader(book.title)}"]`,
    `[Volume "${escapeHeader(book.volume)}"]`,
    `[Author "${escapeHeader(book.author)}"]`,
    `[Chapter "${escapeHeader(`${chapter.number} — ${chapter.title}`)}"]`,
    `[Page "${escapeHeader(printedRange)}"]`,
    `[PdfPages "${escapeHeader(pdfRange)}"]`,
  ];
  if (firstPrinted && lastPrinted) {
    headers.push(
      `[PrintedPages "${escapeHeader(firstPrinted === lastPrinted ? firstPrinted : `${firstPrinted}–${lastPrinted}`)}"]`
    );
  }
  headers.push(`[SourceFormat "${escapeHeader(chapter.sourceFormat)}"]`);
  if (chapter.sourceFileName) {
    headers.push(`[SourceFile "${escapeHeader(chapter.sourceFileName)}"]`);
  }

  let foundFen: string | undefined;
  let seenMoves = false;
  for (const page of chapter.pages) {
    for (const seg of page.segments) {
      if (seg.kind === 'move_sequence') seenMoves = true;
      if (!seenMoves && seg.kind === 'diagram' && seg.fenCandidate && !foundFen) {
        foundFen = seg.fenCandidate;
      }
    }
  }
  if (foundFen) {
    headers.push('[SetUp "1"]');
    headers.push(`[FEN "${escapeHeader(foundFen)}"]`);
  }

  headers.push('[Result "*"]');

  let startingFen = STANDARD_STARTING_FEN;
  if (foundFen) {
    try {
      new Chess(foundFen);
      startingFen = foundFen;
    } catch {
      startingFen = STANDARD_STARTING_FEN;
    }
  }

  const rootChildren: DraftMoveNode[] = [];
  const cursorPath: DraftMoveNode[] = [];
  const pendingItems: PendingPgnItem[] = [];
  let lastVariationAttached = false;
  let lastVariationPage: number | null = null;
  let lastVariationLineIndices: number[] | undefined;

  let lastCommentTarget: DraftMoveNode | null = null;
  let lastCommentGroupOpen = false;
  let totalExplanatoryBlocks = 0;
  let associatedExplanatoryBlocks = 0;
  let pendingExplanatoryBlocks = 0;

  let activeIllustrativeGame: {
    title: string;
    pdfPageNumber: number;
    seenMoves: boolean;
    sawResult: boolean;
  } | null = null;
  let lastProseBeforeMove = '';

  const flatEntries: Array<{
    seg: ExtractedSegment;
    pdfPageNumber: number;
    printedPageNumber: string | null;
    pageTagVal: string;
  }> = [];

  for (const page of chapter.pages) {
    const pageTagVal = page.printedPageNumber
      ? `Libro p. ${page.printedPageNumber} (PDF p. ${page.pdfPageNumber})`
      : `PDF p. ${page.pdfPageNumber}`;
    for (const seg of page.segments) {
      flatEntries.push({
        seg,
        pdfPageNumber: page.pdfPageNumber,
        printedPageNumber: page.printedPageNumber,
        pageTagVal,
      });
    }
  }

  const peekFollowingExplanatoryText = (fromIdx: number): string => {
    const parts: string[] = [];
    for (let k = fromIdx + 1; k < flatEntries.length && parts.length < 2; k++) {
      const nextSeg = flatEntries[k].seg;
      if (nextSeg.kind !== 'explanatory_text') break;
      const t = nextSeg.rawText.trim();
      if (t) parts.push(t);
    }
    return parts.join(' ').trim();
  };

  for (let idx = 0; idx < flatEntries.length; idx++) {
    const { seg, pdfPageNumber, printedPageNumber, pageTagVal } = flatEntries[idx];

    // Never let a running header exit an illustrative game or disturb prose context
    if (seg.kind === 'heading' && seg.isRunningHeader) {
      lastVariationAttached = false;
      lastCommentGroupOpen = false;
      continue;
    }

    // Detect start of a separate illustrative game (e.g. "Marin - Bondre")
    if (
      (seg.kind === 'heading' || seg.kind === 'explanatory_text') &&
      isIllustrativeGameHeader(seg.rawText)
    ) {
      if (seg.kind === 'explanatory_text') {
        totalExplanatoryBlocks++;
        pendingExplanatoryBlocks++;
        pendingItems.push({
          rawText: seg.rawText,
          pdfPageNumber,
          printedPageNumber,
          reason: `Ejemplo/partida aparte («${seg.rawText.trim()}»): texto conservado sin mezclar con la línea teórica.`,
        });
      }
      activeIllustrativeGame = {
        title: seg.rawText.trim(),
        pdfPageNumber,
        seenMoves: false,
        sawResult: false,
      };
      lastProseBeforeMove = '';
      lastVariationAttached = false;
      lastCommentGroupOpen = false;
      continue;
    }

    // A non-running section heading (that is not another game header) closes the illustrative game
    if (seg.kind === 'heading' && activeIllustrativeGame) {
      activeIllustrativeGame = null;
      lastProseBeforeMove = '';
      lastVariationAttached = false;
      lastCommentGroupOpen = false;
      continue;
    }

    if (seg.kind === 'explanatory_text') {
      totalExplanatoryBlocks++;
      const trimmedProse = seg.rawText.trim();

      if (activeIllustrativeGame) {
        if (
          activeIllustrativeGame.seenMoves &&
          /^(?:1\s*[-–—]{1,2}\s*0|0\s*[-–—]{1,2}\s*1|1\/2\s*[-–—]{1,2}\s*1\/2)\.?$/.test(
            trimmedProse
          )
        ) {
          activeIllustrativeGame.sawResult = true;
        }
        pendingExplanatoryBlocks++;
        pendingItems.push({
          rawText: seg.rawText,
          pdfPageNumber,
          printedPageNumber,
          reason: `Ejemplo/partida aparte («${activeIllustrativeGame.title}»): texto conservado sin mezclar con la línea teórica.`,
        });
        lastProseBeforeMove = lastProseBeforeMove
          ? `${lastProseBeforeMove} ${trimmedProse}`
          : trimmedProse;
        lastVariationAttached = false;
        lastCommentGroupOpen = false;
        continue;
      }

      if (/[{}]/.test(trimmedProse)) {
        pendingExplanatoryBlocks++;
        pendingItems.push({
          rawText: seg.rawText,
          pdfPageNumber,
          printedPageNumber,
          reason:
            'Pendiente de ubicar: contiene llaves «{» o «}» incompatibles con un comentario PGN literal; conservado sin modificar texto.',
        });
        lastProseBeforeMove = lastProseBeforeMove
          ? `${lastProseBeforeMove} ${trimmedProse}`
          : trimmedProse;
        lastVariationAttached = false;
        lastCommentGroupOpen = false;
        continue;
      }

      if (lastCommentTarget && trimmedProse) {
        const prevComment =
          lastCommentTarget.commentsAfter[lastCommentTarget.commentsAfter.length - 1];
        if (lastCommentGroupOpen && prevComment && prevComment.pageTag === pageTagVal) {
          prevComment.text = `${prevComment.text} ${trimmedProse}`;
        } else {
          lastCommentTarget.commentsAfter.push({
            text: trimmedProse,
            pageTag: pageTagVal,
          });
        }
        associatedExplanatoryBlocks++;
        lastCommentGroupOpen = true;
      } else {
        pendingExplanatoryBlocks++;
        pendingItems.push({
          rawText: seg.rawText,
          pdfPageNumber,
          printedPageNumber,
          reason:
            'Pendiente de ubicar: no hay una jugada previa inequívoca a la que asociar esta explicación.',
        });
        lastCommentGroupOpen = false;
      }

      lastProseBeforeMove = lastProseBeforeMove
        ? `${lastProseBeforeMove} ${trimmedProse}`
        : trimmedProse;
      lastVariationAttached = false;
      continue;
    }

    // Keep illustrative game moves/variations strictly separated from the theoretical tree
    if (
      activeIllustrativeGame &&
      (seg.kind === 'move_sequence' || seg.kind === 'variation' || seg.kind === 'ambiguous')
    ) {
      const canResume =
        seg.kind === 'move_sequence' &&
        (RETURN_TO_THEORY_PROSE_REGEX.test(lastProseBeforeMove) ||
          activeIllustrativeGame.sawResult) &&
        canResumeTheoreticalCursor(seg.rawText, cursorPath, startingFen);

      if (canResume) {
        activeIllustrativeGame = null;
      } else {
        if (isOcrNoticeSegment(seg)) {
          pendingItems.push({
            rawText: seg.rawText,
            pdfPageNumber,
            printedPageNumber,
            reason: seg.reason ?? 'Aviso OCR pendiente de revisión.',
          });
        } else {
          if (
            seg.kind === 'move_sequence' &&
            !/^(?:1[-–—]{1,2}0|0[-–—]{1,2}1|1\/2[-–—]{1,2}1\/2|\*)$/.test(seg.rawText.trim())
          ) {
            activeIllustrativeGame.seenMoves = true;
          }
          if (
            activeIllustrativeGame.seenMoves &&
            /\b(?:1\s*[-–—]{1,2}\s*0|0\s*[-–—]{1,2}\s*1|1\/2\s*[-–—]{1,2}\s*1\/2)\b/.test(
              seg.rawText
            )
          ) {
            activeIllustrativeGame.sawResult = true;
          }
          pendingItems.push({
            rawText: seg.rawText,
            pdfPageNumber,
            printedPageNumber,
            reason: `Ejemplo/partida aparte («${activeIllustrativeGame.title}»): no se mezcla con la línea teórica.`,
          });
        }
        lastProseBeforeMove = '';
        lastVariationAttached = false;
        lastCommentGroupOpen = false;
        continue;
      }
    }

    if (seg.kind === 'variation') {
      const varRes = insertBookVariationIntoTree(
        seg.rawText,
        rootChildren,
        startingFen,
        cursorPath,
        pageTagVal,
        pdfPageNumber,
        printedPageNumber,
        pendingItems
      );
      lastVariationAttached = varRes.attached;
      lastVariationPage = pdfPageNumber;
      lastVariationLineIndices = seg.sourceLineIndices;
      lastCommentTarget =
        !varRes.hasError && varRes.lastAcceptedNode ? varRes.lastAcceptedNode : null;
      lastCommentGroupOpen = false;
      lastProseBeforeMove = '';
      continue;
    }

    if (seg.kind === 'move_sequence' || seg.kind === 'ambiguous') {
      if (isOcrNoticeSegment(seg)) {
        pendingItems.push({
          rawText: seg.rawText,
          pdfPageNumber,
          printedPageNumber,
          reason: seg.reason ?? 'Aviso OCR pendiente de revisión.',
        });
        lastVariationAttached = false;
        lastCommentTarget = null;
        lastCommentGroupOpen = false;
        lastProseBeforeMove = '';
        continue;
      }

      const followingProse =
        seg.kind === 'move_sequence' ? peekFollowingExplanatoryText(idx) : '';
      const isProseAlternative =
        seg.kind === 'move_sequence' &&
        cursorPath.length > 0 &&
        ALTERNATIVE_FOLLOWING_PROSE_REGEX.test(followingProse);

      if (isProseAlternative) {
        const firstNum = peekFirstExplicitMoveNumber(seg.rawText);
        const curFen = cursorPath[cursorPath.length - 1].fenAfter;
        const curPos = getMoveNumberAndTurn(curFen);
        const matchesActivePath =
          firstNum !== null &&
          ((firstNum.moveNumber === curPos.moveNumber && firstNum.turn === curPos.turn) ||
            cursorPath.some(
              (n) => n.moveNumber === firstNum.moveNumber && n.turn === firstNum.turn
            ));

        if (matchesActivePath) {
          // Insert as a side alternative WITHOUT moving the outer mainline cursor
          const varPath = [...cursorPath];
          const res = consumeValidatedMovesIntoTree(
            seg.rawText,
            rootChildren,
            startingFen,
            varPath,
            {
              requireExplicitNumberFirst: true,
              pageTag: pageTagVal,
              isFromBookVariation: true,
              allowBacktrackOnSameMove: true,
              lockBranchAtFirstMove: true,
            }
          );

          if (res.stoppedAtOffset !== null) {
            const remainder = seg.rawText.slice(res.stoppedAtOffset).trim();
            pendingItems.push({
              rawText: remainder || seg.rawText,
              pdfPageNumber,
              printedPageNumber,
              reason:
                res.stopReason ??
                seg.reason ??
                'Fragmento de alternativa pendiente de ubicar o revisar.',
            });
            lastCommentTarget = null;
          } else {
            lastCommentTarget = res.lastAcceptedNode ?? null;
          }

          lastVariationAttached = false;
          lastCommentGroupOpen = false;
          lastProseBeforeMove = '';
          continue;
        }
      }

      const isInlineAfterVariation =
        seg.kind === 'move_sequence' &&
        lastVariationAttached &&
        lastVariationPage === pdfPageNumber &&
        (!seg.sourceLineIndices ||
          !lastVariationLineIndices ||
          seg.sourceLineIndices.some((li) => lastVariationLineIndices!.includes(li)));

      const res = consumeValidatedMovesIntoTree(
        seg.rawText,
        rootChildren,
        startingFen,
        cursorPath,
        {
          requireExplicitNumberFirst: !isInlineAfterVariation,
          pageTag: pageTagVal,
          isFromBookVariation: false,
          allowBacktrackOnSameMove: true,
        }
      );

      if (res.stoppedAtOffset !== null) {
        const remainder = seg.rawText.slice(res.stoppedAtOffset).trim();
        pendingItems.push({
          rawText: remainder || seg.rawText,
          pdfPageNumber,
          printedPageNumber,
          reason:
            res.stopReason ??
            seg.reason ??
            'Fragmento pendiente de ubicar o revisar.',
        });
        lastCommentTarget = null;
      } else {
        lastCommentTarget = res.lastAcceptedNode ?? null;
      }

      lastVariationAttached = false;
      lastCommentGroupOpen = false;
      lastProseBeforeMove = '';
      continue;
    }

    // Headings, diagrams, captions do not enter PGN movetext
    // and keep the current cursorPath/comment target intact for the next line.
    lastProseBeforeMove = '';
    lastVariationAttached = false;
    lastCommentGroupOpen = false;
  }

  const mainlineSelections =
    options?.mainlineSelections ?? chapter.mainlineSelections ?? {};
  const { movetextParts, siblingChoices } = serializeDraftTree(
    rootChildren,
    startingFen,
    mainlineSelections
  );

  const bodyParts = [...movetextParts, '*'];
  const pgn = `${headers.join('\n')}\n\n${bodyParts.join(' ')}\n`;

  const parsedCheck = parsePgnText(pgn, {
    sourceId: book.id,
    defaultChapter: `${chapter.number} — ${chapter.title}`,
    defaultPage: printedRange,
  });

  const unparsedItemsCount = pendingItems.length;
  const hasUndecidedMainline = siblingChoices.some((c) => c.selectedSan === null);

  const canGenerateDefinitivePgn =
    stats.ambiguousFragments === 0 &&
    unparsedItemsCount === 0 &&
    !hasUndecidedMainline &&
    stats.ocrPendingPages === 0 &&
    !parsedCheck.integrityReport.needsReview &&
    parsedCheck.totalMoves > 0;

  return {
    pgn,
    extractedMovesCount: parsedCheck.totalMoves,
    unparsedItemsCount,
    detectedDiagrams: stats.diagrams,
    ocrPendingPagesCount: stats.ocrPendingPages,
    canGenerateDefinitivePgn,
    pendingItems,
    siblingChoices,
    commentStats: {
      totalExplanatoryBlocks,
      associatedExplanatoryBlocks,
      pendingExplanatoryBlocks,
    },
  };
}

/**
 * Validates a chapter strictly. Never marks a chapter as 'verified' if ANY
 * ambiguous fragment, OCR page, glyph error, or PGN error/warning remains.
 */
export function validateChapterRecord(
  chapter: ChapterRecord,
  book: BookSource
): {
  report: IntegrityReport;
  status: ChapterRecord['status'];
  extractedMovesCount: number;
} {
  const stats = computeExtractionStats(chapter.pages);
  const firstPrinted = chapter.pages.find((p) => p.printedPageNumber)?.printedPageNumber ?? null;
  const lastPrinted =
    [...chapter.pages].reverse().find((p) => p.printedPageNumber)?.printedPageNumber ?? null;
  const pageRange =
    firstPrinted && lastPrinted
      ? firstPrinted === lastPrinted
        ? `p. ${firstPrinted}`
        : `pp. ${firstPrinted}–${lastPrinted}`
      : `PDF pp. ${chapter.startPage}–${chapter.endPage}`;

  const parsed = parsePgnText(chapter.convertedPgn, {
    sourceId: book.id,
    defaultChapter: `${chapter.number} — ${chapter.title}`,
    defaultPage: pageRange,
  });

  const report = parsed.integrityReport;
  const hasBlockers =
    report.needsReview ||
    stats.ambiguousFragments > 0 ||
    stats.ocrPendingPages > 0 ||
    chapter.unparsedItemsCount > 0 ||
    chapter.ocrPendingPagesCount > 0 ||
    report.totalMoves === 0;

  return {
    report: {
      ...report,
      needsReview: hasBlockers,
      status: hasBlockers ? 'pending_review' : 'verified',
    },
    status: hasBlockers ? 'pending_review' : 'verified',
    extractedMovesCount: report.totalMoves,
  };
}

/**
 * Clearly labeled TECHNICAL TEST CHAPTER (NOT attributed to Mihail Marin)
 * demonstrating ALL 7 typed blocks, dual PDF vs printed book page numbering,
 * diagram coordinate separation, running header separation, and a simulated
 * corrupted glyph (`f3` / `ti)c6`) flagged for manual review without guessing.
 */
export function createSampleChapterPages(): {
  title: string;
  number: string;
  pages: ExtractedPage[];
} {
  const p1Lines: PdfExtractedLine[] = [
    {
      text: 'Chapter 1 — Technical Sample   12',
      y: 760,
      xMin: 40,
      xMax: 520,
      fontSize: 9,
      fontNames: ['Helvetica'],
      isBold: false,
      isInTopMargin: true,
      isInBottomMargin: false,
      hasFigurineFont: false,
      hasInvalidGlyph: false,
      runs: [],
    },
    {
      text: 'Capítulo de prueba: Revisión previa a PGN',
      y: 700,
      xMin: 40,
      xMax: 420,
      fontSize: 16,
      fontNames: ['Times-Bold'],
      isBold: true,
      isInTopMargin: false,
      isInBottomMargin: false,
      hasFigurineFont: false,
      hasInvalidGlyph: false,
      runs: [],
    },
    {
      text: 'Este texto explicativo general no debe introducirse dentro de los comentarios PGN de las jugadas.',
      y: 660,
      xMin: 40,
      xMax: 500,
      fontSize: 10,
      fontNames: ['Times-Roman'],
      isBold: false,
      isInTopMargin: false,
      isInBottomMargin: false,
      hasFigurineFont: false,
      hasInvalidGlyph: false,
      runs: [],
    },
    {
      text: '1. c4 e5 2. Nc3 Nf6 (2... Nc6 3. g3 g6 4. Bg2 Bg7) 3. Nf3 Nc6',
      y: 620,
      xMin: 40,
      xMax: 460,
      fontSize: 10,
      fontNames: ['Times-Bold'],
      isBold: true,
      isInTopMargin: false,
      isInBottomMargin: false,
      hasFigurineFont: false,
      hasInvalidGlyph: false,
      runs: [],
    },
    {
      text: '8',
      y: 560,
      xMin: 40,
      xMax: 50,
      fontSize: 8,
      fontNames: ['Helvetica'],
      isBold: false,
      isInTopMargin: false,
      isInBottomMargin: false,
      hasFigurineFont: false,
      hasInvalidGlyph: false,
      runs: [],
    },
    {
      text: 'a b c d e f g h',
      y: 440,
      xMin: 55,
      xMax: 210,
      fontSize: 8,
      fontNames: ['Helvetica'],
      isBold: false,
      isInTopMargin: false,
      isInBottomMargin: false,
      hasFigurineFont: false,
      hasInvalidGlyph: false,
      runs: [],
    },
    {
      text: 'Diagrama 1: Ejemplo de pie de diagrama separado del texto.',
      y: 420,
      xMin: 40,
      xMax: 350,
      fontSize: 9,
      fontNames: ['Times-Italic'],
      isBold: false,
      isInTopMargin: false,
      isInBottomMargin: false,
      hasFigurineFont: false,
      hasInvalidGlyph: false,
      runs: [],
    },
  ];

  const p2Lines: PdfExtractedLine[] = [
    {
      text: '13   Technical Sample',
      y: 760,
      xMin: 40,
      xMax: 520,
      fontSize: 9,
      fontNames: ['Helvetica'],
      isBold: false,
      isInTopMargin: true,
      isInBottomMargin: false,
      hasFigurineFont: false,
      hasInvalidGlyph: false,
      runs: [],
    },
    {
      text: '4. g3 Bb4 5. Bg2 (5. Nd5 e4 6. Nxb4 Nxb4) O-O',
      y: 700,
      xMin: 40,
      xMax: 440,
      fontSize: 10,
      fontNames: ['Times-Bold'],
      isBold: true,
      isInTopMargin: false,
      isInBottomMargin: false,
      hasFigurineFont: false,
      hasInvalidGlyph: false,
      runs: [],
    },
    {
      text: '6. O-O ti)c6 7. f3 Ag2',
      y: 660,
      xMin: 40,
      xMax: 240,
      fontSize: 10,
      fontNames: ['CustomFigurine'],
      isBold: false,
      isInTopMargin: false,
      isInBottomMargin: false,
      hasFigurineFont: true,
      hasInvalidGlyph: true,
      runs: [],
    },
  ];

  const r1 = segmentPdfLines(p1Lines, 1, { medianFontSize: 10 });
  const r2 = segmentPdfLines(p2Lines, 2, { medianFontSize: 10 });

  const p1: ExtractedPage = {
    pageNumber: 1,
    pdfPageNumber: 1,
    printedPageNumber: r1.printedPageNumber,
    rawText: p1Lines.map((l) => l.text).join('\n'),
    charCount: p1Lines.map((l) => l.text).join('').length,
    hasImages: false,
    imageCount: 0,
    needsOcr: false,
    title: 'PDF p. 1 · Libro p. 12',
    unresolvedGlyphCount: r1.unresolvedGlyphCount,
    medianFontSize: 10,
    segments: r1.segments,
  };

  const p2: ExtractedPage = {
    pageNumber: 2,
    pdfPageNumber: 2,
    printedPageNumber: r2.printedPageNumber,
    rawText: p2Lines.map((l) => l.text).join('\n'),
    charCount: p2Lines.map((l) => l.text).join('').length,
    hasImages: false,
    imageCount: 0,
    needsOcr: false,
    title: 'PDF p. 2 · Libro p. 13',
    unresolvedGlyphCount: r2.unresolvedGlyphCount,
    medianFontSize: 10,
    segments: r2.segments,
  };

  return {
    number: 'Prueba 01',
    title: 'Capítulo técnico de demostración (no es texto de Marin)',
    pages: [p1, p2],
  };
}
