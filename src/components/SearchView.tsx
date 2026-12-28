import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Chess, type Square } from 'chess.js';
import { Chessboard, type PieceDropHandlerArgs, type SquareHandlerArgs } from 'react-chessboard';
import {
  ArrowRight,
  Dumbbell,
  FlipVertical2,
  GitBranch,
  RotateCcw,
  Search,
  Star,
  Undo2,
  X,
} from 'lucide-react';
import type {
  BoardThemeId,
  BookSource,
  ChapterRecord,
  ImportedLine,
  LineStudyMeta,
  MasteryStatus,
  VariationNode,
} from '../types/database';
import {
  STANDARD_STARTING_FEN,
  getLegalPromotion,
  normalizeFen,
  parseMoveSequence,
} from '../lib/chessUtils';
import {
  buildSearchIndex,
  normalizeSearchText,
  runSearch,
  type SearchMatchKind,
} from '../lib/searchIndex';
import { buildDatabaseIndex, queryPosition } from '../lib/databaseIndex';
import { mergeLinesByChapter } from '../lib/chapterTreeMerger';
import {
  detectSearchQueryMode,
  getLineMoveOrderToNode,
} from '../lib/searchQueryDetector';
import { BOARD_THEMES, MASTERY_OPTIONS, getMasteryMeta } from '../lib/studyHelpers';

interface SearchViewProps {
  sources: BookSource[];
  chapters: ChapterRecord[];
  lines: ImportedLine[];
  lineMeta?: Record<string, LineStudyMeta>;
  boardTheme?: BoardThemeId;
  initialVolumeId?: string | null;
  onClearInitialVolume?: () => void;
  onUpdateLineStudyMeta?: (lineId: string, patch: Partial<LineStudyMeta>) => void;
  onOpenInStudy: (line: ImportedLine, targetNode: VariationNode | null) => void;
  onTrainLine?: (line: ImportedLine, targetNode: VariationNode | null) => void;
  onGoToLibrary: () => void;
}

const MATCH_KIND_LABELS: Record<SearchMatchKind, { label: string; colorClass: string }> = {
  position: { label: 'Posición exacta', colorClass: 'text-[#8ED0AC]' },
  comment: { label: 'Comentario', colorClass: 'text-[#7DA2D6]' },
  header: { label: 'Etiqueta / Jugador', colorClass: 'text-[#D8B779]' },
  chapter: { label: 'Capítulo', colorClass: 'text-[#9BA3B4]' },
};

function renderHighlightedText(text: string, rawQuery: string): ReactNode {
  const tokens = normalizeSearchText(rawQuery)
    .split(' ')
    .filter((t) => t.length >= 2);
  if (tokens.length === 0 || !text) return text;

  // Build accent-insensitive index mapping from normalized chars back to original indices
  const origChars = Array.from(text);
  const normChars: string[] = [];
  const normToOrig: number[] = [];

  origChars.forEach((ch, origIdx) => {
    const norm = ch
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    for (const nc of norm) {
      normChars.push(nc);
      normToOrig.push(origIdx);
    }
  });

  const normStr = normChars.join('');
  const ranges: Array<[number, number]> = [];

  for (const token of tokens) {
    let fromIdx = 0;
    while (fromIdx < normStr.length) {
      const found = normStr.indexOf(token, fromIdx);
      if (found === -1) break;
      const startOrig = normToOrig[found];
      const endOrig = normToOrig[found + token.length - 1] + 1;
      ranges.push([startOrig, endOrig]);
      fromIdx = found + token.length;
    }
  }

  if (ranges.length === 0) return text;

  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (!last || r[0] > last[1]) merged.push([r[0], r[1]]);
    else last[1] = Math.max(last[1], r[1]);
  }

  const parts: ReactNode[] = [];
  let cursor = 0;
  merged.forEach(([start, end], i) => {
    if (start > cursor) {
      parts.push(text.slice(cursor, start));
    }
    parts.push(
      <mark
        key={`${start}-${end}-${i}`}
        className="rounded-[2px] bg-[#C9A462]/28 px-0.5 text-[#F4EBD7]"
      >
        {text.slice(start, end)}
      </mark>
    );
    cursor = end;
  });
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return parts;
}

export function SearchView({
  sources,
  chapters,
  lines,
  lineMeta = {},
  boardTheme = 'slate',
  initialVolumeId,
  onClearInitialVolume,
  onUpdateLineStudyMeta,
  onOpenInStudy,
  onTrainLine,
  onGoToLibrary,
}: SearchViewProps) {
  const themeConfig = BOARD_THEMES[boardTheme] ?? BOARD_THEMES.slate;
  const [volumeId, setVolumeId] = useState<string>('all');
  const [chapterKey, setChapterKey] = useState<string>('all');
  const [query, setQuery] = useState<string>('');
  const [onlyFavorites, setOnlyFavorites] = useState<boolean>(false);
  const [masteryFilter, setMasteryFilter] = useState<'all' | MasteryStatus>('all');

  useEffect(() => {
    if (!initialVolumeId) return;
    setVolumeId(initialVolumeId);
    setChapterKey('all');
    onClearInitialVolume?.();
  }, [initialVolumeId, onClearInitialVolume]);

  // Optional mini-board position filter
  const [usePositionFilter, setUsePositionFilter] = useState<boolean>(false);
  const [boardFens, setBoardFens] = useState<string[]>([STANDARD_STARTING_FEN]);
  const [boardMoves, setBoardMoves] = useState<string[]>([]);
  const [selectedSquare, setSelectedSquare] = useState<string | null>(null);
  const [orientation, setOrientation] = useState<'white' | 'black'>('white');
  const [sanInput, setSanInput] = useState<string>('');
  const [sanError, setSanError] = useState<string | null>(null);

  const currentBoardFen = boardFens[boardFens.length - 1] ?? STANDARD_STARTING_FEN;
  const currentNormFen = useMemo(() => normalizeFen(currentBoardFen), [currentBoardFen]);

  const searchIndex = useMemo(
    () => buildSearchIndex(sources, chapters, lines),
    [sources, chapters, lines]
  );

  // Global normalized-FEN index covering all unified chapters (mainlines + all subvariations)
  const unifiedLines = useMemo(() => mergeLinesByChapter(lines), [lines]);
  const globalFenIndex = useMemo(
    () =>
      buildDatabaseIndex(
        sources,
        unifiedLines,
        new Set(sources.map((s) => s.id))
      ),
    [sources, unifiedLines]
  );

  const detectedQuery = useMemo(() => detectSearchQueryMode(query), [query]);

  // Active normalized FEN for transposition search (auto-detected from main box OR mini-board)
  const activePositionQuery = useMemo(() => {
    if (detectedQuery.mode === 'fen' || detectedQuery.mode === 'san') {
      return {
        normalizedFen: detectedQuery.normalizedFen,
        inputUciOrder: detectedQuery.inputUciOrder,
        source: detectedQuery.mode,
        label: detectedQuery.displayLabel,
      };
    }
    if (usePositionFilter) {
      return {
        normalizedFen: currentNormFen,
        inputUciOrder: null as string[] | null,
        source: 'board' as const,
        label: currentNormFen,
      };
    }
    return null;
  }, [detectedQuery, usePositionFilter, currentNormFen]);

  const positionSearchResults = useMemo(() => {
    if (!activePositionQuery) return null;
    const record = queryPosition(globalFenIndex, activePositionQuery.normalizedFen);
    if (!record.isDocumented) {
      return { record, items: [] };
    }

    const recommended = record.continuations.map((c) => c.san);
    const seen = new Set<string>();
    const items: Array<{
      key: string;
      line: ImportedLine;
      targetNode: VariationNode | null;
      volumeLabel: string;
      volumeAccent: string;
      chapterLabel: string;
      pageLabel: string;
      eventLabel: string;
      moveOrderText: string;
      isTransposition: boolean;
      recommended: string[];
    }> = [];

    for (const entry of record.arrivingEntries) {
      if (volumeId !== 'all' && entry.source.id !== volumeId) continue;
      if (chapterKey !== 'all') {
        const ch = (entry.effectiveChapter || '').toLowerCase();
        if (!ch.includes(chapterKey.toLowerCase()) && `${entry.source.id}::${entry.effectiveChapter}` !== chapterKey) {
          // Match normalized chapter key loosely against SearchView dropdown key
          const normKey = chapterKey.split('::').pop()?.toLowerCase() ?? chapterKey.toLowerCase();
          if (!ch.includes(normKey)) continue;
        }
      }
      const meta = lineMeta[entry.line.id];
      if (onlyFavorites && !meta?.favorite) continue;
      if (masteryFilter !== 'all' && (meta?.mastery ?? 'unseen') !== masteryFilter) continue;

      const dedupKey = `${entry.line.id}::${entry.node?.id ?? 'root'}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      const { moveOrderText, uciOrder } = getLineMoveOrderToNode(entry.line, entry.node);
      const isTransposition = activePositionQuery.inputUciOrder
        ? uciOrder.join(',') !== activePositionQuery.inputUciOrder.join(',')
        : record.isTransposition;

      items.push({
        key: dedupKey,
        line: entry.line,
        targetNode: entry.node,
        volumeLabel: entry.source.shortLabel || entry.source.title,
        volumeAccent: entry.source.accentColor || '#C9A462',
        chapterLabel: entry.effectiveChapter || entry.line.title,
        pageLabel: entry.effectivePage || '',
        eventLabel: entry.line.title || entry.effectiveChapter,
        moveOrderText,
        isTransposition,
        recommended,
      });
    }

    return { record, items };
  }, [
    activePositionQuery,
    globalFenIndex,
    volumeId,
    chapterKey,
    lineMeta,
    onlyFavorites,
    masteryFilter,
  ]);

  // Ordered volume options (prioritize Marin Vol 1/2/3 first)
  const volumeOptions = useMemo(() => {
    const order = ['marin-vol-1', 'marin-vol-2', 'marin-vol-3'];
    return [...searchIndex.volumes].sort((a, b) => {
      const ia = order.indexOf(a.id);
      const ib = order.indexOf(b.id);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return 0;
    });
  }, [searchIndex.volumes]);

  const availableChapters = useMemo(() => {
    if (volumeId === 'all') return searchIndex.allChapters;
    return searchIndex.chaptersByVolume.get(volumeId) ?? [];
  }, [searchIndex, volumeId]);

  const rawResults = useMemo(
    () =>
      runSearch(searchIndex, {
        volumeId,
        chapterKey,
        query,
        positionFen: usePositionFilter ? currentNormFen : null,
      }),
    [searchIndex, volumeId, chapterKey, query, usePositionFilter, currentNormFen]
  );

  const results = useMemo(() => {
    return rawResults.filter((item) => {
      const meta = lineMeta[item.line.id];
      if (onlyFavorites && !meta?.favorite) return false;
      if (masteryFilter !== 'all' && (meta?.mastery ?? 'unseen') !== masteryFilter) return false;
      return true;
    });
  }, [rawResults, lineMeta, onlyFavorites, masteryFilter]);

  const hasActiveFilters =
    volumeId !== 'all' ||
    chapterKey !== 'all' ||
    query.trim().length > 0 ||
    usePositionFilter ||
    onlyFavorites ||
    masteryFilter !== 'all';

  const legalMovesFromSelected = useMemo(() => {
    if (!selectedSquare) return [];
    try {
      const chess = new Chess(currentBoardFen);
      return chess.moves({ square: selectedSquare as Square, verbose: true });
    } catch {
      return [];
    }
  }, [currentBoardFen, selectedSquare]);

  const squareStyles = useMemo(() => {
    const styles: Record<string, React.CSSProperties> = {};
    if (selectedSquare) {
      styles[selectedSquare] = { backgroundColor: 'rgba(95, 184, 138, 0.42)' };
    }
    for (const move of legalMovesFromSelected) {
      const isCapture = Boolean(move.captured);
      styles[move.to] = {
        ...styles[move.to],
        backgroundImage: isCapture
          ? 'radial-gradient(circle, transparent 58%, rgba(20, 24, 30, 0.48) 60%)'
          : 'radial-gradient(circle, rgba(20, 24, 30, 0.36) 20%, transparent 22%)',
      };
    }
    return styles;
  }, [selectedSquare, legalMovesFromSelected]);

  const applyBoardMove = (from: string, to: string): boolean => {
    try {
      const chess = new Chess(currentBoardFen);
      const promo = getLegalPromotion(currentBoardFen, from, to);
      const moved = chess.move({
        from,
        to,
        promotion: promo ? 'q' : undefined,
      });
      if (!moved) return false;
      setBoardFens((prev) => [...prev, moved.after]);
      setBoardMoves((prev) => [...prev, moved.san]);
      setUsePositionFilter(true);
      setSelectedSquare(null);
      setSanError(null);
      return true;
    } catch {
      return false;
    }
  };

  const handlePieceDrop = ({ sourceSquare, targetSquare }: PieceDropHandlerArgs): boolean => {
    if (!targetSquare || sourceSquare === targetSquare) return false;
    return applyBoardMove(sourceSquare, targetSquare);
  };

  const handleSquareClick = ({ square }: SquareHandlerArgs) => {
    if (selectedSquare) {
      if (selectedSquare === square) {
        setSelectedSquare(null);
        return;
      }
      if (applyBoardMove(selectedSquare, square)) return;
    }
    try {
      const chess = new Chess(currentBoardFen);
      const piece = chess.get(square as Square);
      if (piece && piece.color === chess.turn()) {
        setSelectedSquare(square);
      } else {
        setSelectedSquare(null);
      }
    } catch {
      setSelectedSquare(null);
    }
  };

  const handleUndoBoardMove = () => {
    if (boardFens.length <= 1) return;
    setBoardFens((prev) => prev.slice(0, -1));
    setBoardMoves((prev) => prev.slice(0, -1));
    setSelectedSquare(null);
    setSanError(null);
  };

  const handleResetBoard = () => {
    setBoardFens([STANDARD_STARTING_FEN]);
    setBoardMoves([]);
    setSelectedSquare(null);
    setSanInput('');
    setSanError(null);
    setUsePositionFilter(false);
  };

  const handleApplySanSequence = (e: FormEvent) => {
    e.preventDefault();
    const raw = sanInput.trim();
    if (!raw) {
      setSanError('Escribe una secuencia de jugadas en notación SAN.');
      return;
    }
    const parsed = parseMoveSequence(raw, STANDARD_STARTING_FEN);
    if (parsed.error) {
      setSanError(parsed.error);
      return;
    }
    const nextFens = [STANDARD_STARTING_FEN, ...parsed.steps.map((s) => s.fullFenAfter)];
    const nextMoves = parsed.steps.map((s) => s.san);
    setBoardFens(nextFens);
    setBoardMoves(nextMoves);
    setSelectedSquare(null);
    setSanError(null);
    setUsePositionFilter(true);
  };

  const handleClearAllFilters = () => {
    setVolumeId('all');
    setChapterKey('all');
    setQuery('');
    setOnlyFavorites(false);
    setMasteryFilter('all');
    handleResetBoard();
  };

  const formattedBoardMoves = useMemo(() => {
    const parts: string[] = [];
    for (let i = 0; i < boardMoves.length; i++) {
      if (i % 2 === 0) parts.push(`${Math.floor(i / 2) + 1}. ${boardMoves[i]}`);
      else parts.push(boardMoves[i]);
    }
    return parts.join(' ');
  }, [boardMoves]);

  return (
    <div className="study-scroll min-h-0 flex-1 overflow-y-auto px-5 py-7 lg:px-10">
      <div className="mx-auto max-w-[1360px] space-y-6">
        {/* Header */}
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-white/[0.08] pb-4">
          <div>
            <h1 className="font-serif text-[26px] font-semibold tracking-tight text-[#ECEEF2]">
              Buscar variantes y posiciones
            </h1>
            <p className="mt-1 text-[13px] text-[#8F98AB]">
              Combina filtros por volumen y capítulo, texto libre (sin distinción de acentos ni mayúsculas) o posición exacta en el tablero.
            </p>
          </div>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={handleClearAllFilters}
              className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.12] bg-[#161920] px-3 py-1.5 text-[12px] font-medium text-[#D4D9E4] transition-colors hover:border-[#C9A462]/50 hover:text-[#ECEEF2]"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
              Limpiar filtros
            </button>
          )}
        </div>

        <div className="grid gap-6 lg:grid-cols-[360px_minmax(0,1fr)]">
          {/* Left Column: Combinable Filters + Interactive Mini Board */}
          <aside className="space-y-5">
            {/* 1. Structure Filters */}
            <section className="rounded-lg border border-white/[0.08] bg-[#15181E] p-4 space-y-3.5">
              <h2 className="text-[13px] font-semibold text-[#ECEEF2]">
                1. Estructura
              </h2>
              <div>
                <label
                  htmlFor="search-volume"
                  className="mb-1 block text-[11.5px] text-[#8F98AB]"
                >
                  Volumen
                </label>
                <select
                  id="search-volume"
                  value={volumeId}
                  onChange={(e) => {
                    setVolumeId(e.target.value);
                    setChapterKey('all');
                  }}
                  className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2.5 py-2 text-[12.5px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                >
                  <option value="all">Todos los volúmenes</option>
                  {volumeOptions.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label
                  htmlFor="search-chapter"
                  className="mb-1 block text-[11.5px] text-[#8F98AB]"
                >
                  Capítulo
                </label>
                <select
                  id="search-chapter"
                  value={chapterKey}
                  onChange={(e) => setChapterKey(e.target.value)}
                  className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2.5 py-2 text-[12.5px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                >
                  <option value="all">
                    Todos los capítulos ({availableChapters.length})
                  </option>
                  {availableChapters.map((ch) => (
                    <option key={ch.key} value={ch.key}>
                      {ch.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <select
                  aria-label="Filtrar por estado de dominio"
                  value={masteryFilter}
                  onChange={(e) => setMasteryFilter(e.target.value as 'all' | MasteryStatus)}
                  className="flex-1 rounded border border-white/[0.12] bg-[#0F1115] px-2.5 py-1.5 text-[12px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                >
                  <option value="all">Cualquier estado</option>
                  {MASTERY_OPTIONS.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => setOnlyFavorites((v) => !v)}
                  aria-pressed={onlyFavorites}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded border px-2.5 py-1.5 text-[12px] font-medium transition-colors ${
                    onlyFavorites
                      ? 'border-[#C9A462]/50 bg-[#C9A462]/14 text-[#F4EBD7]'
                      : 'border-white/[0.1] bg-[#0F1115] text-[#9BA3B4] hover:text-[#ECEEF2]'
                  }`}
                >
                  <Star
                    className={`h-3.5 w-3.5 ${onlyFavorites ? 'fill-[#C9A462] text-[#C9A462]' : ''}`}
                    aria-hidden="true"
                  />
                  <span>Favoritas</span>
                </button>
              </div>
            </section>

            {/* 2. Free Text Search */}
            <section className="rounded-lg border border-white/[0.08] bg-[#15181E] p-4 space-y-2.5">
              <label
                htmlFor="search-text-query"
                className="block text-[13px] font-semibold text-[#ECEEF2]"
              >
                2. Texto y etiquetas
              </label>
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#7C8699]"
                  aria-hidden="true"
                />
                <input
                  id="search-text-query"
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Texto, FEN o jugadas (ej: 1.c4 e5 2.g3 Nf6)..."
                  className="w-full rounded border border-white/[0.12] bg-[#0F1115] py-2 pl-8 pr-8 text-[12.5px] text-[#ECEEF2] placeholder:text-[#5F6778] focus:border-[#C9A462]/60 focus:outline-none"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => setQuery('')}
                    aria-label="Borrar búsqueda"
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-[#7C8699] hover:text-[#ECEEF2]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
              {detectedQuery.mode === 'fen' && (
                <p className="inline-flex items-center gap-1.5 rounded border border-[#7DA2D6]/35 bg-[#7DA2D6]/10 px-2 py-1 text-[11px] text-[#A8C4EA]">
                  <GitBranch className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span className="truncate font-mono">
                    FEN detectado · {detectedQuery.normalizedFen}
                  </span>
                </p>
              )}
              {detectedQuery.mode === 'san' && (
                <p className="inline-flex items-center gap-1.5 rounded border border-[#5FB88A]/35 bg-[#5FB88A]/10 px-2 py-1 text-[11px] text-[#9ED8B9]">
                  <GitBranch className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>
                    Secuencia SAN ({detectedQuery.movesCount}{' '}
                    {detectedQuery.movesCount === 1 ? 'jugada' : 'jugadas'}) · buscando transposiciones
                  </span>
                </p>
              )}
              <p className="text-[11px] leading-relaxed text-[#7C8699]">
                Detecta automáticamente texto libre, un FEN completo o una secuencia PGN/SAN para localizar transposiciones en todo el repertorio.
              </p>
            </section>

            {/* 3. Optional Mini Interactive Board Position Search */}
            <section className="rounded-lg border border-white/[0.08] bg-[#15181E] p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-[13px] font-semibold text-[#ECEEF2]">
                  3. Posición exacta (opcional)
                </h2>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-[#C8D0DF]">
                  <input
                    type="checkbox"
                    checked={usePositionFilter}
                    onChange={(e) => setUsePositionFilter(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-white/20 bg-[#0F1115] accent-[#C9A462]"
                  />
                  <span>Activar</span>
                </label>
              </div>

              <div className="mx-auto aspect-square w-full max-w-[300px] overflow-hidden rounded-[5px] border border-white/[0.12] bg-[#111419]">
                <Chessboard
                  options={{
                    id: 'search-mini-board',
                    position: currentBoardFen,
                    boardOrientation: orientation,
                    showNotation: true,
                    allowDragging: true,
                    allowDrawingArrows: false,
                    animationDurationInMs: 120,
                    squareStyles,
                    darkSquareStyle: { backgroundColor: themeConfig.darkSquare },
                    lightSquareStyle: { backgroundColor: themeConfig.lightSquare },
                    darkSquareNotationStyle: {
                      color: themeConfig.darkNotation,
                      fontFamily: 'JetBrains Mono, monospace',
                      fontSize: '9px',
                    },
                    lightSquareNotationStyle: {
                      color: themeConfig.lightNotation,
                      fontFamily: 'JetBrains Mono, monospace',
                      fontSize: '9px',
                    },
                    onPieceDrop: handlePieceDrop,
                    onSquareClick: handleSquareClick,
                  }}
                />
              </div>

              <div className="flex items-center justify-between gap-1.5">
                <button
                  type="button"
                  onClick={handleUndoBoardMove}
                  disabled={boardFens.length <= 1}
                  className="inline-flex flex-1 items-center justify-center gap-1 rounded border border-white/[0.1] bg-[#111419] px-2 py-1 text-[11.5px] text-[#C8D0DF] hover:border-[#C9A462]/40 hover:text-[#ECEEF2] disabled:opacity-40"
                >
                  <Undo2 className="h-3 w-3" aria-hidden="true" />
                  Atrás
                </button>
                <button
                  type="button"
                  onClick={() => setOrientation((o) => (o === 'white' ? 'black' : 'white'))}
                  className="inline-flex flex-1 items-center justify-center gap-1 rounded border border-white/[0.1] bg-[#111419] px-2 py-1 text-[11.5px] text-[#C8D0DF] hover:border-[#C9A462]/40 hover:text-[#ECEEF2]"
                >
                  <FlipVertical2 className="h-3 w-3" aria-hidden="true" />
                  Voltear
                </button>
                <button
                  type="button"
                  onClick={handleResetBoard}
                  className="inline-flex flex-1 items-center justify-center gap-1 rounded border border-white/[0.1] bg-[#111419] px-2 py-1 text-[11.5px] text-[#C8D0DF] hover:border-[#C9A462]/40 hover:text-[#ECEEF2]"
                >
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                  Reiniciar
                </button>
              </div>

              <form onSubmit={handleApplySanSequence} className="space-y-1.5">
                <label
                  htmlFor="search-san-input"
                  className="block text-[11px] text-[#8F98AB]"
                >
                  O pega una secuencia SAN
                </label>
                <div className="flex gap-1.5">
                  <input
                    id="search-san-input"
                    type="text"
                    value={sanInput}
                    onChange={(e) => {
                      setSanInput(e.target.value);
                      if (sanError) setSanError(null);
                    }}
                    placeholder="1.c4 e5 2.g3 Nc6 3.Nc3 Nf6 4.Bg2 Bc5"
                    className="min-w-0 flex-1 rounded border border-white/[0.12] bg-[#0F1115] px-2 py-1.5 font-mono text-[11.5px] text-[#ECEEF2] placeholder:text-[#5F6778] focus:border-[#C9A462]/60 focus:outline-none"
                  />
                  <button
                    type="submit"
                    className="shrink-0 rounded bg-[#C9A462] px-2.5 py-1.5 text-[11.5px] font-semibold text-[#111317] hover:bg-[#D8B779]"
                  >
                    Aplicar
                  </button>
                </div>
                {sanError && (
                  <p className="text-[11px] text-[#E5A780]" role="alert">
                    {sanError}
                  </p>
                )}
              </form>

              {formattedBoardMoves && (
                <p className="rounded border border-white/[0.06] bg-[#111419] px-2.5 py-1.5 font-mono text-[11px] leading-relaxed text-[#C8D0DF]">
                  {formattedBoardMoves}
                </p>
              )}

              <p className="truncate font-mono text-[10px] text-[#6E7789]" title={currentNormFen}>
                FEN (4 campos): {currentNormFen}
              </p>
            </section>
          </aside>

          {/* Right Column: Search Results */}
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-serif text-[19px] font-semibold text-[#ECEEF2]">
                Resultados ({positionSearchResults ? positionSearchResults.items.length : results.length})
              </h2>
              {activePositionQuery && (
                <span className="inline-flex items-center gap-1.5 text-[12px] text-[#8ED0AC]">
                  <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
                  {activePositionQuery.source === 'fen'
                    ? 'Búsqueda por FEN normalizado (4 campos)'
                    : activePositionQuery.source === 'san'
                      ? 'Búsqueda por secuencia SAN y transposiciones'
                      : 'Filtrando por posición exacta del tablero'}
                </span>
              )}
            </div>

            {lines.length === 0 ? (
              <div className="rounded-lg border border-white/[0.08] bg-[#15181E] p-10 text-center">
                <p className="font-serif text-[17px] text-[#ECEEF2]">
                  Aún no hay partidas PGN guardadas para buscar
                </p>
                <p className="mx-auto mt-1.5 max-w-md text-[13px] text-[#8F98AB]">
                  Importa e incorpora capítulos en la Biblioteca de Marin para indexar sus variantes, comentarios y posiciones.
                </p>
                <button
                  type="button"
                  onClick={onGoToLibrary}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-md bg-[#C9A462] px-3.5 py-2 text-[12.5px] font-semibold text-[#111317] hover:bg-[#D8B779]"
                >
                  Ir a la Biblioteca de Marin
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            ) : positionSearchResults ? (
              positionSearchResults.items.length === 0 ? (
                <div className="rounded-lg border border-white/[0.08] bg-[#15181E] p-10 text-center">
                  <p className="font-serif text-[17px] text-[#ECEEF2]">
                    No se encontraron capítulos con esa posición exacta
                  </p>
                  <p className="mx-auto mt-1.5 max-w-md font-mono text-[11.5px] text-[#8F98AB]">
                    FEN (4 campos): {activePositionQuery?.normalizedFen}
                  </p>
                  <button
                    type="button"
                    onClick={handleClearAllFilters}
                    className="mt-4 inline-flex items-center gap-1.5 rounded-md border border-white/[0.14] bg-[#1D212A] px-3.5 py-2 text-[12.5px] font-medium text-[#ECEEF2] hover:border-[#C9A462]/50"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                    Limpiar filtros
                  </button>
                </div>
              ) : (
                <div className="divide-y divide-white/[0.07] overflow-hidden rounded-lg border border-white/[0.08] bg-[#15181E]">
                  {positionSearchResults.items.map((item) => {
                    const studyMeta = lineMeta[item.line.id];
                    const mastery = getMasteryMeta(studyMeta?.mastery);
                    const isFav = Boolean(studyMeta?.favorite);
                    return (
                      <article
                        key={item.key}
                        className="flex flex-col gap-3 px-4 py-3.5 transition-colors hover:bg-white/[0.025] sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                      >
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px]">
                            <span
                              className="font-semibold"
                              style={{ color: item.volumeAccent }}
                            >
                              {item.volumeLabel}
                            </span>
                            <span className="text-[#4F5666]" aria-hidden="true">·</span>
                            <span className="text-[#B8C0CF]">{item.chapterLabel}</span>
                            {item.pageLabel && (
                              <>
                                <span className="text-[#4F5666]" aria-hidden="true">·</span>
                                <span className="font-mono text-[#7C8699]">{item.pageLabel}</span>
                              </>
                            )}
                            {item.isTransposition && (
                              <span className="inline-flex items-center gap-1 rounded border border-[#7DA2D6]/40 bg-[#7DA2D6]/14 px-1.5 py-0.5 text-[10.5px] font-semibold text-[#A8C4EA]">
                                <GitBranch className="h-3 w-3" aria-hidden="true" />
                                Transposición
                              </span>
                            )}
                            <span className="text-[#4F5666]" aria-hidden="true">·</span>
                            <span className={mastery.textClass}>{mastery.label}</span>
                          </div>

                          <div className="flex items-center gap-2">
                            <h3 className="font-serif text-[15.5px] font-semibold text-[#ECEEF2]">
                              {item.eventLabel}
                            </h3>
                            {onUpdateLineStudyMeta && (
                              <button
                                type="button"
                                onClick={() =>
                                  onUpdateLineStudyMeta(item.line.id, { favorite: !isFav })
                                }
                                aria-label={isFav ? 'Quitar de favoritas' : 'Marcar como favorita'}
                                aria-pressed={isFav}
                                className="shrink-0 rounded p-0.5 text-[#6E778A] transition-colors hover:text-[#C9A462]"
                              >
                                <Star
                                  className={`h-3.5 w-3.5 ${
                                    isFav ? 'fill-[#C9A462] text-[#C9A462]' : ''
                                  }`}
                                />
                              </button>
                            )}
                          </div>

                          <p className="font-mono text-[11.5px] leading-relaxed text-[#C8D0DF]">
                            {item.moveOrderText}
                          </p>

                          {item.recommended.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                              <span className="text-[#8F98AB]">Recomendado:</span>
                              {item.recommended.slice(0, 6).map((san) => (
                                <span
                                  key={san}
                                  className="rounded border border-[#5FB88A]/40 bg-[#5FB88A]/12 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[#9ED8B9]"
                                >
                                  {san}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>

                        <div className="flex shrink-0 flex-wrap items-center gap-2">
                          {onTrainLine && (
                            <button
                              type="button"
                              onClick={() => onTrainLine(item.line, item.targetNode)}
                              className="inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-[#5FB88A]/45 bg-[#5FB88A]/10 px-3 py-1.5 text-[12px] font-semibold text-[#9ED8B9] transition-colors hover:bg-[#5FB88A]/20"
                            >
                              <Dumbbell className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Entrenar</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => onOpenInStudy(item.line, item.targetNode)}
                            className="inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-[#C9A462]/45 bg-[#C9A462]/12 px-3 py-1.5 text-[12px] font-semibold text-[#E8D2A7] transition-colors hover:bg-[#C9A462]/22"
                          >
                            <span>Abrir en Estudio</span>
                            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )
            ) : results.length === 0 ? (
              <div className="rounded-lg border border-white/[0.08] bg-[#15181E] p-10 text-center">
                <p className="font-serif text-[17px] text-[#ECEEF2]">
                  No se encontraron coincidencias
                </p>
                <p className="mx-auto mt-1.5 max-w-md text-[13px] text-[#8F98AB]">
                  Prueba con otros términos, cambia el volumen o desactiva el filtro de posición exacta.
                </p>
                <button
                  type="button"
                  onClick={handleClearAllFilters}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-md border border-white/[0.14] bg-[#1D212A] px-3.5 py-2 text-[12.5px] font-medium text-[#ECEEF2] hover:border-[#C9A462]/50"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                  Limpiar filtros
                </button>
              </div>
            ) : (
              <div className="divide-y divide-white/[0.07] overflow-hidden rounded-lg border border-white/[0.08] bg-[#15181E]">
                {results.map((item) => {
                  const matchMeta = MATCH_KIND_LABELS[item.matchKind];
                  const studyMeta = lineMeta[item.line.id];
                  const mastery = getMasteryMeta(studyMeta?.mastery);
                  const isFav = Boolean(studyMeta?.favorite);
                  return (
                    <article
                      key={item.key}
                      className="flex flex-col gap-3 px-4 py-3.5 transition-colors hover:bg-white/[0.025] sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px]">
                          <span
                            className="font-semibold"
                            style={{ color: item.volumeAccent }}
                          >
                            {item.volumeLabel}
                          </span>
                          <span className="text-[#4F5666]" aria-hidden="true">·</span>
                          <span className="text-[#B8C0CF]">{item.chapterLabel}</span>
                          {item.pageLabel && (
                            <>
                              <span className="text-[#4F5666]" aria-hidden="true">·</span>
                              <span className="font-mono text-[#7C8699]">{item.pageLabel}</span>
                            </>
                          )}
                          <span className="text-[#4F5666]" aria-hidden="true">·</span>
                          <span className={matchMeta.colorClass}>
                            {matchMeta.label}
                            {item.moveLabel ? ` (${item.moveLabel})` : ''}
                          </span>
                          <span className="text-[#4F5666]" aria-hidden="true">·</span>
                          <span className={mastery.textClass}>{mastery.label}</span>
                        </div>

                        <div className="flex items-center gap-2">
                          <h3 className="font-serif text-[15.5px] font-semibold text-[#ECEEF2]">
                            {renderHighlightedText(item.eventLabel, query)}
                          </h3>
                          {onUpdateLineStudyMeta && (
                            <button
                              type="button"
                              onClick={() =>
                                onUpdateLineStudyMeta(item.line.id, { favorite: !isFav })
                              }
                              aria-label={isFav ? 'Quitar de favoritas' : 'Marcar como favorita'}
                              aria-pressed={isFav}
                              className="shrink-0 rounded p-0.5 text-[#6E778A] transition-colors hover:text-[#C9A462]"
                            >
                              <Star
                                className={`h-3.5 w-3.5 ${
                                  isFav ? 'fill-[#C9A462] text-[#C9A462]' : ''
                                }`}
                              />
                            </button>
                          )}
                        </div>

                        {item.snippet && (
                          <p
                            className={`text-[12.5px] leading-relaxed text-[#9BA3B4] ${
                              item.matchKind === 'comment' ? 'font-sans' : 'font-mono text-[12px]'
                            }`}
                          >
                            {renderHighlightedText(item.snippet, query)}
                          </p>
                        )}
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        {onTrainLine && (
                          <button
                            type="button"
                            onClick={() => onTrainLine(item.line, item.targetNode)}
                            className="inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-[#5FB88A]/45 bg-[#5FB88A]/10 px-3 py-1.5 text-[12px] font-semibold text-[#9ED8B9] transition-colors hover:bg-[#5FB88A]/20"
                          >
                            <Dumbbell className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Entrenar</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onOpenInStudy(item.line, item.targetNode)}
                          className="inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-[#C9A462]/45 bg-[#C9A462]/12 px-3 py-1.5 text-[12px] font-semibold text-[#E8D2A7] transition-colors hover:bg-[#C9A462]/22"
                        >
                          <span>Abrir en Estudio</span>
                          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
