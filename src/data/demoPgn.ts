import type { BookSource, DatabaseState } from '../types/database';
import { parsePgnText } from '../lib/pgnParser';

/**
 * The three Marin book volumes are intentionally created EMPTY so that no
 * theoretical recommendations, chapters, or pages are fabricated. The user
 * will populate them with real PGN files extracted/transcribed from the books.
 *
 * A separate technical demo source ("Prueba") is included strictly to verify
 * the nested RAV PGN parser, comments, NAGs, and cross-source transposition
 * merging in the interactive preview.
 */
export const DEFAULT_SOURCES: BookSource[] = [
  {
    id: 'marin-vol-1',
    shortLabel: 'Vol. 1',
    title: 'The English Opening — Vol. 1',
    author: 'Mihail Marin',
    volume: 'Volumen 1',
    subtitle: 'Pendiente de importar PGN del libro',
    accentColor: '#C9A462',
    isBuiltinMarin: true,
  },
  {
    id: 'marin-vol-2',
    shortLabel: 'Vol. 2',
    title: 'The English Opening — Vol. 2',
    author: 'Mihail Marin',
    volume: 'Volumen 2',
    subtitle: 'Pendiente de importar PGN del libro',
    accentColor: '#7DA2D6',
    isBuiltinMarin: true,
  },
  {
    id: 'marin-vol-3',
    shortLabel: 'Vol. 3',
    title: 'The English Opening — Vol. 3',
    author: 'Mihail Marin',
    volume: 'Volumen 3',
    subtitle: 'Pendiente de importar PGN del libro',
    accentColor: '#8FB996',
    isBuiltinMarin: true,
  },
  {
    id: 'demo-test',
    shortLabel: 'Prueba',
    title: 'PGN de prueba (Verificación técnica)',
    author: 'Datos de demostración',
    volume: 'Archivo de prueba',
    subtitle: 'Ejemplo técnico con ramificaciones anidadas — no procede de Marin',
    accentColor: '#B398B8',
    isDemo: true,
  },
];

/**
 * Strictly technical PGN test fixture with 3 levels of nested RAV branching,
 * pre- and post-move comments, NAGs, and a deliberate transposition between two
 * entries to verify the lossless parser and multi-source position index.
 */
export const DEMO_TEST_PGN = `[Event "Prueba 1: Ramificaciones anidadas (no es teoría de Marin)"]
[Site "Verificación del parser PGN"]
[Date "2026.12.22"]
[White "Ejemplo"]
[Black "Rama A"]
[Book "PGN de prueba (Verificación técnica)"]
[Chapter "Prueba A — Estructura 1.c4 e5"]
[Page "Demo 1"]
[Result "*"]

{Comentario inicial de prueba: esta entrada sirve únicamente para comprobar el árbol jerárquico, las subvariantes anidadas y los comentarios antes y después de jugada. No contiene análisis atribuido a Mihail Marin.}
1. c4 {Movimiento inicial de la Apertura Inglesa. Este comentario verifica la conservación íntegra del texto.} e5 $146
(1... Nf6 {Variante de nivel 1 (ejemplo de respuesta alternativa tras 1. c4).} 2. Nc3 e5
  (2... g6 {Subvariante de nivel 2 dentro de 1...Nf6.} 3. g3 Bg7 4. Bg2 O-O
    (4... d6 {Subvariante de nivel 3 para probar anidamiento profundo.} 5. d3 O-O 6. Nf3)
  5. Nf3 d6 6. O-O)
3. Nf3 {Transposición intencionada de prueba: alcanza la misma posición que la rama principal 1.c4 e5 2.Nc3 Nf6 3.Nf3.} Nc6)
(1... c5 {Otra variante de nivel 1: prueba que múltiples hermanos se conservan en el orden exacto del PGN.} 2. Nc3 Nc6 3. g3 g6 4. Bg2 Bg7)
2. Nc3 Nf6
(2... Nc6 {Alternativa de nivel 1 en la jugada 2.} 3. g3 g6 4. Bg2 Bg7
  (4... d6 {Subvariante de nivel 2 tras 2...Nc6.} 5. d3 Be6 6. Nf3))
3. Nf3 {Posición de transposición de prueba: si llegas aquí por 1.c4 Nf6 2.Nc3 e5 3.Nf3 verás ambas procedencias juntas.} Nc6 4. g3 Bb4!?
{Ejemplo de comentario tras un glifo de anotación (!?).}
5. Bg2 O-O 6. O-O e4 7. Ng5 Bxc3 8. bxc3 Re8 9. f3 exf3 10. Nxf3 *

[Event "Prueba 2: Segunda entrada para verificar fusión de transposición"]
[Site "Verificación del parser PGN"]
[Date "2026.12.22"]
[White "Ejemplo"]
[Black "Rama B"]
[Book "PGN de prueba (Verificación técnica)"]
[Chapter "Prueba B — Orden 1.c4 Nf6"]
[Page "Demo 2"]
[Result "*"]

{Segunda entrada de prueba independiente. Su única función es comprobar que dos archivos o líneas distintos se fusionan por posición (FEN) sin perder la procedencia de cada capítulo.}
1. c4 Nf6 2. Nc3 e5 3. Nf3 {Esta jugada alcanza el mismo FEN que la línea "Prueba A" mediante distinto orden de jugadas. En el panel derecho deben aparecer ambas entradas conservando su capítulo y página.} Nc6 4. g3 d5 5. cxd5 Nxd5 6. Bg2 Nb6 *
`;

export function createInitialDatabaseState(): DatabaseState {
  const parsed = parsePgnText(DEMO_TEST_PGN, {
    sourceId: 'demo-test',
    defaultChapter: 'Prueba técnica',
    defaultPage: 'Demo',
  });

  return {
    version: 1,
    sources: [...DEFAULT_SOURCES],
    lines: parsed.lines,
  };
}
