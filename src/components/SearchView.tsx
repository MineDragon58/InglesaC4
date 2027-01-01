import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  ArrowRight,
  Dumbbell,
  Search,
  Star,
  StickyNote,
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
  buildSearchIndex,
  normalizeSearchText,
  runSearch,
  type SearchMatchKind,
  type SearchResultItem,
} from '../lib/searchIndex';
import { MASTERY_OPTIONS, getMasteryMeta } from '../lib/studyHelpers';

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

type ExtendedMatchKind = SearchMatchKind | 'note';

const MATCH_KIND_LABELS: Record<ExtendedMatchKind, { label: string; colorClass: string }> = {
  position: { label: 'Posición', colorClass: 'text-[#8ED0AC]' },
  comment: { label: 'Comentario', colorClass: 'text-[#7DA2D6]' },
  header: { label: 'Título / Jugador', colorClass: 'text-[#D8B779]' },
  chapter: { label: 'Capítulo', colorClass: 'text-[#9BA3B4]' },
  note: { label: 'Mis notas', colorClass: 'text-[#E8C98A]' },
};

function extractNoteSnippet(text: string, tokens: string[], maxLen = 150): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const normClean = normalizeSearchText(clean);
  let matchPos = -1;
  for (const token of tokens) {
    if (!token) continue;
    const idx = normClean.indexOf(token);
    if (idx !== -1 && (matchPos === -1 || idx < matchPos)) {
      matchPos = idx;
    }
  }
  if (matchPos === -1) return `${clean.slice(0, maxLen).trimEnd()}...`;
  const start = Math.max(0, matchPos - Math.floor(maxLen * 0.35));
  const end = Math.min(clean.length, start + maxLen);
  return `${start > 0 ? '...' : ''}${clean.slice(start, end).trim()}${end < clean.length ? '...' : ''}`;
}

function renderHighlightedText(text: string, rawQuery: string): ReactNode {
  const tokens = normalizeSearchText(rawQuery)
    .split(' ')
    .filter((t) => t.length >= 2);
  if (tokens.length === 0 || !text) return text;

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

interface RepertoireResultItem extends Omit<SearchResultItem, 'matchKind'> {
  matchKind: ExtendedMatchKind;
  hasNotes: boolean;
}

export function SearchView({
  sources,
  chapters,
  lines,
  lineMeta = {},
  boardTheme: _boardTheme,
  initialVolumeId,
  onClearInitialVolume,
  onUpdateLineStudyMeta,
  onOpenInStudy,
  onTrainLine,
  onGoToLibrary,
}: SearchViewProps) {
  const [volumeId, setVolumeId] = useState<string>('all');
  const [chapterKey, setChapterKey] = useState<string>('all');
  const [query, setQuery] = useState<string>('');
  const [onlyFavorites, setOnlyFavorites] = useState<boolean>(false);
  const [onlyWithNotes, setOnlyWithNotes] = useState<boolean>(false);
  const [masteryFilter, setMasteryFilter] = useState<'all' | MasteryStatus>('all');

  useEffect(() => {
    if (!initialVolumeId) return;
    setVolumeId(initialVolumeId);
    setChapterKey('all');
    onClearInitialVolume?.();
  }, [initialVolumeId, onClearInitialVolume]);

  const searchIndex = useMemo(
    () => buildSearchIndex(sources, chapters, lines),
    [sources, chapters, lines]
  );

  // Global progress summary counters across the entire repertoire
  const summary = useMemo(() => {
    let unseen = 0;
    let learning = 0;
    let mastered = 0;
    let favorites = 0;
    let withNotes = 0;

    for (const line of lines) {
      const meta = lineMeta[line.id];
      const mastery: MasteryStatus = meta?.mastery ?? 'unseen';
      if (mastery === 'mastered') mastered++;
      else if (mastery === 'learning') learning++;
      else unseen++;

      if (meta?.favorite) favorites++;
      if ((meta?.notes ?? '').trim().length > 0) withNotes++;
    }

    const total = lines.length;
    const masteredPct = total > 0 ? Math.round((mastered / total) * 100) : 0;
    const learningPct = total > 0 ? Math.round((learning / total) * 100) : 0;

    return { total, unseen, learning, mastered, favorites, withNotes, masteredPct, learningPct };
  }, [lines, lineMeta]);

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

  const results = useMemo<RepertoireResultItem[]>(() => {
    const normQuery = normalizeSearchText(query);
    const tokens = normQuery ? normQuery.split(' ').filter(Boolean) : [];

    // Run standard index search (headers, chapters, Marin comments)
    const standardHits = new Map<string, SearchResultItem>();
    for (const item of runSearch(searchIndex, {
      volumeId,
      chapterKey,
      query,
      positionFen: null,
    })) {
      standardHits.set(item.line.id, item);
    }

    const combined: RepertoireResultItem[] = [];

    for (const entry of searchIndex.lines) {
      if (volumeId !== 'all' && entry.volumeId !== volumeId) continue;
      if (chapterKey !== 'all' && entry.chapterKey !== chapterKey) continue;

      const meta = lineMeta[entry.line.id];
      const mastery: MasteryStatus = meta?.mastery ?? 'unseen';
      const rawNotes = (meta?.notes ?? '').trim();
      const hasNotes = rawNotes.length > 0;

      if (onlyFavorites && !meta?.favorite) continue;
      if (onlyWithNotes && !hasNotes) continue;
      if (masteryFilter !== 'all' && mastery !== masteryFilter) continue;

      const stdHit = standardHits.get(entry.line.id);

      if (tokens.length === 0) {
        if (stdHit) {
          combined.push({ ...stdHit, hasNotes });
        }
        continue;
      }

      if (stdHit) {
        // Prefer standard match; if the query didn't match comments/headers directly,
        // fallback is already handled by runSearch.
        combined.push({ ...stdHit, hasNotes });
        continue;
      }

      // Check personal notes (and combined text across chapter/header/comments/notes)
      if (!hasNotes) continue;
      const normNotes = normalizeSearchText(rawNotes);
      const combinedText =
        `${entry.normalizedChapterText} ${entry.normalizedHeaderText} ${normNotes} ` +
        entry.comments.map((c) => c.normalized).join(' ');

      if (!tokens.every((t) => combinedText.includes(t))) continue;

      combined.push({
        key: `${entry.line.id}:note`,
        line: entry.line,
        targetNode: null,
        volumeId: entry.volumeId,
        volumeLabel: entry.volumeLabel,
        volumeAccent: entry.volumeAccent,
        chapterKey: entry.chapterKey,
        chapterLabel: entry.chapterLabel,
        eventLabel: entry.eventLabel,
        pageLabel: entry.pageLabel,
        moveLabel: null,
        matchKind: 'note',
        snippet: extractNoteSnippet(rawNotes, tokens, 150),
        highlightTerm: query.trim(),
        hasNotes: true,
      });
    }

    return combined;
  }, [searchIndex, volumeId, chapterKey, query, lineMeta, onlyFavorites, onlyWithNotes, masteryFilter]);

  const hasActiveFilters =
    volumeId !== 'all' ||
    chapterKey !== 'all' ||
    query.trim().length > 0 ||
    onlyFavorites ||
    onlyWithNotes ||
    masteryFilter !== 'all';

  const handleClearAllFilters = () => {
    setVolumeId('all');
    setChapterKey('all');
    setQuery('');
    setOnlyFavorites(false);
    setOnlyWithNotes(false);
    setMasteryFilter('all');
  };

  return (
    <div className="study-scroll min-h-0 flex-1 overflow-y-auto px-5 py-6 lg:px-10 max-md:overflow-x-hidden max-md:px-3 max-md:py-4">
      <div className="mx-auto max-w-[1360px] space-y-5">
        {/* Header */}
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-white/[0.08] pb-4">
          <div>
            <h1 className="font-serif text-[26px] font-semibold tracking-tight text-[#ECEEF2]">
              Repertorio
            </h1>
            <p className="mt-1 text-[13px] text-[#8F98AB]">
              Vista general de capítulos, progreso y notas de estudio.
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

        {/* Global Progress Summary */}
        <section
          aria-label="Resumen global de progreso del repertorio"
          className="space-y-2.5 rounded-lg border border-white/[0.08] bg-[#15181E] p-4"
        >
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
            <button
              type="button"
              onClick={() => {
                setMasteryFilter('all');
                setOnlyFavorites(false);
                setOnlyWithNotes(false);
              }}
              className={`rounded-md border px-3 py-2 text-left transition-colors ${
                masteryFilter === 'all' && !onlyFavorites && !onlyWithNotes
                  ? 'border-white/[0.18] bg-white/[0.05]'
                  : 'border-white/[0.06] bg-[#111419] hover:border-white/[0.14]'
              }`}
            >
              <span className="block text-[11px] font-medium text-[#8F98AB]">Total</span>
              <span className="mt-0.5 block font-mono text-[19px] font-semibold tabular-nums text-[#ECEEF2]">
                {summary.total}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setMasteryFilter((m) => (m === 'unseen' ? 'all' : 'unseen'))}
              className={`rounded-md border px-3 py-2 text-left transition-colors ${
                masteryFilter === 'unseen'
                  ? 'border-white/[0.24] bg-white/[0.08]'
                  : 'border-white/[0.06] bg-[#111419] hover:border-white/[0.14]'
              }`}
            >
              <span className="block text-[11px] font-medium text-[#8F98AB]">Sin ver</span>
              <span className="mt-0.5 block font-mono text-[19px] font-semibold tabular-nums text-[#C8D0DF]">
                {summary.unseen}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setMasteryFilter((m) => (m === 'learning' ? 'all' : 'learning'))}
              className={`rounded-md border px-3 py-2 text-left transition-colors ${
                masteryFilter === 'learning'
                  ? 'border-[#C9A462]/55 bg-[#C9A462]/14'
                  : 'border-white/[0.06] bg-[#111419] hover:border-[#C9A462]/30'
              }`}
            >
              <span className="block text-[11px] font-medium text-[#D8B779]">Aprendiendo</span>
              <span className="mt-0.5 block font-mono text-[19px] font-semibold tabular-nums text-[#E9CE99]">
                {summary.learning}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setMasteryFilter((m) => (m === 'mastered' ? 'all' : 'mastered'))}
              className={`rounded-md border px-3 py-2 text-left transition-colors ${
                masteryFilter === 'mastered'
                  ? 'border-[#5FB88A]/55 bg-[#5FB88A]/14'
                  : 'border-white/[0.06] bg-[#111419] hover:border-[#5FB88A]/30'
              }`}
            >
              <span className="block text-[11px] font-medium text-[#7FC49F]">Dominada</span>
              <span className="mt-0.5 block font-mono text-[19px] font-semibold tabular-nums text-[#9ED8B9]">
                {summary.mastered}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setOnlyFavorites((v) => !v)}
              className={`rounded-md border px-3 py-2 text-left transition-colors ${
                onlyFavorites
                  ? 'border-[#C9A462]/55 bg-[#C9A462]/14'
                  : 'border-white/[0.06] bg-[#111419] hover:border-[#C9A462]/30'
              }`}
            >
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#D8B779]">
                <Star className="h-3 w-3 fill-[#C9A462]/80 text-[#C9A462]" aria-hidden="true" />
                <span>Favoritas</span>
              </span>
              <span className="mt-0.5 block font-mono text-[19px] font-semibold tabular-nums text-[#F4EBD7]">
                {summary.favorites}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setOnlyWithNotes((v) => !v)}
              className={`rounded-md border px-3 py-2 text-left transition-colors ${
                onlyWithNotes
                  ? 'border-[#C9A462]/55 bg-[#C9A462]/14'
                  : 'border-white/[0.06] bg-[#111419] hover:border-[#C9A462]/30'
              }`}
            >
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#B8C0CF]">
                <StickyNote className="h-3 w-3 text-[#C9A462]" aria-hidden="true" />
                <span>Con mis notas</span>
              </span>
              <span className="mt-0.5 block font-mono text-[19px] font-semibold tabular-nums text-[#ECEEF2]">
                {summary.withNotes}
              </span>
            </button>
          </div>

          {/* Discreet mastery progress bar */}
          <div className="flex items-center gap-3 pt-0.5">
            <div
              role="progressbar"
              aria-valuenow={summary.masteredPct}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Porcentaje de capítulos dominados"
              className="flex h-1.5 flex-1 overflow-hidden rounded-full bg-white/[0.06]"
            >
              {summary.masteredPct > 0 && (
                <div
                  className="h-full bg-[#5FB88A] transition-all duration-300"
                  style={{ width: `${summary.masteredPct}%` }}
                />
              )}
              {summary.learningPct > 0 && (
                <div
                  className="h-full bg-[#C9A462]/75 transition-all duration-300"
                  style={{ width: `${Math.min(summary.learningPct, 100 - summary.masteredPct)}%` }}
                />
              )}
            </div>
            <span className="shrink-0 whitespace-nowrap font-mono text-[11.5px] tabular-nums text-[#8F98AB]">
              <span className="font-semibold text-[#9ED8B9]">{summary.masteredPct}%</span> dominado
            </span>
          </div>
        </section>

        <div className="grid gap-6 lg:grid-cols-[310px_minmax(0,1fr)]">
          {/* Left Column: Simplified Filters */}
          <aside className="space-y-4">
            <section className="space-y-3.5 rounded-lg border border-white/[0.08] bg-[#15181E] p-4">
              <h2 className="text-[13px] font-semibold text-[#ECEEF2]">
                Filtros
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

              <div>
                <label
                  htmlFor="search-mastery"
                  className="mb-1 block text-[11.5px] text-[#8F98AB]"
                >
                  Estado
                </label>
                <select
                  id="search-mastery"
                  value={masteryFilter}
                  onChange={(e) => setMasteryFilter(e.target.value as 'all' | MasteryStatus)}
                  className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2.5 py-2 text-[12.5px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                >
                  <option value="all">Cualquier estado</option>
                  {MASTERY_OPTIONS.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <button
                  type="button"
                  onClick={() => setOnlyFavorites((v) => !v)}
                  aria-pressed={onlyFavorites}
                  className={`inline-flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded border px-2.5 py-1.5 text-[12px] font-medium transition-colors ${
                    onlyFavorites
                      ? 'border-[#C9A462]/50 bg-[#C9A462]/14 text-[#F4EBD7]'
                      : 'border-white/[0.1] bg-[#0F1115] text-[#9BA3B4] hover:border-white/[0.2] hover:text-[#ECEEF2]'
                  }`}
                >
                  <Star
                    className={`h-3.5 w-3.5 shrink-0 ${onlyFavorites ? 'fill-[#C9A462] text-[#C9A462]' : ''}`}
                    aria-hidden="true"
                  />
                  <span>Favoritas</span>
                </button>

                <button
                  type="button"
                  onClick={() => setOnlyWithNotes((v) => !v)}
                  aria-pressed={onlyWithNotes}
                  className={`inline-flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded border px-2.5 py-1.5 text-[12px] font-medium transition-colors ${
                    onlyWithNotes
                      ? 'border-[#C9A462]/50 bg-[#C9A462]/14 text-[#F4EBD7]'
                      : 'border-white/[0.1] bg-[#0F1115] text-[#9BA3B4] hover:border-white/[0.2] hover:text-[#ECEEF2]'
                  }`}
                >
                  <StickyNote
                    className={`h-3.5 w-3.5 shrink-0 ${onlyWithNotes ? 'text-[#E8C98A]' : ''}`}
                    aria-hidden="true"
                  />
                  <span>Con mis notas</span>
                </button>
              </div>
            </section>

            {/* Free Text Search */}
            <section className="space-y-2 rounded-lg border border-white/[0.08] bg-[#15181E] p-4">
              <label
                htmlFor="search-text-query"
                className="block text-[13px] font-semibold text-[#ECEEF2]"
              >
                Buscar texto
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
                  placeholder="Título, planes, partidas o notas..."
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
              <p className="text-[11px] leading-relaxed text-[#7C8699]">
                Busca por título, planes, nombres de partidas, comentarios de Marin o tus notas propias.
              </p>
            </section>
          </aside>

          {/* Right Column: Repertoire Index Results */}
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-serif text-[19px] font-semibold text-[#ECEEF2]">
                {hasActiveFilters ? 'Resultados' : 'Capítulos'} ({results.length})
              </h2>
            </div>

            {lines.length === 0 ? (
              <div className="rounded-lg border border-white/[0.08] bg-[#15181E] p-10 text-center">
                <p className="font-serif text-[17px] text-[#ECEEF2]">
                  Aún no hay capítulos guardados en tu repertorio
                </p>
                <p className="mx-auto mt-1.5 max-w-md text-[13px] text-[#8F98AB]">
                  Importa capítulos desde la Biblioteca de Marin para ver tu progreso, notas y variantes aquí.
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
            ) : results.length === 0 ? (
              <div className="rounded-lg border border-white/[0.08] bg-[#15181E] p-10 text-center">
                <p className="font-serif text-[17px] text-[#ECEEF2]">
                  No se encontraron coincidencias
                </p>
                <p className="mx-auto mt-1.5 max-w-md text-[13px] text-[#8F98AB]">
                  Prueba con otros términos o ajusta los filtros de volumen, estado o notas.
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
                          {query.trim().length > 0 && (
                            <>
                              <span className="text-[#4F5666]" aria-hidden="true">·</span>
                              <span className={matchMeta.colorClass}>
                                {matchMeta.label}
                                {item.moveLabel ? ` (${item.moveLabel})` : ''}
                              </span>
                            </>
                          )}
                          <span className="text-[#4F5666]" aria-hidden="true">·</span>
                          <span className={mastery.textClass}>{mastery.label}</span>
                          {item.hasNotes && (
                            <>
                              <span className="text-[#4F5666]" aria-hidden="true">·</span>
                              <span
                                title="Esta línea tiene apuntes personales guardados"
                                className="inline-flex items-center gap-1 rounded bg-[#C9A462]/12 px-1.5 py-px text-[10.5px] font-medium text-[#E8C98A]"
                              >
                                <StickyNote className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                                <span>Con notas</span>
                              </span>
                            </>
                          )}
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
                              item.matchKind === 'comment' || item.matchKind === 'note'
                                ? 'font-sans'
                                : 'font-mono text-[12px]'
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
