import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  buildIntegrityReport,
  exportLineToPgn,
  parsePgnText,
  validateLineTree,
} from '../pgnParser.ts';
import { buildDatabaseIndex, queryPosition } from '../databaseIndex.ts';
import { normalizeFen } from '../chessUtils.ts';
import { DEMO_TEST_PGN } from '../../data/demoPgn.ts';
import {
  computeExtractionStats,
  convertChapterToPgn,
  createSampleChapterPages,
  findUnresolvedGlyphs,
  segmentPageText,
  segmentPdfLines,
  validateChapterRecord,
} from '../chapterExtractor.ts';
import { reconstructPdfLinesFromRawItems } from '../pdfLineReconstructor.ts';
import type {
  BookSource,
  ChapterRecord,
  ImportedLine,
  PdfExtractedLine,
  VariationNode,
} from '../../types/database.ts';

interface TestResult {
  name: string;
  passed: boolean;
  error?: string;
}

const results: TestResult[] = [];

function test(name: string, fn: () => void) {
  try {
    fn();
    results.push({ name, passed: true });
  } catch (err) {
    results.push({
      name,
      passed: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function collectAllNodes(line: ImportedLine): VariationNode[] {
  const out: VariationNode[] = [];
  const walk = (nodes: VariationNode[]) => {
    for (const n of nodes) {
      out.push(n);
      walk(n.children);
    }
  };
  walk(line.rootNodes);
  return out;
}

function collectAllCommentTexts(line: ImportedLine): string[] {
  const out: string[] = [...line.rootComments];
  for (const n of collectAllNodes(line)) {
    out.push(...n.commentBefore, ...n.commentAfter);
  }
  return out;
}

function assertUniqueNodes(line: ImportedLine) {
  const validation = validateLineTree(line, 0);
  assert.equal(validation.duplicateNodes, 0, 'No debe haber nodos duplicados');
  assert.equal(validation.brokenParents, 0, 'No debe haber parentId rotos');
  assert.equal(validation.fenMismatches, 0, 'No debe haber FEN previos inconsistentes');
  const nodes = collectAllNodes(line);
  assert.equal(
    validation.nodeCount,
    nodes.length,
    'El conteo de nodos del validador debe coincidir con el árbol'
  );
  assert.equal(
    nodes.length,
    line.stats.totalMoves,
    'totalMoves debe coincidir exactamente con el número de nodos en el árbol'
  );
}

function assertRoundTrip(pgn: string, label: string) {
  const orig = parsePgnText(pgn, { sourceId: 'test-src' });
  assert.equal(
    orig.integrityReport.needsReview,
    false,
    `${label}: parse inicial debe ser válido (${JSON.stringify(orig.integrityReport.issues)})`
  );

  for (let i = 0; i < orig.lines.length; i++) {
    const line = orig.lines[i];
    assertUniqueNodes(line);
    const exported = exportLineToPgn(line, 'Libro de prueba');
    const reimported = parsePgnText(exported, { sourceId: 'test-src' });
    assert.equal(
      reimported.integrityReport.needsReview,
      false,
      `${label}[${i}]: reimportación debe ser válida (${JSON.stringify(reimported.integrityReport.issues)})`
    );
    assert.equal(reimported.lines.length, 1, `${label}[${i}]: debe producir 1 partida`);

    const rLine = reimported.lines[0];
    assertUniqueNodes(rLine);

    assert.equal(
      rLine.stats.totalMoves,
      line.stats.totalMoves,
      `${label}[${i}]: totalMoves distinto tras exportar/importar`
    );
    assert.equal(
      rLine.stats.totalVariations,
      line.stats.totalVariations,
      `${label}[${i}]: totalVariations distinto tras exportar/importar`
    );
    assert.equal(
      rLine.stats.maxDepth,
      line.stats.maxDepth,
      `${label}[${i}]: maxDepth distinto tras exportar/importar`
    );
    assert.equal(
      rLine.stats.totalComments,
      line.stats.totalComments,
      `${label}[${i}]: totalComments distinto tras exportar/importar`
    );
    assert.equal(
      rLine.stats.totalNags,
      line.stats.totalNags,
      `${label}[${i}]: totalNags distinto tras exportar/importar`
    );
    assert.equal(
      rLine.startingFen,
      line.startingFen,
      `${label}[${i}]: startingFen distinto tras exportar/importar`
    );
    assert.equal(
      rLine.result,
      line.result,
      `${label}[${i}]: result distinto tras exportar/importar`
    );

    // Every original header key (except ones explicitly overridden like Book/Event fallback) must persist
    for (const [k, v] of Object.entries(line.headers)) {
      assert.equal(
        rLine.headers[k],
        v,
        `${label}[${i}]: cabecera [${k}] perdida o modificada`
      );
    }

    // Exact multiset of comment strings preserved verbatim
    const origComments = collectAllCommentTexts(line).sort();
    const reComments = collectAllCommentTexts(rLine).sort();
    assert.deepEqual(
      reComments,
      origComments,
      `${label}[${i}]: textos de comentarios alterados en round-trip`
    );
  }
}

// ---------------------------------------------------------------------------
// 1. Single main line
// ---------------------------------------------------------------------------
test('1. PGN con una única línea principal', () => {
  const pgn = `[Event "Línea principal"]
[Site "Estudio"]
[White "Blancas"]
[Black "Negras"]
[Result "1/2-1/2"]

1. c4 e5 2. Nc3 Nf6 3. Nf3 Nc6 4. g3 d5 5. cxd5 Nxd5 1/2-1/2`;
  const res = parsePgnText(pgn, { sourceId: 'v1' });
  assert.equal(res.lines.length, 1);
  assert.equal(res.totalMoves, 10);
  assert.equal(res.totalVariations, 0);
  assert.equal(res.maxDepth, 0);
  assert.equal(res.lines[0].result, '1/2-1/2');
  assert.equal(res.integrityReport.status, 'verified');
  assertRoundTrip(pgn, 'Línea principal');
});

// ---------------------------------------------------------------------------
// 2. Multiple alternatives on the first move (exact order & flags)
// ---------------------------------------------------------------------------
test('2. PGN con varias alternativas en la primera jugada (orden exacto)', () => {
  const pgn = `[Event "Alternativas jugada 1"]
[Result "*"]

1. c4 (1. d4 d5) (1. Nf3 Nf6) (1. e4 e5) 1... e5 2. Nc3 *`;
  const res = parsePgnText(pgn, { sourceId: 'v1' });
  assert.equal(res.lines.length, 1);
  const line = res.lines[0];
  assert.deepEqual(
    line.rootNodes.map((n) => n.san),
    ['c4', 'd4', 'Nf3', 'e4'],
    'Las alternativas en la jugada 1 deben mantener el orden original'
  );
  assert.deepEqual(
    line.rootNodes.map((n) => n.isMainLineOfParent),
    [true, false, false, false],
    'Solo la primera jugada principal debe tener isMainLineOfParent = true'
  );
  assert.deepEqual(
    line.rootNodes[0].children.map((n) => n.san),
    ['e5'],
    '1... e5 debe colgar de 1. c4'
  );
  assert.equal(line.stats.totalVariations, 3);
  assert.equal(line.stats.maxDepth, 1);
  assertRoundTrip(pgn, 'Alternativas jugada 1');
});

// ---------------------------------------------------------------------------
// 3. Nested alternatives on the FIRST move (tests critical ordering bug fix)
// ---------------------------------------------------------------------------
test('3. PGN con variantes anidadas en la primera jugada (orden y no duplicación)', () => {
  const pgn = `[Event "Anidamiento jugada 1"]
[Result "*"]

1. c4 (1. d4 (1. Nf3 Nf6) 1... d5) (1. e4 e5) 1... c5 *`;
  const res = parsePgnText(pgn, { sourceId: 'v1' });
  const line = res.lines[0];
  assert.deepEqual(
    line.rootNodes.map((n) => n.san),
    ['c4', 'd4', 'Nf3', 'e4'],
    'El orden de hermanos raíz tras RAV anidado debe ser c4, d4, Nf3, e4'
  );
  assert.equal(line.rootNodes[1].children[0].san, 'd5');
  assert.equal(line.rootNodes[2].children[0].san, 'Nf6');
  assertUniqueNodes(line);
  assertRoundTrip(pgn, 'Anidamiento jugada 1');
});

// ---------------------------------------------------------------------------
// 4. Variations after intermediate moves (exact parent attachment & flags)
// ---------------------------------------------------------------------------
test('4. PGN con variantes después de movimientos intermedios', () => {
  const pgn = `[Event "Intermedias"]
[Result "*"]

1. c4 e5 2. Nc3 Nf6 (2... Nc6 3. g3 (3. Nf3 f5) g6) (2... Bb4 3. Nd5 Bc5) 3. Nf3 *`;
  const res = parsePgnText(pgn, { sourceId: 'v1' });
  const line = res.lines[0];
  const nc3 = line.rootNodes[0].children[0].children[0];
  assert.equal(nc3.san, 'Nc3');
  assert.deepEqual(
    nc3.children.map((n) => n.san),
    ['Nf6', 'Nc6', 'Bb4'],
    'Las alternativas negras en la jugada 2 deben colgar de 2. Nc3 en orden exacto'
  );
  assert.deepEqual(
    nc3.children.map((n) => n.isMainLineOfParent),
    [true, false, false],
    'Las variantes RAV no raíz deben marcarse isMainLineOfParent = false'
  );
  const nc6 = nc3.children[1];
  assert.deepEqual(
    nc6.children.map((n) => n.san),
    ['g3', 'Nf3']
  );
  assert.equal(nc6.children[1].isMainLineOfParent, false);
  assert.equal(nc3.children[0].children[0].san, 'Nf3');
  assertRoundTrip(pgn, 'Intermedias');
});

// ---------------------------------------------------------------------------
// 5. Three or more levels of nested branching (4 levels!)
// ---------------------------------------------------------------------------
test('5. PGN con cuatro niveles de ramificación anidada', () => {
  const pgn = `[Event "Cuatro niveles"]
[Result "*"]

1. c4 e5
  (1... Nf6 2. Nc3 e5
    (2... g6 3. g3 Bg7
      (3... d5 4. cxd5 Nxd5
        (4... Bg7 5. Bg2 O-O)
      5. Bg2)
    4. Bg2 O-O)
  3. Nf3)
2. Nc3 Nf6 *`;
  const res = parsePgnText(pgn, { sourceId: 'v1' });
  const line = res.lines[0];
  assert.equal(line.stats.totalVariations, 4);
  assert.equal(line.stats.maxDepth, 4);
  assertUniqueNodes(line);
  assertRoundTrip(pgn, 'Cuatro niveles');
});

// ---------------------------------------------------------------------------
// 6. Comments before and after moves + line comments with braces
// ---------------------------------------------------------------------------
test('6. PGN con comentarios antes y después de movimientos y comentarios con ";"', () => {
  const pgn = `[Event "Comentarios"]
[Result "*"]

{Comentario raíz antes de la primera jugada.}
1. c4 {Después de c4.} e5 ; Comentario de línea con llave { sin cerrar
( {Antes de Nf6 en variante.} 1... Nf6 {Después de Nf6.} 2. Nc3)
2. Nc3 {Después de 2. Nc3.} *`;
  const res = parsePgnText(pgn, { sourceId: 'v1' });
  const line = res.lines[0];
  assert.deepEqual(line.rootComments, ['Comentario raíz antes de la primera jugada.']);
  const c4 = line.rootNodes[0];
  assert.deepEqual(c4.commentAfter, ['Después de c4.']);
  const e5 = c4.children[0];
  assert.deepEqual(e5.commentAfter, ['Comentario de línea con llave { sin cerrar']);
  const nf6 = c4.children[1];
  assert.deepEqual(nf6.commentBefore, ['Antes de Nf6 en variante.']);
  assert.deepEqual(nf6.commentAfter, ['Después de Nf6.']);
  assert.equal(line.stats.totalComments, 6);
  assertRoundTrip(pgn, 'Comentarios');
});

// ---------------------------------------------------------------------------
// 7. NAGs (numeric, suffixes, and standalone symbolic glyphs)
// ---------------------------------------------------------------------------
test('7. PGN con NAGs numéricos, sufijos y símbolos independientes', () => {
  const pgn = `[Event "NAGs"]
[Result "*"]

1. c4! e5 $146 2. Nc3!? Nf6 += 3. g3 ± d5 4. cxd5 Nxd5 ∞ 5. Bg2 $14 *`;
  const res = parsePgnText(pgn, { sourceId: 'v1' });
  assert.equal(res.integrityReport.needsReview, false);
  const line = res.lines[0];
  assert.equal(line.stats.totalNags, 7);
  assert.deepEqual(line.rootNodes[0].nags, ['$1']);
  assert.deepEqual(line.rootNodes[0].children[0].nags, ['$146']);
  assert.equal(res.integrityReport.nagsPreserved, 7);
  assertRoundTrip(pgn, 'NAGs');
});

// ---------------------------------------------------------------------------
// 8. Custom starting FEN (Black to move, non-1 move number)
// ---------------------------------------------------------------------------
test('8. PGN con posición inicial FEN personalizada', () => {
  const customFen = 'r1bqkbnr/pppp1ppp/2n5/4p3/2P5/2N5/PP1PPPPP/R1BQKBNR b KQkq - 2 3';
  const pgn = `[Event "Fragmento FEN"]
[SetUp "1"]
[FEN "${customFen}"]
[Chapter "Cap. 7"]
[Page "142"]
[Result "*"]

3... Nf6 (3... g6 4. g3 Bg7) 4. Nf3 Bb4 *`;
  const res = parsePgnText(pgn, { sourceId: 'v2' });
  assert.equal(res.integrityReport.needsReview, false);
  const line = res.lines[0];
  assert.equal(line.startingFen, customFen);
  assert.equal(line.rootNodes[0].san, 'Nf6');
  assert.equal(line.rootNodes[0].turn, 'b');
  assert.equal(line.rootNodes[0].moveNumber, 3);
  assert.equal(line.provenance.chapter, 'Cap. 7');
  assert.equal(line.provenance.page, '142');
  assertRoundTrip(pgn, 'Fragmento FEN');
});

// ---------------------------------------------------------------------------
// 9. Multi-game PGN + UTF-8 BOM + custom headers + ";" with brace
// ---------------------------------------------------------------------------
test('9. PGN con varias partidas, BOM UTF-8 y cabeceras personalizadas', () => {
  const pgn = `\uFEFF[Event "Partida Uno"]
[Site "Bucarest"]
[Date "2020.01.01"]
[ECO "A20"]
[White "A"]
[Black "B"]
[CustomTag "Valor personalizado"]
[Result "1-0"]

1. c4 e5 ; nota con llave { no debe unir partidas
2. g3 Nf6 1-0

[Event "Partida Dos"]
[ECO "A13"]
[Chapter "Cap. 2"]
[Page "33"]
[Result "0-1"]

1. c4 e6 2. Nf3 d5 0-1`;

  const res = parsePgnText(pgn, { sourceId: 'v1' });
  assert.equal(res.lines.length, 2, 'Debe separar ambas partidas aunque haya "{" en comentario ";"');
  assert.equal(res.lines[0].headers.ECO, 'A20');
  assert.equal(res.lines[0].headers.CustomTag, 'Valor personalizado');
  assert.equal(res.lines[1].headers.ECO, 'A13');
  assert.equal(res.lines[1].provenance.chapter, 'Cap. 2');
  assert.equal(res.lines[1].provenance.page, '33');
  assertRoundTrip(pgn, 'Multi-partida');
});

// ---------------------------------------------------------------------------
// 10. Transpositions & multi-book database index provenance isolation
// ---------------------------------------------------------------------------
test('10. Transposiciones y conservación de procedencia/comentarios entre libros', () => {
  const sources: BookSource[] = [
    {
      id: 'vol1',
      shortLabel: 'Vol. 1',
      title: 'Libro 1',
      author: 'Autor',
      volume: '1',
      accentColor: '#C9A462',
    },
    {
      id: 'vol2',
      shortLabel: 'Vol. 2',
      title: 'Libro 2',
      author: 'Autor',
      volume: '2',
      accentColor: '#7DA2D6',
    },
  ];

  const pgn1 = `[Event "Orden 1"]
[Chapter "Cap. A"]
[Page "10"]
[Result "*"]

1. c4 e5 2. Nc3 Nf6 3. Nf3 {Comentario exclusivo del Volumen 1.} Nc6 {Respuesta V1.} *`;

  const pgn2 = `[Event "Orden 2"]
[Chapter "Cap. B"]
[Page "55"]
[Result "*"]

1. c4 Nf6 2. Nc3 e5 3. Nf3 {Comentario exclusivo del Volumen 2.} Nc6 {Respuesta V2.} *`;

  const parsed1 = parsePgnText(pgn1, { sourceId: 'vol1' });
  const parsed2 = parsePgnText(pgn2, { sourceId: 'vol2' });
  const index = buildDatabaseIndex(
    sources,
    [...parsed1.lines, ...parsed2.lines],
    new Set(['vol1', 'vol2'])
  );

  assert.equal(index.duplicateNodeIds.length, 0);
  assert.equal(index.fenMismatchNodeIds.length, 0);

  // Actual transposition convergence happens after 1.c4 e5 2.Nc3 Nf6 vs 1.c4 Nf6 2.Nc3 e5
  const convergenceFen = normalizeFen(
    parsed1.lines[0].rootNodes[0].children[0].children[0].children[0].fullFenAfter
  );
  const convPos = queryPosition(index, convergenceFen);
  assert.equal(convPos.isDocumented, true);
  assert.equal(convPos.isTransposition, true, 'Debe detectar la transposición en 2...Nf6 / 2...e5');
  assert.equal(convPos.distinctMoveOrders, 2, 'Debe reconocer 2 órdenes de jugadas distintos');
  assert.deepEqual(convPos.sourceIds.sort(), ['vol1', 'vol2']);

  // Downstream position after 3.Nf3 keeps both books' comments and continuations separate
  const targetFen = normalizeFen(
    parsed1.lines[0].rootNodes[0].children[0].children[0].children[0].children[0].fullFenAfter
  );
  const pos = queryPosition(index, targetFen);
  assert.equal(pos.isDocumented, true);
  assert.deepEqual(pos.sourceIds.sort(), ['vol1', 'vol2']);
  assert.equal(pos.arrivingEntries.length, 2, 'Deben coexistir las 2 entradas de llegada');
  assert.equal(
    pos.arrivingEntries[0].comments[0],
    'Comentario exclusivo del Volumen 1.'
  );
  assert.equal(
    pos.arrivingEntries[1].comments[0],
    'Comentario exclusivo del Volumen 2.'
  );

  // Continuation 3... Nc6 must be grouped into 1 continuation with 2 separate entries (no lost comments!)
  assert.equal(pos.continuations.length, 1);
  const nc6Group = pos.continuations[0];
  assert.equal(nc6Group.san, 'Nc6');
  assert.equal(nc6Group.entries.length, 2);
  assert.equal(nc6Group.entries[0].effectiveChapter, 'Cap. A');
  assert.equal(nc6Group.entries[0].effectivePage, '10');
  assert.deepEqual(nc6Group.entries[0].node.commentAfter, ['Respuesta V1.']);
  assert.equal(nc6Group.entries[1].effectiveChapter, 'Cap. B');
  assert.equal(nc6Group.entries[1].effectivePage, '55');
  assert.deepEqual(nc6Group.entries[1].node.commentAfter, ['Respuesta V2.']);
});

// ---------------------------------------------------------------------------
// 11. Error reporting & pending_review status
// ---------------------------------------------------------------------------
test('11. Informe de integridad: ilegales, paréntesis erróneos, comentarios sin cerrar y FEN inválido', () => {
  // 11a. Illegal move
  const badMove = parsePgnText('1. c4 Qz9 *', { sourceId: 'v1' });
  assert.equal(badMove.integrityReport.status, 'pending_review');
  assert.equal(badMove.integrityReport.needsReview, true);
  assert.equal(badMove.integrityReport.illegalMoves, 1);
  assert.equal(badMove.lines[0].reviewStatus, 'pending_review');

  // 11b. Unclosed parenthesis
  const unclosedParen = parsePgnText('1. c4 e5 (1... Nf6 2. Nc3 *', { sourceId: 'v1' });
  assert.equal(unclosedParen.integrityReport.status, 'pending_review');
  assert.ok(
    unclosedParen.integrityReport.issues.some((i) => i.category === 'unclosed_variation')
  );

  // 11c. Unexpected closing paren must NOT discard the rest of the game!
  const extraParen = parsePgnText('1. c4 ) e5 2. Nc3 *', { sourceId: 'v1' });
  assert.equal(extraParen.integrityReport.status, 'pending_review');
  assert.equal(
    extraParen.totalMoves,
    3,
    'Un ")" suelto no debe truncar las jugadas posteriores'
  );
  assert.ok(
    extraParen.integrityReport.issues.some((i) => i.category === 'unexpected_close_paren')
  );

  // 11d. Unclosed comment
  const unclosedComment = parsePgnText('1. c4 {sin cerrar', { sourceId: 'v1' });
  assert.equal(unclosedComment.integrityReport.status, 'pending_review');
  assert.ok(
    unclosedComment.integrityReport.issues.some((i) => i.category === 'unclosed_comment')
  );

  // 11e. Empty variation
  const emptyRav = parsePgnText('1. c4 () e5 *', { sourceId: 'v1' });
  assert.equal(emptyRav.integrityReport.status, 'pending_review');
  assert.ok(
    emptyRav.integrityReport.issues.some((i) => i.category === 'empty_variation')
  );

  // 11f. Invalid FEN
  const badFen = parsePgnText('[FEN "no-es-un-fen"]\n\n1. c4 *', { sourceId: 'v1' });
  assert.equal(badFen.integrityReport.status, 'pending_review');
  assert.equal(badFen.integrityReport.invalidFens, 1);

  // 11g. Corrupted duplicate node detection in integrity report & databaseIndex
  const dupParsed = parsePgnText('1. c4 e5 *', { sourceId: 'v1' });
  const corruptedLine = dupParsed.lines[0];
  corruptedLine.rootNodes.push(corruptedLine.rootNodes[0]); // deliberate duplicate
  const dupReport = buildIntegrityReport([corruptedLine], []);
  assert.equal(dupReport.status, 'pending_review');
  assert.ok(dupReport.duplicateNodes >= 1, 'Debe detectar nodos duplicados en el informe');
  const dupIndex = buildDatabaseIndex(
    [{ id: 'v1', shortLabel: 'V1', title: 'V1', author: 'A', volume: '1', accentColor: '#fff' }],
    [corruptedLine],
    new Set(['v1'])
  );
  assert.ok(dupIndex.duplicateNodeIds.length >= 1, 'databaseIndex debe reportar IDs duplicados');
  // Verify continuation is NOT duplicated
  const startPos = queryPosition(dupIndex, corruptedLine.startingFen);
  assert.equal(startPos.continuations.length, 1);
  assert.equal(startPos.continuations[0].entries.length, 1);
});

// ---------------------------------------------------------------------------
// 12. Full round-trip test against DEMO_TEST_PGN
// ---------------------------------------------------------------------------
test('12. Round-trip completo sobre DEMO_TEST_PGN', () => {
  assertRoundTrip(DEMO_TEST_PGN, 'DEMO_TEST_PGN');
});

// ---------------------------------------------------------------------------
// 13. Chapter documentary extraction, 7 typed blocks, dual pages & strict gate
// ---------------------------------------------------------------------------
test('13. Extracción de muestra: 7 bloques tipados, paginación dual y bloqueo de PGN definitivo', () => {
  const book: BookSource = {
    id: 'marin-vol-1',
    shortLabel: 'Vol. 1',
    title: 'The English Opening — Vol. 1',
    author: 'Mihail Marin',
    volume: 'Volumen 1',
    accentColor: '#C9A462',
    isBuiltinMarin: true,
  };
  const sample = createSampleChapterPages();
  assert.equal(sample.pages.length, 2);
  assert.equal(sample.pages[0].pdfPageNumber, 1);
  assert.equal(sample.pages[0].printedPageNumber, '12');
  assert.equal(sample.pages[1].pdfPageNumber, 2);
  assert.equal(sample.pages[1].printedPageNumber, '13');

  const stats = computeExtractionStats(sample.pages);
  assert.equal(stats.pagesProcessed, 2);
  assert.ok(stats.headingBlocks >= 2, 'Debe separar encabezados corridos y títulos');
  assert.ok(stats.explanatoryBlocks >= 1, 'Debe separar texto explicativo');
  assert.ok(stats.moveSequences >= 2, 'Debe identificar secuencias de jugadas');
  assert.ok(stats.variations >= 2, 'Debe identificar variantes entre paréntesis');
  assert.ok(stats.diagrams >= 1, 'Debe agrupar coordenadas del diagrama');
  assert.ok(stats.captionBlocks >= 1, 'Debe separar el pie del diagrama');
  assert.ok(stats.ambiguousFragments >= 1, 'Debe marcar el fragmento con glifos corruptos como ambiguo');

  const conv = convertChapterToPgn(
    {
      number: sample.number,
      title: sample.title,
      startPage: 1,
      endPage: 2,
      sourceFormat: 'manual_text',
      sourceFileName: 'prueba.txt',
      pages: sample.pages,
    },
    book
  );

  assert.equal(conv.canGenerateDefinitivePgn, false, 'No debe permitir PGN definitivo con fragmentos ambiguos');
  assert.ok(conv.detectedDiagrams >= 1, 'Debe detectar el diagrama');
  assert.ok(conv.extractedMovesCount >= 10, 'Debe extraer jugadas legales y variantes limpias');
  assert.ok(conv.pgn.includes('[Book "The English Opening — Vol. 1"]'));
  assert.ok(conv.pgn.includes('[Volume "Volumen 1"]'));
  assert.ok(conv.pgn.includes('[PdfPages "PDF pp. 1–2"]'));
  assert.ok(conv.pgn.includes('[PrintedPages "12–13"]'));
  assert.ok(conv.pgn.includes('[%page Libro p. 12 (PDF p. 1)]'));
  assert.ok(conv.pgn.includes('[%page Libro p. 13 (PDF p. 2)]'));
  assert.equal(
    conv.pgn.includes('Este texto explicativo general'),
    false,
    'El texto explicativo general NO debe meterse en comentarios PGN'
  );
  assert.equal(
    conv.pgn.includes('ti)c6'),
    false,
    'El fragmento ambiguo corrupto NO debe emitirse como jugada ni comentario PGN'
  );

  const ch: ChapterRecord = {
    id: 'chap_test',
    bookId: book.id,
    number: sample.number,
    title: sample.title,
    startPage: 1,
    endPage: 2,
    printedStartPage: '12',
    printedEndPage: '13',
    status: 'extracted',
    sourceFormat: 'manual_text',
    detectedDiagrams: conv.detectedDiagrams,
    extractedMovesCount: conv.extractedMovesCount,
    unparsedItemsCount: conv.unparsedItemsCount,
    ocrPendingPagesCount: conv.ocrPendingPagesCount,
    extractionStats: stats,
    pages: sample.pages,
    convertedPgn: conv.pgn,
    importedLineIds: [],
    updatedAt: new Date().toISOString(),
  };

  const val = validateChapterRecord(ch, book);
  assert.equal(
    val.status,
    'pending_review',
    'El capítulo de prueba contiene fragmentos ambiguos y NO debe marcarse como verificado'
  );
  assert.equal(val.report.needsReview, true);
});

// ---------------------------------------------------------------------------
// 14. Scanned PDF page segmentation forces OCR / ambiguous
// ---------------------------------------------------------------------------
test('14. Páginas escaneadas sin texto se marcan como ambiguous pendientes de OCR y conservan el registro de imagen', () => {
  const segs = segmentPageText('', 5, { needsOcr: true, hasImages: true, imageCount: 1 });
  assert.equal(segs.length, 2);
  assert.equal(segs[0].kind, 'ambiguous');
  assert.ok(segs[0].reason?.includes('OCR'));
  assert.equal(segs[1].kind, 'diagram');
});

// ---------------------------------------------------------------------------
// 15. Corrupted figurine glyphs & ambiguous piece prefixes preserved verbatim
// ---------------------------------------------------------------------------
test('15. Glifos corruptos (ti)c6, \\uFFFDf3, PUA) y prefijos ambiguos (Ag2) se conservan literales', () => {
  const line = '6. O-O ti)c6 7. \uFFFDf3 8. \uE010d2';
  const glyphs = findUnresolvedGlyphs(line);
  assert.ok(glyphs.includes('ti)c6'), 'Debe detectar ligadura corrupta ti)c6');
  assert.ok(glyphs.includes('U+FFFD'), 'Debe etiquetar explícitamente U+FFFD');
  assert.ok(glyphs.includes('\uFFFDf3'), 'Debe conservar el token \uFFFDf3');
  assert.ok(glyphs.includes('\uE010d2'), 'Debe conservar el token PUA \uE010d2');

  const segs1 = segmentPageText(line, 1);
  assert.equal(segs1[0].kind, 'ambiguous');
  assert.equal(segs1[0].rawText, line, 'No debe sustituir ni eliminar ningún carácter original');

  const segs2 = segmentPageText('1. c4 e5 2. g3 Ag2', 2);
  assert.equal(segs2[0].kind, 'ambiguous');
  assert.equal(segs2[0].rawText, '1. c4 e5 2. g3 Ag2', 'No debe convertir Ag2 en Bg2 automáticamente');
});

// ---------------------------------------------------------------------------
// 16. Diagram coordinates & captions separated from text and moves
// ---------------------------------------------------------------------------
test('16. Coordenadas de diagrama y pies de imagen se separan del texto', () => {
  const text = [
    '1. c4 e5 2. Nc3 Nf6',
    '8',
    '7',
    'a b c d e f g h',
    'Diagrama 3: Estructura simétrica.',
    'After 2... Nf6 White usually plays 3. g3.',
  ].join('\n');
  const segs = segmentPageText(text, 4);
  const diagram = segs.find((s) => s.kind === 'diagram');
  assert.ok(diagram, 'Debe detectar bloque diagram');
  assert.ok(diagram.rawText.includes('a b c d e f g h'));
  assert.ok(diagram.rawText.includes('8'));

  const captions = segs.filter((s) => s.kind === 'caption');
  assert.equal(captions.length, 2, 'Debe separar ambos pies de diagrama/posición');
  assert.equal(segs.filter((s) => s.kind === 'move_sequence').length, 1);
});

// ---------------------------------------------------------------------------
// 17. Running headers & large-font headings separated from body text
// ---------------------------------------------------------------------------
test('17. Encabezados corridos y títulos grandes se separan como heading', () => {
  const mkLine = (partial: Partial<PdfExtractedLine> & { text: string }): PdfExtractedLine => ({
    y: 500,
    xMin: 40,
    xMax: 400,
    fontSize: 10,
    fontNames: ['Times-Roman'],
    isBold: false,
    isInTopMargin: false,
    isInBottomMargin: false,
    hasFigurineFont: false,
    hasInvalidGlyph: false,
    runs: [],
    ...partial,
  });

  const result = segmentPdfLines(
    [
      mkLine({ text: 'The English Opening   44', y: 760, fontSize: 9, isInTopMargin: true }),
      mkLine({ text: 'Reversed Sicilian Systems', y: 700, fontSize: 16, isBold: true }),
      mkLine({ text: 'This chapter studies the main positional plans.', y: 650, fontSize: 10 }),
    ],
    8,
    { medianFontSize: 10 }
  );

  assert.equal(result.printedPageNumber, '44');
  assert.equal(result.segments[0].kind, 'heading');
  assert.equal(result.segments[0].isRunningHeader, true);
  assert.equal(result.segments[0].pdfPageNumber, 8);
  assert.equal(result.segments[0].printedPageNumber, '44');
  assert.equal(result.segments[1].kind, 'heading');
  assert.equal(result.segments[1].isRunningHeader, undefined);
  assert.equal(result.segments[2].kind, 'explanatory_text');
});

// ---------------------------------------------------------------------------
// 18. Mixed line splits into move_sequence, variation, and explanatory_text
// ---------------------------------------------------------------------------
test('18. Líneas mixtas se dividen en move_sequence, variation y explanatory_text', () => {
  const line = '1. c4 e5 2. Nc3 Nf6 (2... Nc6 3. g3) This setup controls d4.';
  const segs = segmentPageText(line, 1);
  assert.deepEqual(
    segs.map((s) => s.kind),
    ['move_sequence', 'variation', 'explanatory_text']
  );
  assert.equal(segs[0].rawText, '1. c4 e5 2. Nc3 Nf6');
  assert.equal(segs[1].rawText, '(2... Nc6 3. g3)');
  assert.equal(segs[2].rawText, 'This setup controls d4.');
});

// ---------------------------------------------------------------------------
// 19. Roman numeral printed page & clean parenthetical moves without false positives
// ---------------------------------------------------------------------------
test('19. Página impresa en romanos y variantes limpias sin falsos positivos de corrupción', () => {
  const mkLine = (partial: Partial<PdfExtractedLine> & { text: string }): PdfExtractedLine => ({
    y: 500,
    xMin: 40,
    xMax: 400,
    fontSize: 10,
    fontNames: ['Times-Roman'],
    isBold: false,
    isInTopMargin: false,
    isInBottomMargin: false,
    hasFigurineFont: false,
    hasInvalidGlyph: false,
    runs: [],
    ...partial,
  });

  const result = segmentPdfLines(
    [
      mkLine({ text: 'xii', y: 40, fontSize: 9, isInBottomMargin: true }),
      mkLine({ text: '1. c4 (1. d4) e5', y: 650, fontSize: 10 }),
    ],
    3,
    { medianFontSize: 10 }
  );

  assert.equal(result.printedPageNumber, 'xii');
  assert.equal(result.unresolvedGlyphCount, 0);
  assert.deepEqual(
    result.segments.map((s) => ({ kind: s.kind, rawText: s.rawText })),
    [
      { kind: 'move_sequence', rawText: '1. c4' },
      { kind: 'variation', rawText: '(1. d4)' },
      { kind: 'move_sequence', rawText: 'e5' },
    ]
  );
});

// ---------------------------------------------------------------------------
// 20. Regression: needsOcr (<40 chars page) MUST NOT discard extracted moves
// ---------------------------------------------------------------------------
test('20. Página por debajo del umbral OCR conserva jugadas como 1.c4 e5 2.g3', () => {
  const result = segmentPdfLines(
    [
      {
        text: '1.c4 e5 2.g3',
        y: 600,
        xMin: 40,
        xMax: 160,
        fontSize: 10,
        fontNames: ['Times-Bold'],
        isBold: true,
        isInTopMargin: false,
        isInBottomMargin: false,
        hasFigurineFont: false,
        hasInvalidGlyph: false,
        lineIndex: 0,
        sourceItemIndices: [0],
        runs: [],
      },
    ],
    1,
    { needsOcr: true, hasImages: true, imageCount: 1, medianFontSize: 10 }
  );

  const moveBlock = result.segments.find((s) => s.kind === 'move_sequence');
  assert.ok(moveBlock, 'Debe conservar 1.c4 e5 2.g3 aunque needsOcr sea true');
  assert.equal(moveBlock.rawText, '1.c4 e5 2.g3');
  assert.ok(
    result.segments.some((s) => s.kind === 'ambiguous' && s.rawText.includes('OCR')),
    'Debe añadir además el aviso OCR explícito'
  );
  assert.equal(result.missingTokens.length, 0);
});

// ---------------------------------------------------------------------------
// 21. Regression: move sequence inside top margin MUST NOT become running header
// ---------------------------------------------------------------------------
test('21. Secuencia 1.c4 e5 2.g3 en margen superior se conserva como move_sequence', () => {
  const result = segmentPdfLines(
    [
      {
        text: '1.c4 e5 2.g3',
        y: 740,
        xMin: 40,
        xMax: 150,
        fontSize: 10,
        fontNames: ['Times-Bold'],
        isBold: true,
        isInTopMargin: true,
        isInBottomMargin: false,
        hasFigurineFont: false,
        hasInvalidGlyph: false,
        lineIndex: 0,
        sourceItemIndices: [0],
        runs: [],
      },
    ],
    2,
    { medianFontSize: 10 }
  );

  assert.equal(result.segments.length, 1);
  assert.equal(result.segments[0].kind, 'move_sequence');
  assert.equal(result.segments[0].rawText, '1.c4 e5 2.g3');
});

// ---------------------------------------------------------------------------
// 22. Regression: slight Y baseline shift across fixed-grid boundary keeps line intact
// ---------------------------------------------------------------------------
test('22. Reconstrucción PDF agrupa 1.c4 e5 2.g3 pese a variaciones de coordenada Y y guarda trazabilidad', () => {
  const recon = reconstructPdfLinesFromRawItems(
    [
      { str: '1.c4', transform: [10, 0, 0, 10, 40, 498.8], width: 20, height: 10, fontName: 'F1' },
      { str: ' ', transform: [10, 0, 0, 10, 60, 498.8], width: 3, height: 10, fontName: 'F1' },
      { str: 'e5', transform: [10, 0, 0, 10, 63, 498.7], width: 12, height: 10, fontName: 'F1' },
      { str: '2.', transform: [10, 0, 0, 10, 79, 498.1], width: 9, height: 10, fontName: 'F2' },
      { str: 'g3', transform: [10, 0, 0, 10, 88, 499.0], width: 12, height: 10, fontName: 'F2' },
    ],
    { F1: { fontFamily: 'serif' }, F2: { fontFamily: 'serif' } },
    792
  );

  assert.equal(recon.pdfLines.length, 1, 'Debe agrupar los 4 fragmentos en 1 sola línea');
  assert.equal(recon.pdfLines[0].text, '1.c4 e5 2.g3');
  assert.equal(recon.rawItems.length, 5, 'Debe conservar todos los elementos originales incluyendo espacios');
  assert.equal(recon.whitespaceOnlyItemCount, 1);
  assert.deepEqual(recon.rawItems[4].charCodesHex, ['U+0067', 'U+0033']);

  const segRes = segmentPdfLines(recon.pdfLines, 1, { medianFontSize: 10 });
  assert.equal(segRes.segments[0].kind, 'move_sequence');
  assert.equal(segRes.segments[0].rawText, '1.c4 e5 2.g3');
  assert.ok(segRes.segments[0].sourceBounds, 'Debe conservar coordenadas de origen');
  assert.deepEqual(segRes.segments[0].sourceLineIndices, [0]);
  assert.deepEqual(segRes.segments[0].sourceItemIndices, [0, 2, 3, 4]);
  assert.equal(segRes.missingTokens.length, 0);
});

// ---------------------------------------------------------------------------
// 23. Standalone margin page number is recorded in marginMarkers (never silently dropped)
// ---------------------------------------------------------------------------
test('23. Número de página aislado se audita en marginMarkers sin perder tokens de juego', () => {
  const recon = reconstructPdfLinesFromRawItems(
    [
      { str: '12', transform: [9, 0, 0, 9, 480, 750], width: 12, height: 9, fontName: 'F1' },
      { str: '1.c4 e5 2.g3', transform: [10, 0, 0, 10, 40, 650], width: 65, height: 10, fontName: 'F2' },
    ],
    { F1: { fontFamily: 'serif' }, F2: { fontFamily: 'serif' } },
    792
  );

  const segRes = segmentPdfLines(recon.pdfLines, 1, { medianFontSize: 10 });
  assert.equal(segRes.printedPageNumber, '12');
  assert.equal(segRes.marginMarkers.length, 1);
  assert.equal(segRes.marginMarkers[0].text, '12');
  assert.equal(segRes.segments[0].kind, 'move_sequence');
  assert.equal(segRes.segments[0].rawText, '1.c4 e5 2.g3');
  assert.equal(segRes.missingTokens.length, 0);
});

// ---------------------------------------------------------------------------
// 24. Two-column PDF page at identical Y heights splits into separate lines
//     with reading order: header -> full left column -> full right column
// ---------------------------------------------------------------------------
test('24. Página a dos columnas a la misma altura Y se separa en orden: encabezado, columna izquierda y columna derecha', () => {
  const styles = {
    F1: { fontFamily: 'serif' },
    F2: { fontFamily: 'serif' },
    F3: { fontFamily: 'sans-serif' },
  };

  // Caso A: dos columnas reales a la misma altura Y con encabezado de ancho completo
  const reconA = reconstructPdfLinesFromRawItems(
    [
      // Encabezado (margen superior, ancho completo)
      { str: 'The English Opening - Volume 1', transform: [10, 0, 0, 10, 40, 760], width: 220, height: 10, fontName: 'F3' },
      { str: '14', transform: [10, 0, 0, 10, 500, 760], width: 14, height: 10, fontName: 'F3' },
      // Fila 1 (misma Y = 680 en ambas columnas)
      { str: 'l .c4 e5 2.g3 ti)c6', transform: [10, 0, 0, 10, 40, 680], width: 110, height: 10, fontName: 'F1' },
      { str: '3.ti)c3 ti)f6 4.Ag2 Ac5', transform: [10, 0, 0, 10, 153, 680], width: 115, height: 10, fontName: 'F2' },
      { str: 'small tactical problem', transform: [10, 0, 0, 10, 315, 680], width: 120, height: 10, fontName: 'F1' },
      { str: 'for Black.', transform: [10, 0, 0, 10, 438, 680], width: 55, height: 10, fontName: 'F1' },
      // Fila 2 (misma Y = 666 en ambas columnas)
      { str: '5.e3 d6 6.Nge2', transform: [10, 0, 0, 10, 40, 666], width: 100, height: 10, fontName: 'F1' },
      { str: 'If Black answers carelessly,', transform: [10, 0, 0, 10, 315, 666], width: 165, height: 10, fontName: 'F1' },
      // Fila 3 (misma Y = 652 en ambas columnas)
      { str: 'White develops harmoniously.', transform: [10, 0, 0, 10, 40, 652], width: 170, height: 10, fontName: 'F1' },
      { str: 'the d5 square weakens.', transform: [10, 0, 0, 10, 315, 652], width: 145, height: 10, fontName: 'F1' },
    ],
    styles,
    792
  );

  assert.deepEqual(
    reconA.pdfLines.map((l) => l.text),
    [
      'The English Opening - Volume 1   14',
      'l .c4 e5 2.g3 ti)c6 3.ti)c3 ti)f6 4.Ag2 Ac5',
      '5.e3 d6 6.Nge2',
      'White develops harmoniously.',
      'small tactical problem for Black.',
      'If Black answers carelessly,',
      'the d5 square weakens.',
    ],
    'Debe emitir encabezado, columna izquierda completa y luego columna derecha completa en líneas separadas'
  );

  // Verificar que ninguna línea mezcla texto de ambas columnas
  for (const line of reconA.pdfLines) {
    assert.ok(
      !(line.text.includes('4.Ag2') && line.text.includes('small tactical problem')),
      'No debe mezclar la columna izquierda y derecha en la misma línea'
    );
  }

  // Verificar preservación íntegra de elementos originales, índices, coordenadas y fuentes
  assert.equal(reconA.rawItems.length, 10);
  const allAssignedIndices = reconA.pdfLines.flatMap((l) => l.sourceItemIndices ?? []).sort((a, b) => a - b);
  assert.deepEqual(allAssignedIndices, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(reconA.rawItems[2].str, 'l .c4 e5 2.g3 ti)c6');
  assert.equal(reconA.rawItems[2].x, 40);
  assert.equal(reconA.rawItems[2].y, 680);
  assert.equal(reconA.rawItems[2].fontName, 'F1');
  assert.equal(reconA.rawItems[2].lineIndex, 1);
  assert.equal(reconA.rawItems[4].str, 'small tactical problem');
  assert.equal(reconA.rawItems[4].x, 315);
  assert.equal(reconA.rawItems[4].y, 680);
  assert.equal(reconA.rawItems[4].lineIndex, 4);

  // Caso B: misma estructura desplazada a otro eje X para confirmar que el corte no está fijo
  const reconB = reconstructPdfLinesFromRawItems(
    [
      { str: 'Left one', transform: [10, 0, 0, 10, 60, 680], width: 80, height: 10, fontName: 'F1' },
      { str: 'Right one', transform: [10, 0, 0, 10, 185, 680], width: 90, height: 10, fontName: 'F1' },
      { str: 'Left two', transform: [10, 0, 0, 10, 60, 666], width: 80, height: 10, fontName: 'F1' },
      { str: 'Right two', transform: [10, 0, 0, 10, 185, 666], width: 90, height: 10, fontName: 'F1' },
    ],
    styles,
    792
  );
  assert.deepEqual(
    reconB.pdfLines.map((l) => l.text),
    ['Left one', 'Left two', 'Right one', 'Right two'],
    'El corte de columna debe calcularse dinámicamente en cada página'
  );
});

// ---------------------------------------------------------------------------
// 25. Single-column PDF page stays intact in top-to-bottom order
// ---------------------------------------------------------------------------
test('25. Página a una sola columna conserva las líneas íntegras de arriba abajo sin dividirlas', () => {
  const recon = reconstructPdfLinesFromRawItems(
    [
      { str: 'Chapter 1', transform: [10, 0, 0, 10, 40, 755], width: 60, height: 10, fontName: 'F1' },
      { str: '12', transform: [10, 0, 0, 10, 500, 755], width: 14, height: 10, fontName: 'F1' },
      { str: '1.c4', transform: [10, 0, 0, 10, 40, 680], width: 22, height: 10, fontName: 'F2' },
      { str: 'e5', transform: [10, 0, 0, 10, 66, 680], width: 12, height: 10, fontName: 'F2' },
      { str: '2.g3', transform: [10, 0, 0, 10, 82, 680], width: 22, height: 10, fontName: 'F2' },
      { str: 'is the fianchetto system favoured by Mihail Marin.', transform: [10, 0, 0, 10, 108, 680], width: 280, height: 10, fontName: 'F1' },
      { str: 'White aims to control the long light-squared diagonal', transform: [10, 0, 0, 10, 40, 664], width: 320, height: 10, fontName: 'F1' },
      { str: 'before deciding the central pawn break.', transform: [10, 0, 0, 10, 40, 648], width: 260, height: 10, fontName: 'F1' },
    ],
    { F1: { fontFamily: 'serif' }, F2: { fontFamily: 'serif' } },
    792
  );

  assert.deepEqual(
    recon.pdfLines.map((l) => l.text),
    [
      'Chapter 1   12',
      '1.c4 e5 2.g3 is the fianchetto system favoured by Mihail Marin.',
      'White aims to control the long light-squared diagonal',
      'before deciding the central pawn break.',
    ],
    'Una página de una columna debe conservar el orden vertical sin partir líneas'
  );
  assert.equal(recon.rawItems.length, 8);
  assert.deepEqual(
    recon.pdfLines.flatMap((l) => l.sourceItemIndices ?? []).sort((a, b) => a - b),
    [0, 1, 2, 3, 4, 5, 6, 7]
  );
});

// ---------------------------------------------------------------------------
// 26. Real 630x936 pt PDF: body rows inside 11% top/bottom margins (y=855, y=96)
//     must still split into columns; only isolated extreme rows (y=904, y=50)
//     are treated as header/footer
// ---------------------------------------------------------------------------
test('26. Página real 630x936 pt: filas de cuerpo en y=855 y y=96 se separan en columnas y solo y=904 / y=50 son encabezado/pie', () => {
  const styles = { F1: { fontFamily: 'serif' }, F2: { fontFamily: 'sans-serif' } };
  const recon = reconstructPdfLinesFromRawItems(
    [
      // Encabezado real aislado en y=904 (hueco de 49 pt respecto a y=855)
      { str: 'The English Opening', transform: [10, 0, 0, 10, 40, 904], width: 150, height: 10, fontName: 'F2' },
      { str: '12', transform: [10, 0, 0, 10, 560, 904], width: 14, height: 10, fontName: 'F2' },
      // Primera fila de cuerpo en y=855 (dentro del 11% superior de 936 pt: 833.04)
      { str: '1.c4 e5 2.g3 ti)c6', transform: [10, 0, 0, 10, 40, 855], width: 120, height: 10, fontName: 'F1' },
      { str: 'small tactical problem', transform: [10, 0, 0, 10, 330, 855], width: 130, height: 10, fontName: 'F1' },
      // Siguientes filas de cuerpo (interlineado normal ~14 pt)
      { str: '3.ti)c3 ti)f6 4.Ag2 Ac5', transform: [10, 0, 0, 10, 40, 841], width: 135, height: 10, fontName: 'F1' },
      { str: 'for Black in this line.', transform: [10, 0, 0, 10, 330, 841], width: 130, height: 10, fontName: 'F1' },
      { str: '5.e3 d6 6.Nge2', transform: [10, 0, 0, 10, 40, 827], width: 100, height: 10, fontName: 'F1' },
      { str: 'White keeps control.', transform: [10, 0, 0, 10, 330, 827], width: 125, height: 10, fontName: 'F1' },
      // Penúltima y última fila de cuerpo cerca del borde inferior (y=96 <= 102.96)
      { str: '7.O-O O-O', transform: [10, 0, 0, 10, 40, 110], width: 70, height: 10, fontName: 'F1' },
      { str: 'Then d2-d4 follows.', transform: [10, 0, 0, 10, 330, 110], width: 120, height: 10, fontName: 'F1' },
      { str: '8.d3 a6', transform: [10, 0, 0, 10, 40, 96], width: 60, height: 10, fontName: 'F1' },
      { str: 'with a clear plan.', transform: [10, 0, 0, 10, 330, 96], width: 110, height: 10, fontName: 'F1' },
      // Pie de página real aislado en y=50 (hueco de 46 pt respecto a y=96)
      { str: 'Chapter 1 - Main Line', transform: [9, 0, 0, 9, 40, 50], width: 120, height: 9, fontName: 'F2' },
    ],
    styles,
    936
  );

  assert.deepEqual(
    recon.pdfLines.map((l) => l.text),
    [
      'The English Opening   12',
      '1.c4 e5 2.g3 ti)c6',
      '3.ti)c3 ti)f6 4.Ag2 Ac5',
      '5.e3 d6 6.Nge2',
      '7.O-O O-O',
      '8.d3 a6',
      'small tactical problem',
      'for Black in this line.',
      'White keeps control.',
      'Then d2-d4 follows.',
      'with a clear plan.',
      'Chapter 1 - Main Line',
    ],
    'Las filas y=855 y y=96 deben separarse por columna; solo y=904 y y=50 deben ir como encabezado/pie'
  );
  assert.equal(recon.rawItems.length, 13);
  assert.deepEqual(
    recon.pdfLines.flatMap((l) => l.sourceItemIndices ?? []).sort((a, b) => a - b),
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
  );
});

// ---------------------------------------------------------------------------
// 27. Real 630x936 pt PDF: narrow column gutter of 18.5 pt with 16 pt font
//     (previously rejected by medianFontSize * 1.2 = 19.2 pt)
// ---------------------------------------------------------------------------
test('27. Página real 630x936 pt: canal estrecho de 18.5 pt entre columnas se detecta con fuente mediana de 16 pt', () => {
  const recon = reconstructPdfLinesFromRawItems(
    [
      // Columna izquierda termina en x = 290; columna derecha empieza en x = 308.5 (canal = 18.5 pt)
      { str: '1.c4 e5 2.g3 Nc6', transform: [16, 0, 0, 16, 40, 820], width: 250, height: 16, fontName: 'F1' },
      { str: 'Right column row 1', transform: [16, 0, 0, 16, 308.5, 820], width: 250, height: 16, fontName: 'F1' },
      { str: '3.Nc3 Nf6 4.Bg2', transform: [16, 0, 0, 16, 40, 798], width: 250, height: 16, fontName: 'F1' },
      { str: 'Right column row 2', transform: [16, 0, 0, 16, 308.5, 798], width: 250, height: 16, fontName: 'F1' },
      { str: '5.e3 Bb4 6.Nge2', transform: [16, 0, 0, 16, 40, 776], width: 250, height: 16, fontName: 'F1' },
      { str: 'Right column row 3', transform: [16, 0, 0, 16, 308.5, 776], width: 250, height: 16, fontName: 'F1' },
    ],
    { F1: { fontFamily: 'serif' } },
    936
  );

  assert.deepEqual(
    recon.pdfLines.map((l) => l.text),
    [
      '1.c4 e5 2.g3 Nc6',
      '3.Nc3 Nf6 4.Bg2',
      '5.e3 Bb4 6.Nge2',
      'Right column row 1',
      'Right column row 2',
      'Right column row 3',
    ],
    'Debe detectar el canal de 18.5 pt usando el umbral medianFontSize * 0.7'
  );
  assert.equal(recon.rawItems.length, 6);
  assert.deepEqual(
    recon.pdfLines.flatMap((l) => l.sourceItemIndices ?? []).sort((a, b) => a - b),
    [0, 1, 2, 3, 4, 5]
  );
});

// ---------------------------------------------------------------------------
// 28. "l .c4 e5 2.g3 ti)c6 3.ti)c3" -> "1.c4 e5 2.g3 Nc6 3.Nc3" (ti)=N confirmed)
// ---------------------------------------------------------------------------
test('28. "l .c4 e5 2.g3 ti)c6 3.ti)c3" produce "1.c4 e5 2.g3 Nc6 3.Nc3" y conserva el texto original', () => {
  const raw = 'l .c4 e5 2.g3 ti)c6 3.ti)c3';
  const segs = segmentPageText(raw, 1);
  const conv = convertChapterToPgn(
    {
      number: 'Prueba PGN 1',
      title: 'Línea con l . y símbolo ti) confirmado',
      startPage: 1,
      endPage: 1,
      sourceFormat: 'pdf_text',
      sourceFileName: 'test.pdf',
      pages: [
        {
          pageNumber: 1,
          pdfPageNumber: 1,
          printedPageNumber: null,
          rawText: raw,
          charCount: raw.length,
          hasImages: false,
          imageCount: 0,
          needsOcr: false,
          title: 'PDF p. 1',
          segments: segs,
        },
      ],
    },
    {
      id: 'book_pgn_test',
      shortLabel: 'Test',
      title: 'Test Book',
      author: 'Mihail Marin',
      volume: 'Volumen 1',
      accentColor: '#C9A462',
    }
  );

  // Extract movetext stripping headers, page comment tags, and trailing "*"
  const movetext = conv.pgn
    .split('\n\n')[1]
    .replace(/\{[^}]*\}/g, '')
    .replace(/\*\s*$/, '')
    .trim();

  assert.equal(movetext, '1.c4 e5 2.g3 Nc6 3.Nc3', 'Debe traducir ti) confirmado a N y mantener l .c4 como 1.c4');
  assert.equal(conv.extractedMovesCount, 5);
  assert.equal(conv.canGenerateDefinitivePgn, false, 'Sigue pendiente de revisión por glifos de origen en extracción');
  assert.equal(segs[0].rawText, raw, 'Debe conservar siempre el texto original intacto');
  assert.equal(conv.pendingItems.length, 0);
  assert.equal(conv.pgn.includes('ti)c6'), false);
  assert.equal(conv.pgn.includes('ti)c3'), false);
});

// ---------------------------------------------------------------------------
// 29. Mandatory: "5.e3 d5" without prior moves MUST NOT produce "1.e3 d5"
// ---------------------------------------------------------------------------
test('29. Obligatoria: "5.e3 d5" sin jugadas anteriores queda pendiente y no produce "1.e3 d5"', () => {
  const raw = '5.e3 d5';
  const segs = segmentPageText(raw, 1);
  const conv = convertChapterToPgn(
    {
      number: 'Prueba PGN 2',
      title: 'Jugada fuera de posición',
      startPage: 1,
      endPage: 1,
      sourceFormat: 'pdf_text',
      sourceFileName: 'test.pdf',
      pages: [
        {
          pageNumber: 1,
          pdfPageNumber: 1,
          printedPageNumber: null,
          rawText: raw,
          charCount: raw.length,
          hasImages: false,
          imageCount: 0,
          needsOcr: false,
          title: 'PDF p. 1',
          segments: segs,
        },
      ],
    },
    {
      id: 'book_pgn_test',
      shortLabel: 'Test',
      title: 'Test Book',
      author: 'Mihail Marin',
      volume: 'Volumen 1',
      accentColor: '#C9A462',
    }
  );

  const movetext = conv.pgn
    .split('\n\n')[1]
    .replace(/\{[^}]*\}/g, '')
    .replace(/\*\s*$/, '')
    .trim();

  assert.equal(movetext, '', 'No debe emitir ninguna jugada si no coincide número y color');
  assert.equal(conv.pgn.includes('1.e3'), false, 'Nunca debe renumerar 5.e3 como 1.e3');
  assert.equal(conv.pgn.includes('5.e3'), false, 'No debe incluir jugadas fuera de posición');
  assert.equal(conv.extractedMovesCount, 0);
  assert.equal(conv.unparsedItemsCount, 1);
  assert.equal(conv.canGenerateDefinitivePgn, false);
  assert.equal(conv.pendingItems[0].rawText, '5.e3 d5');
  assert.ok(conv.pendingItems[0].reason.includes('Pendiente de ubicar'));
});

// ---------------------------------------------------------------------------
// 30. "l." / "l ." is read as "1." ONLY when followed by a valid move
// ---------------------------------------------------------------------------
test('30. "l." / "l ." solo se interpreta como "1." cuando va seguido de una jugada válida', () => {
  const book: BookSource = {
    id: 'book_pgn_test',
    shortLabel: 'Test',
    title: 'Test Book',
    author: 'Mihail Marin',
    volume: 'Volumen 1',
    accentColor: '#C9A462',
  };

  // Válido: "l. c4 e5" -> "1.c4 e5"
  const convMove = convertChapterToPgn(
    {
      number: 'Prueba PGN 3a',
      title: 'l. antes de jugada',
      startPage: 1,
      endPage: 1,
      sourceFormat: 'pdf_text',
      pages: [
        {
          pageNumber: 1,
          pdfPageNumber: 1,
          printedPageNumber: null,
          rawText: 'l. c4 e5',
          charCount: 8,
          hasImages: false,
          imageCount: 0,
          needsOcr: false,
          title: 'PDF p. 1',
          segments: [
            {
              id: 'seg_l1',
              kind: 'move_sequence',
              rawText: 'l. c4 e5',
              pageNumber: 1,
              pdfPageNumber: 1,
              printedPageNumber: null,
              orderIndex: 0,
            },
          ],
        },
      ],
    },
    book
  );
  const mtMove = convMove.pgn.split('\n\n')[1].replace(/\{[^}]*\}/g, '').replace(/\*\s*$/, '').trim();
  assert.equal(mtMove, '1.c4 e5');
  assert.equal(convMove.pendingItems.length, 0);

  // Inválido: "l. introduction" NO debe leerse como "1."
  const convProse = convertChapterToPgn(
    {
      number: 'Prueba PGN 3b',
      title: 'l. antes de texto',
      startPage: 1,
      endPage: 1,
      sourceFormat: 'pdf_text',
      pages: [
        {
          pageNumber: 1,
          pdfPageNumber: 1,
          printedPageNumber: null,
          rawText: 'l. introduction',
          charCount: 15,
          hasImages: false,
          imageCount: 0,
          needsOcr: false,
          title: 'PDF p. 1',
          segments: [
            {
              id: 'seg_l2',
              kind: 'move_sequence',
              rawText: 'l. introduction',
              pageNumber: 1,
              pdfPageNumber: 1,
              printedPageNumber: null,
              orderIndex: 0,
            },
          ],
        },
      ],
    },
    book
  );
  assert.equal(convProse.extractedMovesCount, 0);
  assert.equal(convProse.pendingItems.length, 1);
  assert.equal(convProse.pendingItems[0].rawText, 'l. introduction');
});

// ---------------------------------------------------------------------------
// 31. Stops at ambiguous piece letters (Ag2), rejects loose/wrong-color/illegal moves
// ---------------------------------------------------------------------------
test('31. Se detiene ante Ag2 sin adivinar piezas y deja pendientes jugadas sueltas, color erróneo o ilegales', () => {
  const book: BookSource = {
    id: 'book_pgn_test',
    shortLabel: 'Test',
    title: 'Test Book',
    author: 'Mihail Marin',
    volume: 'Volumen 1',
    accentColor: '#C9A462',
  };

  // Ag2 tras 2.g3 detiene la línea antes de Ag2 y deja Ag2 3.Nf3 pendiente
  const convAg2 = convertChapterToPgn(
    {
      number: 'Prueba PGN 4a',
      title: 'Parada en Ag2',
      startPage: 1,
      endPage: 1,
      sourceFormat: 'pdf_text',
      pages: [
        {
          pageNumber: 1,
          pdfPageNumber: 1,
          printedPageNumber: null,
          rawText: '1.c4 e5 2.g3 Ag2 3.Nf3',
          charCount: 22,
          hasImages: false,
          imageCount: 0,
          needsOcr: false,
          title: 'PDF p. 1',
          segments: segmentPageText('1.c4 e5 2.g3 Ag2 3.Nf3', 1),
        },
      ],
    },
    book
  );
  const mtAg2 = convAg2.pgn.split('\n\n')[1].replace(/\{[^}]*\}/g, '').replace(/\*\s*$/, '').trim();
  assert.equal(mtAg2, '1.c4 e5 2.g3');
  assert.equal(convAg2.pendingItems[0].rawText, 'Ag2 3.Nf3');
  assert.equal(convAg2.pgn.includes('Bg2'), false, 'No debe adivinar Ag2 como Bg2');

  // Jugadas sueltas, color incorrecto e ilegal tras 1.c4 e5 quedan pendientes
  const convLoose = convertChapterToPgn(
    {
      number: 'Prueba PGN 4b',
      title: 'Sueltas, color e ilegal',
      startPage: 1,
      endPage: 1,
      sourceFormat: 'pdf_text',
      pages: [
        {
          pageNumber: 1,
          pdfPageNumber: 1,
          printedPageNumber: null,
          rawText: '1.c4 e5',
          charCount: 7,
          hasImages: false,
          imageCount: 0,
          needsOcr: false,
          title: 'PDF p. 1',
          segments: [
            {
              id: 's1',
              kind: 'move_sequence',
              rawText: '1.c4 e5',
              pageNumber: 1,
              pdfPageNumber: 1,
              printedPageNumber: null,
              orderIndex: 0,
              sourceLineIndices: [0],
            },
            {
              id: 's2',
              kind: 'move_sequence',
              rawText: 'd4 exd4',
              pageNumber: 1,
              pdfPageNumber: 1,
              printedPageNumber: null,
              orderIndex: 1,
              sourceLineIndices: [1],
            },
            {
              id: 's3',
              kind: 'move_sequence',
              rawText: '2...Nf6',
              pageNumber: 1,
              pdfPageNumber: 1,
              printedPageNumber: null,
              orderIndex: 2,
              sourceLineIndices: [2],
            },
            {
              id: 's4',
              kind: 'move_sequence',
              rawText: '2.Ke5',
              pageNumber: 1,
              pdfPageNumber: 1,
              printedPageNumber: null,
              orderIndex: 3,
              sourceLineIndices: [3],
            },
          ],
        },
      ],
    },
    book
  );
  const mtLoose = convLoose.pgn.split('\n\n')[1].replace(/\{[^}]*\}/g, '').replace(/\*\s*$/, '').trim();
  assert.equal(mtLoose, '1.c4 e5');
  assert.deepEqual(
    convLoose.pendingItems.map((p) => p.rawText),
    ['d4 exd4', '2...Nf6', '2.Ke5']
  );
});

// ---------------------------------------------------------------------------
// 32. Confirmed complete knight/bishop figurine equivalences ONLY
// ---------------------------------------------------------------------------
test('32. Equivalencias confirmadas (N: ti), ltJ, l2J, tiJ, ttJ, 4J; B: A, i., i, j,) con texto original intacto', () => {
  const book: BookSource = {
    id: 'book_pgn_test',
    shortLabel: 'Test',
    title: 'Test Book',
    author: 'Mihail Marin',
    volume: 'Volumen 1',
    accentColor: '#C9A462',
  };

  const runMovetext = (raw: string) => {
    const segs = segmentPageText(raw, 1);
    const conv = convertChapterToPgn(
      {
        number: 'Prueba EQ',
        title: 'Equivalencias',
        startPage: 1,
        endPage: 1,
        sourceFormat: 'pdf_text',
        pages: [
          {
            pageNumber: 1,
            pdfPageNumber: 1,
            printedPageNumber: null,
            rawText: raw,
            charCount: raw.length,
            hasImages: false,
            imageCount: 0,
            needsOcr: false,
            title: 'PDF p. 1',
            segments: segs,
          },
        ],
      },
      book
    );
    const movetext = conv.pgn
      .split('\n\n')[1]
      .replace(/\{[^}]*\}/g, '')
      .replace(/\*\s*$/, '')
      .trim();
    return { movetext, conv, segs };
  };

  // Pruebas directas pedidas: l .c4=1.c4, ti)c6=Nc6, ltJf3=Nf3, l2Jf3=Nf3, Ag2=Bg2, i.c5=Bc5
  const r1 = runMovetext('l .c4 e5 2.g3 ti)c6 3.ltJf3 ti)f6 4.Ag2 i.c5');
  assert.equal(r1.movetext, '1.c4 e5 2.g3 Nc6 3.Nf3 Nf6 4.Bg2 Bc5');
  assert.equal(r1.segs[0].rawText, 'l .c4 e5 2.g3 ti)c6 3.ltJf3 ti)f6 4.Ag2 i.c5');
  assert.equal(r1.conv.pendingItems.length, 0);

  // Resto de equivalencias confirmadas: l2J, tiJ, ttJ, 4J, i, j,
  const r2 = runMovetext('1.c4 e5 2.g3 Nc6 3.l2Jf3 Nf6 4.Ag2 ic5');
  assert.equal(r2.movetext, '1.c4 e5 2.g3 Nc6 3.Nf3 Nf6 4.Bg2 Bc5');

  const r3 = runMovetext('1.c4 e5 2.g3 Nc6 3.tiJf3 Nf6 4.Ag2 j,c5');
  assert.equal(r3.movetext, '1.c4 e5 2.g3 Nc6 3.Nf3 Nf6 4.Bg2 Bc5');

  const r4 = runMovetext('1.c4 e5 2.g3 Nc6 3.ttJf3 Nf6 4.Ag2 Bc5');
  assert.equal(r4.movetext, '1.c4 e5 2.g3 Nc6 3.Nf3 Nf6 4.Bg2 Bc5');

  const r5 = runMovetext('1.c4 e5 2.g3 Nc6 3.4Jf3 Nf6 4.Ag2 Bc5');
  assert.equal(r5.movetext, '1.c4 e5 2.g3 Nc6 3.Nf3 Nf6 4.Bg2 Bc5');

  // Con captura "x": l2Jxd4 y i.xd4
  const rCap = runMovetext('1.e4 e5 2.ltJf3 Nc6 3.Bc4 i.c5 4.d4 exd4 5.l2Jxd4 i.xd4');
  assert.equal(rCap.movetext, '1.e4 e5 2.Nf3 Nc6 3.Bc4 Bc5 4.d4 exd4 5.Nxd4 Bxd4');

  // Símbolo NO confirmado (Cf3, \uFFFDf3) NO se traduce y detiene la línea
  const rUnk = runMovetext('1.c4 e5 2.g3 Nc6 3.Cf3 Nf6');
  assert.equal(rUnk.movetext, '1.c4 e5 2.g3 Nc6');
  assert.equal(rUnk.conv.pendingItems[0].rawText, '3.Cf3 Nf6');

  // Jugada con símbolo confirmado pero ILEGAL en la posición queda pendiente
  const rIll = runMovetext('1.c4 e5 2.g3 ti)e5');
  assert.equal(rIll.movetext, '1.c4 e5 2.g3');
  assert.equal(rIll.conv.pendingItems[0].rawText, 'ti)e5');

  // Texto explicativo con "i", "l" o "A" no se convierte ni se altera
  const proseSegs = segmentPageText('In this line I play a quiet idea before 1.c4.', 1);
  const proseBlock = proseSegs.find((s) => s.kind === 'explanatory_text');
  assert.ok(proseBlock);
  assert.equal(proseBlock.rawText, 'In this line I play a quiet idea before');
});

// ---------------------------------------------------------------------------
// 33. Pages 16 & 17: sibling branches 5.e3, 5.a3, 5.Nf3 after 4...Bc5,
//     with 5...d6 6.d3 O-O 7.O-O h6 8.a3 inside 5.Nf3 and user mainline choice
// ---------------------------------------------------------------------------
test('33. Páginas 16 y 17: tras 4...Bc5 aparecen 5.e3, 5.a3 y 5.Nf3 (con 5...d6 6.d3 O-O 7.O-O h6 8.a3 dentro de 5.Nf3) y elección manual de principal', () => {
  const book: BookSource = {
    id: 'marin-vol-1',
    shortLabel: 'Vol. 1',
    title: 'The English Opening — Vol. 1',
    author: 'Mihail Marin',
    volume: 'Volumen 1',
    accentColor: '#C9A462',
    isBuiltinMarin: true,
  };

  const chapterInput = {
    number: 'Cap. 1',
    title: 'Páginas 16 y 17',
    startPage: 16,
    endPage: 17,
    sourceFormat: 'pdf_text' as const,
    sourceFileName: 'marin_p16_17.pdf',
    pages: [
      {
        pageNumber: 16,
        pdfPageNumber: 16,
        printedPageNumber: '16',
        rawText: '1.c4 e5 2.g3 Nc6 3.Nc3 Nf6 4.Bg2 Bc5\n5.e3\n5.a3\n5.Nf3',
        charCount: 54,
        hasImages: false,
        imageCount: 0,
        needsOcr: false,
        title: 'PDF p. 16 · Libro p. 16',
        segments: segmentPageText(
          '1.c4 e5 2.g3 Nc6 3.Nc3 Nf6 4.Bg2 Bc5\n5.e3\n5.a3\n5.Nf3',
          16,
          { printedPageNumber: '16' }
        ),
      },
      {
        pageNumber: 17,
        pdfPageNumber: 17,
        printedPageNumber: '17',
        rawText: '5...d6 6.d3 O-O 7.O-O h6 8.a3',
        charCount: 29,
        hasImages: false,
        imageCount: 0,
        needsOcr: false,
        title: 'PDF p. 17 · Libro p. 17',
        segments: segmentPageText(
          '5...d6 6.d3 O-O 7.O-O h6 8.a3',
          17,
          { printedPageNumber: '17' }
        ),
      },
    ],
  };

  // Sin elección del usuario: NO se marca automáticamente la primera como principal
  const convUnchosen = convertChapterToPgn(chapterInput, book);
  assert.equal(convUnchosen.pendingItems.length, 0);
  assert.equal(convUnchosen.siblingChoices.length, 1);

  const choice = convUnchosen.siblingChoices[0];
  assert.equal(choice.afterMoveLabel, '4...Bc5');
  assert.equal(choice.moveNumber, 5);
  assert.equal(choice.turn, 'w');
  assert.equal(choice.selectedSan, null, 'No debe elegir automáticamente 5.e3 como principal');
  assert.deepEqual(
    choice.branches.map((b) => b.label),
    ['5.e3', '5.a3', '5.Nf3']
  );
  assert.equal(
    choice.branches.find((b) => b.san === 'Nf3')?.preview,
    '5.Nf3 d6 6.d3 O-O 7.O-O h6 8.a3'
  );
  assert.equal(convUnchosen.canGenerateDefinitivePgn, false);
  assert.ok(convUnchosen.pgn.includes('[%choice_pending 5.e3 | 5.a3 | 5.Nf3]'));

  // Verificar el árbol parseado: tras 4...Bc5 hay 3 hermanos y bajo 5.Nf3 cuelgan 5...d6 6.d3 O-O 7.O-O h6 8.a3
  const parsedUnchosen = parsePgnText(convUnchosen.pgn, { sourceId: book.id });
  assert.equal(parsedUnchosen.integrityReport.needsReview, false);

  // Caminar hasta 4...Bc5 (8 medios movimientos)
  let cur = parsedUnchosen.lines[0].rootNodes[0]; // 1.c4
  for (let ply = 1; ply < 8; ply++) {
    if (ply === 7) break;
    cur = cur.children[0];
  }
  const after4Bc5 = cur.children[0];
  assert.equal(after4Bc5.san, 'Bc5');
  assert.deepEqual(
    after4Bc5.children.map((c) => c.san),
    ['e3', 'a3', 'Nf3']
  );
  const nf3Node = after4Bc5.children.find((c) => c.san === 'Nf3')!;
  const nf3Line: string[] = [];
  let walk = nf3Node.children[0];
  while (walk) {
    nf3Line.push(walk.san);
    walk = walk.children[0];
  }
  assert.deepEqual(nf3Line, ['d6', 'd3', 'O-O', 'O-O', 'h6', 'a3']);

  // Cuando el usuario marca 5.Nf3 como línea principal con el botón:
  const convChosen = convertChapterToPgn(chapterInput, book, {
    mainlineSelections: { [choice.choiceKey]: 'Nf3' },
  });
  assert.equal(convChosen.siblingChoices[0].selectedSan, 'Nf3');
  assert.equal(convChosen.canGenerateDefinitivePgn, true);
  assert.equal(convChosen.pgn.includes('[%choice_pending'), false);
  const parsedChosen = parsePgnText(convChosen.pgn, { sourceId: book.id });
  const chosenAfter4Bc5 = (() => {
    let n = parsedChosen.lines[0].rootNodes[0];
    for (let i = 0; i < 7; i++) n = n.children[0];
    return n;
  })();
  assert.equal(chosenAfter4Bc5.san, 'Bc5');
  assert.deepEqual(
    chosenAfter4Bc5.children.map((c) => c.san),
    ['Nf3', 'e3', 'a3'],
    'Al elegir 5.Nf3, pasa a encabezar la bifurcación manteniendo 5.e3 y 5.a3 como hermanas'
  );

  // Si aparece una jugada cuya variante/posición no existe, queda pendiente sin adivinar
  const convAmbig = convertChapterToPgn(
    {
      ...chapterInput,
      pages: [
        ...chapterInput.pages,
        {
          pageNumber: 18,
          pdfPageNumber: 18,
          printedPageNumber: '18',
          rawText: '12.Kh1',
          charCount: 6,
          hasImages: false,
          imageCount: 0,
          needsOcr: false,
          title: 'PDF p. 18',
          segments: segmentPageText('12.Kh1', 18),
        },
      ],
    },
    book,
    { mainlineSelections: { [choice.choiceKey]: 'Nf3' } }
  );
  assert.equal(convAmbig.pendingItems.length, 1);
  assert.equal(convAmbig.pendingItems[0].rawText, '12.Kh1');
  assert.equal(convAmbig.canGenerateDefinitivePgn, false);
});

// ---------------------------------------------------------------------------
// 34. Zero castling (0-0 / 0-0-0), alternative move-order prose keeping 6.d3
//     intact, isolating "Marin - Bondre" (pp. 18-20), resuming at 7...h6 & 8.a3
// ---------------------------------------------------------------------------
test('34. Enroque con ceros (6.0-0 0-0 7.d3 / 6... 0-0 7.0-0), alternativa sin cortar 6.d3, Marin - Bondre aparte y continuación 7...h6 8.a3', () => {
  const book: BookSource = {
    id: 'marin-vol-1',
    shortLabel: 'Vol. 1',
    title: 'The English Opening — Vol. 1',
    author: 'Mihail Marin',
    volume: 'Volumen 1',
    accentColor: '#C9A462',
    isBuiltinMarin: true,
  };

  const p16Text = '1.c4 e5 2.g3 Nc6 3.Nc3 Nf6 4.Bg2 Bc5\n5.e3\n5.a3\n5.Nf3';
  const p17Text = [
    '5...d6 6.d3',
    '6.0-0 0-0 7.d3 is another possible move',
    'order.',
    '6... 0-0 7.0-0',
  ].join('\n');
  const p18Text = [
    'Marin - Bondre',
    '1.c4 e5 2.g3 Nc6 3.Nc3 Nf6 4.Bg2 Bb4 5.Nd5 O-O',
  ].join('\n');
  const p19Text = '6.a3 Bd6 7.d3 Nxd5 8.cxd5 Ne7';
  const p20Text = '9.Nf3 c6 10.dxc6 bxc6 1-0';
  const p21Text = "Let's start with 7...h6\n8.a3";

  const makePage = (num: number, text: string) => ({
    pageNumber: num,
    pdfPageNumber: num,
    printedPageNumber: String(num),
    rawText: text,
    charCount: text.length,
    hasImages: false,
    imageCount: 0,
    needsOcr: false,
    title: `PDF p. ${num} · Libro p. ${num}`,
    segments: segmentPageText(text, num, { printedPageNumber: String(num) }),
  });

  const chapterInput = {
    number: 'Cap. 1',
    title: '5.Nf3 con enroque en ceros y partida aparte',
    startPage: 16,
    endPage: 21,
    sourceFormat: 'pdf_text' as const,
    sourceFileName: 'marin_p16_21.pdf',
    pages: [
      makePage(16, p16Text),
      makePage(17, p17Text),
      makePage(18, p18Text),
      makePage(19, p19Text),
      makePage(20, p20Text),
      makePage(21, p21Text),
    ],
  };

  // Primero sin elegir principal en 5.x para confirmar la estructura base
  const convUnchosen = convertChapterToPgn(chapterInput, book);
  assert.equal(convUnchosen.siblingChoices.length, 1, 'Solo la bifurcación 5.e3 / 5.a3 / 5.Nf3 pide elección manual');
  const choice5 = convUnchosen.siblingChoices[0];
  assert.equal(choice5.afterMoveLabel, '4...Bc5');

  // Los bloques y texto de Marin - Bondre deben quedar pendientes (aparte), nunca mezclados ni perdidos
  assert.equal(convUnchosen.pendingItems.length, 5);
  assert.ok(
    convUnchosen.pendingItems.every((item) => item.reason.includes('Marin - Bondre')),
    'Todas las jugadas y textos de Marin - Bondre deben quedar identificados como partida aparte'
  );
  assert.equal(convUnchosen.pgn.includes('Bb4'), false, 'No debe mezclar 4...Bb4 de Marin - Bondre');
  assert.equal(convUnchosen.pgn.includes('Nd5'), false, 'No debe mezclar 5.Nd5 de Marin - Bondre');
  assert.equal(convUnchosen.pgn.includes('cxd5'), false, 'No debe mezclar 8.cxd5 de Marin - Bondre');

  // Con 5.Nf3 elegida como principal
  const conv = convertChapterToPgn(chapterInput, book, {
    mainlineSelections: { [choice5.choiceKey]: 'Nf3' },
  });

  // No deben aparecer enroques escritos con ceros en el PGN generado
  assert.equal(conv.pgn.includes('0-0'), false, 'Los enroques 0-0 deben normalizarse a O-O');

  const parsed = parsePgnText(conv.pgn, { sourceId: book.id });
  assert.equal(parsed.integrityReport.needsReview, false, 'El PGN generado debe parsear sin errores');

  // Navegar: 1.c4 e5 2.g3 Nc6 3.Nc3 Nf6 4.Bg2 Bc5 5.Nf3 d6
  let n = parsed.lines[0].rootNodes[0]; // 1.c4
  for (let i = 0; i < 9; i++) {
    n = n.children[0];
  }
  assert.equal(n.san, 'd6');

  // Bajo 5...d6: 6.d3 es la línea que continúa y 6.O-O (6.0-0 0-0 7.d3) es alternativa aparte
  assert.deepEqual(
    n.children.map((c) => c.san),
    ['d3', 'O-O'],
    '6.d3 debe mantenerse como principal y 6.O-O como alternativa'
  );

  // Verificar la alternativa 6.O-O O-O 7.d3
  const alt6OO = n.children[1];
  assert.equal(alt6OO.san, 'O-O');
  assert.equal(alt6OO.children[0]?.san, 'O-O');
  assert.equal(alt6OO.children[0]?.children[0]?.san, 'd3');

  // Verificar la línea que continúa tras 6.d3: 6...O-O 7.O-O 7...h6 8.a3
  const mainLineAfter6d3: string[] = [];
  let walk = n.children[0]; // 6.d3
  while (walk) {
    mainLineAfter6d3.push(walk.san);
    walk = walk.children[0];
  }
  assert.deepEqual(
    mainLineAfter6d3,
    ['d3', 'O-O', 'O-O', 'h6', 'a3'],
    'La línea de 5.Nf3 debe continuar con 6.d3 O-O 7.O-O h6 8.a3'
  );

  // También sin resultado "1-0" en Marin - Bondre, "Let's start with 7...h6" debe retomar limpiamente
  const noResultInput = {
    ...chapterInput,
    pages: chapterInput.pages.map((p) =>
      p.pdfPageNumber === 20 ? makePage(20, '9.Nf3 c6 10.dxc6 bxc6') : p
    ),
  };
  const convNoResult = convertChapterToPgn(noResultInput, book, {
    mainlineSelections: { [choice5.choiceKey]: 'Nf3' },
  });
  assert.equal(convNoResult.pgn.includes('Bb4'), false);
  const parsedNoResult = parsePgnText(convNoResult.pgn, { sourceId: book.id });
  let nr = parsedNoResult.lines[0].rootNodes[0];
  for (let i = 0; i < 9; i++) nr = nr.children[0];
  const nrLine: string[] = [];
  let w2 = nr.children[0];
  while (w2) {
    nrLine.push(w2.san);
    w2 = w2.children[0];
  }
  assert.deepEqual(nrLine, ['d3', 'O-O', 'O-O', 'h6', 'a3']);

  // Texto original con ceros se conserva intacto en los bloques extraídos
  const rawP17Joined = chapterInput.pages[1].segments.map((s) => s.rawText).join(' ');
  assert.ok(rawP17Joined.includes('6.0-0 0-0 7.d3'));
  assert.ok(rawP17Joined.includes('6... 0-0 7.0-0'));

  // Una línea que empieza por "6... 0-0 7.0-0" en el margen superior no debe clasificarse como encabezado
  const headerCheck = segmentPdfLines(
    [
      {
        text: '6... 0-0 7.0-0',
        y: 904,
        xMin: 40,
        xMax: 160,
        fontSize: 10,
        fontNames: ['Times-Roman'],
        isBold: false,
        isInTopMargin: true,
        isInBottomMargin: false,
        hasFigurineFont: false,
        hasInvalidGlyph: false,
        runs: [],
      },
    ],
    17,
    { medianFontSize: 10 }
  );
  assert.equal(headerCheck.segments[0]?.kind, 'move_sequence');
  assert.equal(headerCheck.segments[0]?.rawText, '6... 0-0 7.0-0');
});

// ---------------------------------------------------------------------------
// 35. Real 8-page PDF integration test: Inglesa_E5__16-23__c9cad9bf.pdf
//     Verifies the exact app pipeline (pdfjs -> reconstructPdfLinesFromRawItems
//     -> segmentPdfLines -> convertChapterToPgn -> parsePgnText) extracts
//     5.Nf3 d6 6.d3 O-O 7.O-O h6 8.a3 (plus 6.O-O O-O 7.d3 alternative and
//     8...a6 / 8...a5), keeps "1--0" and "7...h6." handled, and keeps
//     Marin - Bondre (visually Marin - Boudre) separated.
// ---------------------------------------------------------------------------
async function runRealPdfTest() {
  const name =
    '35. PDF real (8 páginas): 5.Nf3 d6 6.d3 O-O 7.O-O h6 8.a3 con alternativa 6.O-O O-O 7.d3, Marin - Boudre aparte y "1--0" / "7...h6."';
  try {
    const pdfPath = path.resolve(
      process.cwd(),
      'public/assets/aistudio/Inglesa_E5__16-23__c9cad9bf.pdf'
    );
    const data = new Uint8Array(fs.readFileSync(pdfPath));
    const pdf = await pdfjsLib.getDocument({ data, useSystemFonts: true }).promise;
    assert.equal(pdf.numPages, 8);

    const pages = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const vp = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent({ disableNormalization: true });
      const styles = (tc.styles ?? {}) as Record<string, { fontFamily?: string }>;
      const inputs = tc.items.filter((it) => 'str' in it) as Parameters<
        typeof reconstructPdfLinesFromRawItems
      >[0];
      const recon = reconstructPdfLinesFromRawItems(inputs, styles, vp.height || 792);
      const segRes = segmentPdfLines(recon.pdfLines, p, {
        medianFontSize: recon.medianFontSize,
      });
      pages.push({
        pageNumber: p,
        pdfPageNumber: p,
        printedPageNumber: segRes.printedPageNumber,
        rawText: recon.pdfLines.map((l) => l.text).join('\n'),
        charCount: recon.pdfLines.map((l) => l.text).join('').length,
        hasImages: false,
        imageCount: 0,
        needsOcr: false,
        title: segRes.printedPageNumber
          ? `PDF p. ${p} · Libro p. ${segRes.printedPageNumber}`
          : `PDF p. ${p}`,
        segments: segRes.segments,
      });
    }

    const book: BookSource = {
      id: 'marin-vol-1',
      shortLabel: 'Vol. 1',
      title: 'The English Opening - Vol. 1',
      author: 'Mihail Marin',
      volume: 'Volumen 1',
      accentColor: '#C9A462',
      isBuiltinMarin: true,
    };

    const convUnchosen = convertChapterToPgn(
      {
        number: 'Ch 2',
        title: 'Karpov Variation',
        startPage: 1,
        endPage: 8,
        sourceFormat: 'pdf_text',
        sourceFileName: 'Inglesa_E5__16-23__c9cad9bf.pdf',
        pages,
      },
      book
    );

    const choice5 = convUnchosen.siblingChoices.find((c) => c.afterMoveLabel === '4...Bc5');
    assert.ok(choice5, 'Debe detectar la bifurcación tras 4...Bc5');

    const conv = convertChapterToPgn(
      {
        number: 'Ch 2',
        title: 'Karpov Variation',
        startPage: 1,
        endPage: 8,
        sourceFormat: 'pdf_text',
        sourceFileName: 'Inglesa_E5__16-23__c9cad9bf.pdf',
        pages,
      },
      book,
      { mainlineSelections: { [choice5.choiceKey]: 'Nf3' } }
    );

    // La partida de ejemplo (OCR: "Marin - Bondre") no debe mezclarse
    assert.equal(conv.pgn.includes('22...cxd5'), false);
    assert.equal(conv.pgn.includes('36.Bxe4'), false);
    assert.ok(
      conv.pendingItems.some((item) => item.reason.includes('Marin - Bondre')),
      'Las jugadas de Marin - Boudre/Bondre deben quedar aparte en pendingItems'
    );

    const parsed = parsePgnText(conv.pgn, { sourceId: book.id });
    assert.equal(parsed.integrityReport.needsReview, false);

    // Caminar hasta 5.Nf3 (noveno medio movimiento)
    let cur = parsed.lines[0].rootNodes[0]; // 1.c4
    for (let i = 0; i < 8; i++) {
      cur = cur.children[0];
    }
    assert.equal(cur.san, 'Nf3');

    const seq: string[] = [cur.san];
    let walk = cur.children[0];
    while (walk) {
      seq.push(walk.san);
      walk = walk.children[0];
    }
    assert.deepEqual(
      seq.slice(0, 7),
      ['Nf3', 'd6', 'd3', 'O-O', 'O-O', 'h6', 'a3'],
      'Desde el PDF real, 5.Nf3 debe continuar con 5...d6 6.d3 O-O 7.O-O h6 8.a3'
    );

    // Comprobar que 6.O-O O-O 7.d3 sigue como alternativa bajo 5...d6
    const node5d6 = cur.children[0];
    assert.equal(node5d6.san, 'd6');
    assert.deepEqual(
      node5d6.children.map((c) => c.san),
      ['d3', 'O-O']
    );

    // Comprobar que 8...a6 y 8...a5 cuelgan de 8.a3
    let node8a3 = node5d6.children[0]; // 6.d3
    for (let i = 0; i < 4; i++) {
      node8a3 = node8a3.children[0];
    }
    assert.equal(node8a3.san, 'a3');
    assert.deepEqual(
      node8a3.children.map((c) => c.san),
      ['a6', 'a5']
    );

    // Comprobar que al pulsar 8.a3 aparece el comentario literal y su página de origen
    assert.ok(
      node8a3.commentAfter.some((c) =>
        c.includes('This is the natural start of the queenside expansion.')
      ),
      '8.a3 debe incluir el comentario literal "This is the natural start of the queenside expansion."'
    );
    assert.ok(
      conv.pgn.includes(
        '8.a3 {[%page Libro p. 3 (PDF p. 7)] This is the natural start of the queenside expansion.}'
      ),
      'El comentario de 8.a3 debe conservar su página de origen (PDF p. 7)'
    );

    // Comprobar el comentario de la alternativa 6.O-O O-O 7.d3
    const alt7d3 = node5d6.children[1]?.children[0]?.children[0];
    assert.equal(alt7d3?.san, 'd3');
    assert.ok(
      alt7d3?.commentAfter.some((c) => c.includes('is another possible move order.')),
      '7.d3 dentro de la alternativa debe conservar su comentario literal'
    );

    // Comprobar contabilidad exacta de bloques explicativos (sin perder ninguno)
    assert.equal(
      conv.commentStats.associatedExplanatoryBlocks +
        conv.commentStats.pendingExplanatoryBlocks,
      conv.commentStats.totalExplanatoryBlocks
    );
    assert.ok(conv.commentStats.totalExplanatoryBlocks > 0);
    assert.ok(conv.commentStats.associatedExplanatoryBlocks > 0);
    assert.ok(
      conv.pendingItems.some(
        (it) =>
          it.reason.includes('Marin - Bondre') &&
          it.reason.includes('texto conservado sin mezclar')
      ),
      'El texto de Marin - Boudre/Bondre debe conservarse como pendiente'
    );

    // Comprobar que los textos originales "1--0" y "7...h6." se conservan sin alterar
    assert.ok(pages[5].segments.some((s) => s.rawText === '1--0'));
    assert.ok(pages[6].segments.some((s) => s.rawText === '7...h6.'));

    results.push({ name, passed: true });
  } catch (err) {
    results.push({
      name,
      passed: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

runRealPdfTest().then(() => {
  // Print summary report
  let failed = 0;
  for (const r of results) {
    if (r.passed) {
      console.log(`PASS: ${r.name}`);
    } else {
      failed++;
      console.error(`FAIL: ${r.name}\n  -> ${r.error}`);
    }
  }

  console.log(`\nTotal: ${results.length} pruebas | Superadas: ${results.length - failed} | Fallidas: ${failed}`);
  if (failed > 0) {
    process.exit(1);
  }
});
