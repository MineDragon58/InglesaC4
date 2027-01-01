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
import {
  formatShortDate,
  getBestTrainingForLine,
  getMasteryMeta,
  rankLinesForReview,
} from '../lib/studyHelpers';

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
          timestamp: lastOpened.openedAt,
          sourceLabel: 'Última línea abierta',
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
          timestamp: recentProgress.lastPracticedAt,
          sourceLabel: 'Última línea entrenada',
        };
      }
    }

    const firstLine = searchIndex.lines[0];
    if (firstLine) {
      return {
        meta: firstLine,
        nodeId: null,
        timestamp: firstLine.line.provenance.importedAt,
        sourceLabel: 'Disponible para empezar',
      };
    }

    return null;
  }, [lastOpened, lineIndexById, trainingProgress, searchIndex.lines]);

  // Sober summary cards for Volumen 1, 2 and 3
  const volumeCards = useMemo(() => {
    return VOLUME_IDS.map((volId, idx) => {
      const source = sources.find((s) => s.id === volId);
      const volChapters = chapters.filter((c) => c.bookId === volId);
      const volLines = lines.filter((l) => l.sourceId === volId);
      const reviewedOrMastered = volLines.filter((l) => {
        const mastery = lineMeta[l.id]?.mastery;
        const practiced =
          Boolean(trainingProgress[`${l.id}:w`]) || Boolean(trainingProgress[`${l.id}:b`]);
        return mastery === 'mastered' || mastery === 'learning' || practiced;
      }).length;
      const masteredCount = volLines.filter((l) => lineMeta[l.id]?.mastery === 'mastered').length;
      const progressPct =
        volLines.length > 0 ? Math.round((reviewedOrMastered / volLines.length) * 100) : 0;

      return {
        id: volId,
        shortTitle: `Volumen ${idx + 1}`,
        subtitle: source?.title ?? `The English Opening — Vol. ${idx + 1}`,
        accentColor: source?.accentColor ?? '#C9A462',
        chapterCount: volChapters.length,
        lineCount: volLines.length,
        reviewedCount: reviewedOrMastered,
        masteredCount,
        progressPct,
        isEmpty: volChapters.length === 0 && volLines.length === 0,
      };
    });
  }, [sources, chapters, lines, lineMeta, trainingProgress]);

  // 3–5 lines needing review today
  const pendingReview = useMemo(
    () => rankLinesForReview(lines, trainingProgress, lineMeta).slice(0, 5),
    [lines, trainingProgress, lineMeta]
  );

  const continueMastery = continueTarget
    ? getMasteryMeta(lineMeta[continueTarget.meta.line.id]?.mastery)
    : null;
  const continueFav = continueTarget
    ? Boolean(lineMeta[continueTarget.meta.line.id]?.favorite)
    : false;
  const continueProgress = continueTarget
    ? getBestTrainingForLine(continueTarget.meta.line.id, trainingProgress)
    : null;

  return (
    <div className="study-scroll min-h-0 flex-1 overflow-y-auto px-5 py-8 lg:px-10 lg:py-10 max-md:overflow-x-hidden max-md:px-3 max-md:py-4">
      <div className="mx-auto max-w-[1160px] space-y-10">
        {/* Page Heading */}
        <header className="flex flex-wrap items-end justify-between gap-4 border-b border-white/[0.08] pb-5">
          <div>
            <h1 className="font-serif text-[32px] font-semibold tracking-tight text-[#ECEEF2] [text-wrap:balance]">
              Tu Repertorio
            </h1>
            <p className="mt-1.5 max-w-2xl text-[14px] leading-relaxed text-[#8F98AB]">
              Sala de estudio para los tres volúmenes de Mihail Marin sobre la Apertura Inglesa. Retoma una variante, revisa tu progreso o repasa las líneas pendientes.
            </p>
          </div>
          {lines.length > 0 && (
            <div className="flex items-center gap-3 text-[12.5px] text-[#8F98AB]">
              <span className="font-mono tabular-nums text-[#D4D9E4]">{chapters.length}</span>
              <span>{chapters.length === 1 ? 'capítulo' : 'capítulos'}</span>
              <span className="text-[#4F5666]" aria-hidden="true">·</span>
              <span className="font-mono tabular-nums text-[#D4D9E4]">{lines.length}</span>
              <span>{lines.length === 1 ? 'línea' : 'líneas'}</span>
            </div>
          )}
        </header>

        {/* Featured Block: Continuar donde lo dejaste */}
        <section aria-labelledby="continue-heading">
          {continueTarget ? (
            <div className="flex flex-col justify-between gap-6 rounded-lg border border-white/[0.09] bg-[#15181E] p-6 sm:flex-row sm:items-center lg:p-7">
              <div className="min-w-0 space-y-2">
                <p
                  id="continue-heading"
                  className="text-[12px] font-medium text-[#C9A462]"
                >
                  Continuar donde lo dejaste
                </p>

                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] text-[#8F98AB]">
                  <span style={{ color: continueTarget.meta.volumeAccent }} className="font-semibold">
                    {continueTarget.meta.volumeLabel}
                  </span>
                  <span className="text-[#4F5666]" aria-hidden="true">·</span>
                  <span>{continueTarget.meta.chapterLabel}</span>
                  {continueTarget.timestamp && (
                    <>
                      <span className="text-[#4F5666]" aria-hidden="true">·</span>
                      <span className="tabular-nums">
                        {formatShortDate(continueTarget.timestamp)}
                      </span>
                    </>
                  )}
                </div>

                <h2 className="flex items-center gap-2 font-serif text-[23px] font-semibold leading-snug text-[#ECEEF2]">
                  <span className="truncate">{continueTarget.meta.eventLabel}</span>
                  {continueFav && (
                    <Star
                      className="h-4 w-4 shrink-0 fill-[#C9A462] text-[#C9A462]"
                      aria-label="Favorita"
                    />
                  )}
                </h2>

                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[12.5px] text-[#9BA3B4]">
                  {continueMastery && (
                    <span className={continueMastery.textClass}>{continueMastery.label}</span>
                  )}
                  {continueProgress?.entry && (
                    <>
                      <span className="text-[#4F5666]" aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums text-[#8ED0AC]">
                        Mejor acierto: {continueProgress.entry.bestAccuracy}%
                      </span>
                    </>
                  )}
                  <span className="text-[#4F5666]" aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    {continueTarget.meta.line.stats.totalMoves} jugadas
                  </span>
                </div>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => onOpenInStudy(continueTarget.meta.line, continueTarget.nodeId)}
                  className="inline-flex items-center gap-2 whitespace-nowrap rounded-md bg-[#C9A462] px-4 py-2.5 text-[13px] font-semibold text-[#111317] transition-colors hover:bg-[#D8B779] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A462]/80"
                >
                  <BookOpen className="h-4 w-4" aria-hidden="true" />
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
                  className="inline-flex items-center gap-2 whitespace-nowrap rounded-md border border-white/[0.14] bg-[#1B2029] px-4 py-2.5 text-[13px] font-medium text-[#ECEEF2] transition-colors hover:border-[#C9A462]/50 hover:bg-[#222834] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A462]/60"
                >
                  <Dumbbell className="h-4 w-4 text-[#C9A462]" aria-hidden="true" />
                  <span>Entrenar</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="rounded-lg border border-white/[0.08] bg-[#15181E] p-8 text-center">
              <Library className="mx-auto h-7 w-7 text-[#C9A462]" aria-hidden="true" />
              <h2 id="continue-heading" className="mt-3 font-serif text-[21px] font-semibold text-[#ECEEF2]">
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

        {/* Three Sober Volume Cards */}
        <section aria-labelledby="volumes-heading" className="space-y-4">
          <div className="flex items-baseline justify-between gap-2">
            <h2 id="volumes-heading" className="font-serif text-[21px] font-semibold text-[#ECEEF2]">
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

          <div className="grid gap-5 md:grid-cols-3">
            {volumeCards.map((vol) => (
              <article
                key={vol.id}
                className="flex flex-col justify-between gap-5 rounded-lg border border-white/[0.08] bg-[#15181E] p-5 transition-colors hover:border-white/[0.15]"
              >
                <div className="space-y-2">
                  <div className="flex items-baseline justify-between gap-2">
                    <h3 className="font-serif text-[20px] font-semibold text-[#ECEEF2]">
                      {vol.shortTitle}
                    </h3>
                    {!vol.isEmpty && (
                      <span className="font-mono text-[12.5px] tabular-nums text-[#D8B779]">
                        {vol.progressPct}%
                      </span>
                    )}
                  </div>
                  <p className="text-[12.5px] leading-snug text-[#8F98AB]">{vol.subtitle}</p>
                </div>

                {vol.isEmpty ? (
                  <div className="space-y-3 border-t border-white/[0.06] pt-4">
                    <p className="text-[12.5px] leading-relaxed text-[#7C8699]">
                      Este volumen aún está vacío. Importa un capítulo cuando quieras empezar a estudiarlo.
                    </p>
                    <button
                      type="button"
                      onClick={onOpenLibrary}
                      className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-[#C9A462] transition-colors hover:text-[#E5C98E]"
                    >
                      <span>Biblioteca / Importar</span>
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                ) : (
                  <div className="space-y-3 border-t border-white/[0.06] pt-4">
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#0F1115]">
                      <div
                        className="h-full rounded-full transition-all duration-300"
                        style={{
                          width: `${vol.progressPct}%`,
                          backgroundColor: vol.accentColor,
                        }}
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-[#9BA3B4]">
                      <span className="font-mono tabular-nums text-[#DCE1EC]">
                        {vol.chapterCount}
                      </span>
                      <span>{vol.chapterCount === 1 ? 'capítulo' : 'capítulos'}</span>
                      <span className="text-[#4F5666]" aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums text-[#DCE1EC]">
                        {vol.reviewedCount}/{vol.lineCount}
                      </span>
                      <span>repasadas</span>
                      {vol.masteredCount > 0 && (
                        <>
                          <span className="text-[#4F5666]" aria-hidden="true">·</span>
                          <span className="text-[#8ED0AC]">
                            {vol.masteredCount} dominadas
                          </span>
                        </>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => onOpenVolumeInSearch(vol.id)}
                      className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-[#D8B779] transition-colors hover:text-[#F4EBD7]"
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

        {/* Pendientes de repaso (3–5 lines) */}
        {pendingReview.length > 0 && (
          <section aria-labelledby="review-heading" className="space-y-3.5">
            <div className="flex items-baseline justify-between gap-2">
              <h2 id="review-heading" className="font-serif text-[21px] font-semibold text-[#ECEEF2]">
                Pendientes de repaso
              </h2>
              <span className="text-[12.5px] text-[#7C8699]">
                Menor acierto o más tiempo sin practicar
              </span>
            </div>

            <div className="divide-y divide-white/[0.07] overflow-hidden rounded-lg border border-white/[0.08] bg-[#15181E]">
              {pendingReview.map((rec) => {
                const meta = lineIndexById.get(rec.line.id);
                const mastery = getMasteryMeta(rec.mastery);
                return (
                  <div
                    key={rec.line.id}
                    className="flex flex-col gap-3 px-5 py-3.5 transition-colors hover:bg-white/[0.02] sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-[#8F98AB]">
                        <span
                          className="font-semibold"
                          style={{ color: meta?.volumeAccent ?? '#C9A462' }}
                        >
                          {meta?.volumeLabel ?? rec.line.sourceId}
                        </span>
                        <span className="text-[#4F5666]" aria-hidden="true">·</span>
                        <span className="truncate">{meta?.chapterLabel ?? rec.line.provenance.chapter}</span>
                        <span className="text-[#4F5666]" aria-hidden="true">·</span>
                        <span className={mastery.textClass}>{mastery.label}</span>
                      </div>

                      <div className="flex items-center gap-2">
                        <h3 className="truncate font-serif text-[15.5px] font-semibold text-[#ECEEF2]">
                          {meta?.eventLabel ?? rec.line.title}
                        </h3>
                        {rec.favorite && (
                          <Star
                            className="h-3.5 w-3.5 shrink-0 fill-[#C9A462] text-[#C9A462]"
                            aria-label="Favorita"
                          />
                        )}
                      </div>

                      <p className="text-[12px] text-[#9BA3B4]">{rec.reason}</p>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => onOpenInStudy(rec.line, null)}
                        className="whitespace-nowrap rounded-md border border-white/[0.12] bg-[#1B2029] px-3 py-1.5 text-[12px] font-medium text-[#D4D9E4] transition-colors hover:border-white/[0.22] hover:text-[#ECEEF2]"
                      >
                        Estudio
                      </button>
                      <button
                        type="button"
                        onClick={() => onTrainLine(rec.line, null, rec.side)}
                        className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-[#C9A462]/45 bg-[#C9A462]/12 px-3 py-1.5 text-[12px] font-semibold text-[#F4EBD7] transition-colors hover:bg-[#C9A462]/22"
                      >
                        <Dumbbell className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Entrenar</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
