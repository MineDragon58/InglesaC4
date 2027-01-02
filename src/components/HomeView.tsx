import { useMemo } from 'react';
import { ArrowRight, BookOpen, Dumbbell, Library, Star } from 'lucide-react';
import type {
  BookSource,
  ChapterRecord,
  ImportedLine,
  LastOpenedState,
  LineStudyMeta,
  TrainingProgressEntry,
} from '../types/database';
import { buildSearchIndex } from '../lib/searchIndex';
import { getBestTrainingForLine } from '../lib/studyHelpers';

interface HomeViewProps {
  sources: BookSource[];
  chapters: ChapterRecord[];
  lines: ImportedLine[];
  trainingProgress: Record<string, TrainingProgressEntry>;
  lineMeta: Record<string, LineStudyMeta>;
  lastOpened?: LastOpenedState;
  onOpenInStudy: (line: ImportedLine, nodeId?: string | null) => void;
  onTrainLine: (line: ImportedLine, nodeId?: string | null, side?: 'w' | 'b') => void;
  onOpenVolumeInSearch: (volumeId: string) => void;
  onOpenLibrary: () => void;
}

const VOLUME_IDS = ['marin-vol-1', 'marin-vol-2', 'marin-vol-3'] as const;

export function HomeView({
  sources,
  chapters,
  lines,
  trainingProgress,
  lineMeta,
  lastOpened,
  onOpenInStudy,
  onTrainLine,
  onOpenVolumeInSearch,
  onOpenLibrary,
}: HomeViewProps) {
  const searchIndex = useMemo(
    () => buildSearchIndex(sources, chapters, lines),
    [sources, chapters, lines]
  );

  const lineIndexById = useMemo(() => {
    const map = new Map<string, (typeof searchIndex.lines)[number]>();
    for (const item of searchIndex.lines) {
      map.set(item.line.id, item);
    }
    return map;
  }, [searchIndex.lines]);

  // Determine "Continuar donde lo dejaste" target
  const continueTarget = useMemo(() => {
    if (lastOpened?.lineId) {
      const meta = lineIndexById.get(lastOpened.lineId);
      if (meta) {
        return {
          meta,
          nodeId: lastOpened.nodeId ?? null,
        };
      }
    }

    const recentProgress = Object.values(trainingProgress).sort((a, b) =>
      b.lastPracticedAt.localeCompare(a.lastPracticedAt)
    )[0];
    if (recentProgress) {
      const meta = lineIndexById.get(recentProgress.lineId);
      if (meta) {
        return {
          meta,
          nodeId: null,
        };
      }
    }

    const firstLine = searchIndex.lines[0];
    if (firstLine) {
      return {
        meta: firstLine,
        nodeId: null,
      };
    }

    return null;
  }, [lastOpened, lineIndexById, trainingProgress, searchIndex.lines]);

  // Clean summary cards for Volumen 1, 2 and 3
  const volumeCards = useMemo(() => {
    return VOLUME_IDS.map((volId, idx) => {
      const source = sources.find((s) => s.id === volId);
      const volChapters = chapters.filter((c) => c.bookId === volId);
      const volLines = lines.filter((l) => l.sourceId === volId);

      return {
        id: volId,
        shortTitle: `Volumen ${idx + 1}`,
        subtitle: source?.title ?? `The English Opening — Vol. ${idx + 1}`,
        chapterCount: volChapters.length,
        isEmpty: volChapters.length === 0 && volLines.length === 0,
      };
    });
  }, [sources, chapters, lines]);

  const continueFav = continueTarget
    ? Boolean(lineMeta[continueTarget.meta.line.id]?.favorite)
    : false;
  const continueProgress = continueTarget
    ? getBestTrainingForLine(continueTarget.meta.line.id, trainingProgress)
    : null;

  return (
    <div className="study-scroll min-h-0 flex-1 overflow-y-auto px-5 py-9 lg:px-10 lg:py-12 max-md:overflow-x-hidden max-md:px-4 max-md:py-5">
      <div className="mx-auto max-w-[1120px] space-y-11 max-md:space-y-8">
        {/* Minimalist Header */}
        <header className="flex flex-wrap items-baseline justify-between gap-3 border-b border-white/[0.08] pb-5 max-md:flex-col max-md:items-start max-md:gap-2 max-md:pb-4">
          <div className="min-w-0">
            <h1 className="font-serif text-[32px] font-semibold tracking-tight text-[#ECEEF2] [text-wrap:balance] max-md:text-[26px]">
              Tu Repertorio
            </h1>
            <p className="mt-1.5 text-[14px] leading-relaxed text-[#8F98AB] max-md:text-[13px]">
              Tu espacio de estudio para la Apertura Inglesa de Mihail Marin.
            </p>
          </div>
          {chapters.length > 0 && (
            <span className="shrink-0 text-[12.5px] text-[#8F98AB] tabular-nums">
              <span className="font-mono text-[#D4D9E4]">{chapters.length}</span>{' '}
              {chapters.length === 1 ? 'capítulo' : 'capítulos'}
            </span>
          )}
        </header>

        {/* Featured Block: Continuar donde lo dejaste */}
        <section aria-labelledby="continue-heading">
          {continueTarget ? (
            <div className="flex flex-col justify-between gap-7 rounded-xl border border-white/[0.09] bg-[#15181E] p-7 sm:flex-row sm:items-center lg:p-9 max-md:gap-5 max-md:p-5">
              <div className="min-w-0 space-y-2.5 max-md:space-y-2">
                <p
                  id="continue-heading"
                  className="text-[12px] font-medium tracking-wide text-[#C9A462]"
                >
                  Continuar donde lo dejaste
                </p>

                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-[#8F98AB] max-md:text-[12px]">
                  <span
                    style={{ color: continueTarget.meta.volumeAccent }}
                    className="font-semibold"
                  >
                    {continueTarget.meta.volumeLabel}
                  </span>
                  <span className="text-[#4F5666]" aria-hidden="true">
                    ·
                  </span>
                  <span className="min-w-0 break-words">{continueTarget.meta.chapterLabel}</span>
                </div>

                <h2 className="flex items-center gap-2 font-serif text-[25px] font-semibold leading-snug text-[#ECEEF2] max-md:text-[21px]">
                  <span className="min-w-0 break-words sm:truncate">
                    {continueTarget.meta.eventLabel}
                  </span>
                  {continueFav && (
                    <Star
                      className="h-4 w-4 shrink-0 fill-[#C9A462] text-[#C9A462]"
                      aria-label="Favorita"
                    />
                  )}
                </h2>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-3 max-md:w-full max-md:gap-2.5">
                <button
                  type="button"
                  onClick={() => onOpenInStudy(continueTarget.meta.line, continueTarget.nodeId)}
                  className="inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md bg-[#C9A462] px-4.5 py-2.5 text-[13px] font-semibold text-[#111317] transition-colors hover:bg-[#D8B779] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A462]/80 max-md:min-h-[42px] max-md:flex-1 max-md:px-3"
                >
                  <BookOpen className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Abrir en Estudio</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    onTrainLine(
                      continueTarget.meta.line,
                      continueTarget.nodeId,
                      continueProgress?.side ?? 'w'
                    )
                  }
                  className="inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md border border-white/[0.14] bg-[#1B2029] px-4.5 py-2.5 text-[13px] font-medium text-[#ECEEF2] transition-colors hover:border-[#C9A462]/50 hover:bg-[#222834] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A462]/60 max-md:min-h-[42px] max-md:flex-1 max-md:px-3"
                >
                  <Dumbbell className="h-4 w-4 shrink-0 text-[#C9A462]" aria-hidden="true" />
                  <span>Entrenar</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="rounded-xl border border-white/[0.08] bg-[#15181E] p-8 text-center max-md:p-6">
              <Library className="mx-auto h-7 w-7 text-[#C9A462]" aria-hidden="true" />
              <h2
                id="continue-heading"
                className="mt-3 font-serif text-[21px] font-semibold text-[#ECEEF2]"
              >
                Empieza construyendo tu biblioteca
              </h2>
              <p className="mx-auto mt-1.5 max-w-md text-[13.5px] leading-relaxed text-[#8F98AB]">
                Aún no hay capítulos ni líneas importadas. Entra en Biblioteca / Importar para incorporar los primeros capítulos de Mihail Marin.
              </p>
              <button
                type="button"
                onClick={onOpenLibrary}
                className="mt-5 inline-flex items-center gap-2 rounded-md bg-[#C9A462] px-4 py-2 text-[13px] font-semibold text-[#111317] transition-colors hover:bg-[#D8B779]"
              >
                <Library className="h-4 w-4" aria-hidden="true" />
                <span>Biblioteca / Importar</span>
              </button>
            </div>
          )}
        </section>

        {/* Simplified Volume Cards */}
        <section aria-labelledby="volumes-heading" className="space-y-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2
              id="volumes-heading"
              className="font-serif text-[21px] font-semibold text-[#ECEEF2] max-md:text-[19px]"
            >
              Colección de Mihail Marin
            </h2>
            <button
              type="button"
              onClick={onOpenLibrary}
              className="whitespace-nowrap text-[12.5px] text-[#9BA3B4] transition-colors hover:text-[#C9A462]"
            >
              Gestionar volúmenes
            </button>
          </div>

          <div className="grid gap-4 md:grid-cols-3">
            {volumeCards.map((vol) => (
              <article
                key={vol.id}
                className="flex flex-col justify-between gap-5 rounded-xl border border-white/[0.08] bg-[#15181E] p-5 transition-colors hover:border-white/[0.15] max-md:gap-4 max-md:p-4"
              >
                <div className="space-y-1.5">
                  <h3 className="font-serif text-[19px] font-semibold text-[#ECEEF2]">
                    {vol.shortTitle}
                  </h3>
                  <p className="text-[12.5px] leading-snug text-[#8F98AB]">{vol.subtitle}</p>
                </div>

                {vol.isEmpty ? (
                  <div className="flex items-end justify-between gap-3 border-t border-white/[0.06] pt-3.5 max-md:flex-col max-md:items-start max-md:gap-2.5">
                    <p className="text-[12px] text-[#7C8699]">Volumen vacío</p>
                    <button
                      type="button"
                      onClick={onOpenLibrary}
                      className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[12.5px] font-medium text-[#C9A462] transition-colors hover:text-[#E5C98E]"
                    >
                      <span>Biblioteca / Importar</span>
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-3 border-t border-white/[0.06] pt-3.5 max-md:flex-col max-md:items-start max-md:gap-2.5">
                    <span className="text-[12px] text-[#9BA3B4] tabular-nums">
                      <span className="font-mono text-[#DCE1EC]">{vol.chapterCount}</span>{' '}
                      {vol.chapterCount === 1 ? 'capítulo' : 'capítulos'}
                    </span>
                    <button
                      type="button"
                      onClick={() => onOpenVolumeInSearch(vol.id)}
                      className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[12.5px] font-medium text-[#D8B779] transition-colors hover:text-[#F4EBD7]"
                    >
                      <span>Explorar variantes</span>
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                )}
              </article>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
