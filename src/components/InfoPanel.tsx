import { useState } from 'react';
import {
  ArrowRight,
  GitBranch,
  MessageSquareText,
  Pencil,
  Check,
  X,
  AlertCircle,
} from 'lucide-react';
import type {
  BookSource,
  ContinuationGroup,
  ImportedLine,
  PositionEntry,
  PositionRecord,
} from '../types/database';
import { describeNag, formatNag } from '../lib/chessUtils';

interface InfoPanelProps {
  currentFen: string;
  positionRecord: PositionRecord;
  sources: BookSource[];
  activeNodeId: string | null;
  onPlayContinuation: (cont: ContinuationGroup) => void;
  onJumpToEntry: (entry: PositionEntry) => void;
  onUpdateLineProvenance: (
    lineId: string,
    updates: { chapter: string; page: string; section: string; sourceId: string }
  ) => void;
}

export function InfoPanel({
  currentFen,
  positionRecord,
  sources,
  activeNodeId,
  onPlayContinuation,
  onJumpToEntry,
  onUpdateLineProvenance,
}: InfoPanelProps) {
  const [editingLineId, setEditingLineId] = useState<string | null>(null);
  const [draftChapter, setDraftChapter] = useState('');
  const [draftPage, setDraftPage] = useState('');
  const [draftSection, setDraftSection] = useState('');
  const [draftSourceId, setDraftSourceId] = useState('');

  const startEditing = (line: ImportedLine) => {
    setEditingLineId(line.id);
    setDraftChapter(line.provenance.chapter);
    setDraftPage(line.provenance.page);
    setDraftSection(line.provenance.section ?? '');
    setDraftSourceId(line.sourceId);
  };

  const saveEditing = (lineId: string) => {
    onUpdateLineProvenance(lineId, {
      chapter: draftChapter.trim() || 'Sin capítulo asignado',
      page: draftPage.trim() || 'Sin página',
      section: draftSection.trim(),
      sourceId: draftSourceId,
    });
    setEditingLineId(null);
  };

  // Prioritize the actively selected node's entry, then list all other book entries reaching this position
  const orderedEntries = [...positionRecord.arrivingEntries].sort((a, b) => {
    if (a.node?.id === activeNodeId) return -1;
    if (b.node?.id === activeNodeId) return 1;
    return 0;
  });

  // Deduplicate provenance summary cards by (lineId + effectiveChapter + effectivePage)
  const uniqueProvenanceEntries = orderedEntries.filter(
    (entry, idx, arr) =>
      arr.findIndex(
        (other) =>
          other.line.id === entry.line.id &&
          other.effectiveChapter === entry.effectiveChapter &&
          other.effectivePage === entry.effectivePage &&
          other.node?.id === entry.node?.id
      ) === idx
  );

  const commentEntries = uniqueProvenanceEntries.filter(
    (e) => e.comments.length > 0
  );

  return (
    <aside className="study-scroll flex min-h-0 flex-col overflow-y-auto border-l border-white/[0.08] bg-[#15181E]">
      {/* Section 1: Available continuations */}
      <section className="border-b border-white/[0.08] p-4">
        <div className="mb-3 flex items-baseline justify-between gap-2">
          <h2 className="text-[13px] font-semibold text-[#ECEEF2]">
            Continuaciones registradas
          </h2>
          <span className="font-mono text-[11.5px] tabular-nums text-[#7C8699]">
            {positionRecord.continuations.length}
          </span>
        </div>

        {!positionRecord.isDocumented ? (
          <div className="rounded-md border border-[#D98C5F]/25 bg-[#D98C5F]/[0.06] p-3.5">
            <div className="flex items-start gap-2.5">
              <AlertCircle
                className="mt-0.5 h-4 w-4 shrink-0 text-[#D98C5F]"
                aria-hidden="true"
              />
              <div className="space-y-1">
                <p className="text-[13px] font-medium text-[#E8B28F]">
                  Posición no documentada
                </p>
                <p className="text-[12.5px] leading-relaxed text-[#A5988F]">
                  Esta posición no figura en ninguno de los libros ni archivos PGN cargados. No se generan sugerencias automáticas ni valoraciones de motor.
                </p>
              </div>
            </div>
          </div>
        ) : positionRecord.continuations.length === 0 ? (
          <p className="text-[12.5px] leading-relaxed text-[#7C8699]">
            Final de línea documentada. No hay más continuaciones registradas después de esta jugada en las fuentes activas.
          </p>
        ) : (
          <div className="divide-y divide-white/[0.06] rounded-md border border-white/[0.08] bg-[#111419]">
            {positionRecord.continuations.map((cont) => {
              const firstEntry = cont.entries[0];
              return (
                <button
                  key={cont.uci}
                  type="button"
                  onClick={() => onPlayContinuation(cont)}
                  className="group flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left transition-colors hover:bg-[#1B2029] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[#C9A462]/70"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[14px] font-semibold tabular-nums text-[#ECEEF2] group-hover:text-[#F4EBD7]">
                        {cont.san}
                      </span>
                      {cont.nags.length > 0 && (
                        <span
                          className="font-mono text-[12px] font-semibold text-[#C9A462]"
                          title={cont.nags.map(describeNag).join(' · ')}
                        >
                          {cont.nags.map(formatNag).join('')}
                        </span>
                      )}
                      {cont.isTranspositionTarget && (
                        <span
                          className="inline-flex items-center gap-1 text-[11px] text-[#7DA2D6]"
                          title="Transpone a una posición con múltiples órdenes"
                        >
                          <GitBranch className="h-3 w-3" aria-hidden="true" />
                        </span>
                      )}
                      {cont.hasComments && (
                        <MessageSquareText
                          className="h-3 w-3 text-[#6E778A]"
                          aria-label="Con comentarios"
                        />
                      )}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11px] text-[#7C8699]">
                      {cont.sourceIds.map((sid, idx) => {
                        const src = sources.find((s) => s.id === sid);
                        return (
                          <span key={sid} className="inline-flex items-center gap-1">
                            {idx > 0 && <span aria-hidden="true">·</span>}
                            <span style={{ color: src?.accentColor }}>
                              {src?.shortLabel ?? sid}
                            </span>
                          </span>
                        );
                      })}
                      <span aria-hidden="true">·</span>
                      <span className="truncate">{firstEntry.effectiveChapter}</span>
                      {cont.entries.length > 1 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">
                            {cont.entries.length} ref.
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                  <ArrowRight
                    className="h-3.5 w-3.5 shrink-0 text-[#5E6778] transition-transform group-hover:translate-x-0.5 group-hover:text-[#C9A462]"
                    aria-hidden="true"
                  />
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* Section 2: Verbatim Commentary */}
      <section className="border-b border-white/[0.08] p-4">
        <h2 className="mb-3 text-[13px] font-semibold text-[#ECEEF2]">
          Comentarios
        </h2>
        {commentEntries.length === 0 ? (
          <p className="text-[12.5px] leading-relaxed text-[#7C8699]">
            {positionRecord.isDocumented
              ? 'No hay comentarios asociados directamente a esta jugada.'
              : 'Sin comentarios porque la posición no está registrada en la base.'}
          </p>
        ) : (
          <div className="space-y-4">
            {commentEntries.map((entry, idx) => (
              <article
                key={`${entry.line.id}-${entry.node?.id ?? 'root'}-${idx}`}
                className="space-y-2"
              >
                <div className="flex flex-wrap items-center gap-x-1.5 text-[11.5px] text-[#8F98AB]">
                  <span
                    className="font-semibold"
                    style={{ color: entry.source.accentColor }}
                  >
                    {entry.source.shortLabel}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{entry.effectiveChapter}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono text-[11px] tabular-nums">
                    {entry.effectivePage}
                  </span>
                  {entry.node && entry.node.nags.length > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono text-[#C9A462]">
                        {entry.node.nags.map(formatNag).join(' ')} (
                        {entry.node.nags.map(describeNag).join(', ')})
                      </span>
                    </>
                  )}
                </div>
                {entry.comments.map((text, cIdx) => (
                  <p
                    key={cIdx}
                    className="font-serif text-[14.5px] leading-[1.68] text-[#DFE3EC]"
                  >
                    {text}
                  </p>
                ))}
              </article>
            ))}
          </div>
        )}
      </section>

      {/* Section 3: Provenance (Book, Volume, Chapter, Page) */}
      <section className="p-4">
        <div className="mb-3 flex items-baseline justify-between gap-2">
          <h2 className="text-[13px] font-semibold text-[#ECEEF2]">
            Procedencia editorial
          </h2>
          {uniqueProvenanceEntries.length > 1 && (
            <span className="font-mono text-[11px] tabular-nums text-[#7DA2D6]">
              {uniqueProvenanceEntries.length} registros
            </span>
          )}
        </div>

        {uniqueProvenanceEntries.length === 0 ? (
          <p className="text-[12.5px] leading-relaxed text-[#7C8699]">
            Sin registro de libro, volumen, capítulo ni página para esta posición.
          </p>
        ) : (
          <div className="space-y-3">
            {uniqueProvenanceEntries.map((entry, idx) => {
              const isEditing = editingLineId === entry.line.id;
              return (
                <div
                  key={`${entry.line.id}-${entry.node?.id ?? 'root'}-prov-${idx}`}
                  className="rounded-md border border-white/[0.08] bg-[#111419] p-3"
                >
                  {isEditing ? (
                    <div className="space-y-2.5">
                      <div>
                        <label className="mb-1 block text-[11px] text-[#8F98AB]">
                          Libro / Volumen
                        </label>
                        <select
                          value={draftSourceId}
                          onChange={(e) => setDraftSourceId(e.target.value)}
                          className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2 py-1.5 text-[12px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                        >
                          {sources.map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.shortLabel} — {s.title}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className="mb-1 block text-[11px] text-[#8F98AB]">
                            Capítulo
                          </label>
                          <input
                            type="text"
                            value={draftChapter}
                            onChange={(e) => setDraftChapter(e.target.value)}
                            className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2 py-1.5 text-[12px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                          />
                        </div>
                        <div>
                          <label className="mb-1 block text-[11px] text-[#8F98AB]">
                            Página(s)
                          </label>
                          <input
                            type="text"
                            value={draftPage}
                            onChange={(e) => setDraftPage(e.target.value)}
                            className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2 py-1.5 font-mono text-[12px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                          />
                        </div>
                      </div>
                      <div>
                        <label className="mb-1 block text-[11px] text-[#8F98AB]">
                          Sección / Subcapítulo (opcional)
                        </label>
                        <input
                          type="text"
                          value={draftSection}
                          onChange={(e) => setDraftSection(e.target.value)}
                          className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2 py-1.5 text-[12px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                        />
                      </div>
                      <div className="flex items-center justify-end gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => setEditingLineId(null)}
                          className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11.5px] text-[#9BA3B4] hover:text-[#ECEEF2]"
                        >
                          <X className="h-3 w-3" />
                          Cancelar
                        </button>
                        <button
                          type="button"
                          onClick={() => saveEditing(entry.line.id)}
                          className="inline-flex items-center gap-1 rounded bg-[#C9A462] px-2.5 py-1 text-[11.5px] font-semibold text-[#111317] hover:bg-[#D8B779]"
                        >
                          <Check className="h-3 w-3" />
                          Guardar
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p
                            className="text-[11.5px] font-semibold"
                            style={{ color: entry.source.accentColor }}
                          >
                            {entry.source.shortLabel} · {entry.source.volume}
                          </p>
                          <p className="mt-0.5 font-serif text-[14px] font-medium leading-snug text-[#ECEEF2]">
                            {entry.source.title}
                          </p>
                          <p className="text-[11.5px] text-[#7C8699]">
                            {entry.source.author}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => startEditing(entry.line)}
                          title="Editar capítulo, página o volumen de esta entrada"
                          className="shrink-0 rounded p-1 text-[#6E778A] hover:bg-white/[0.06] hover:text-[#ECEEF2]"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                      </div>

                      <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t border-white/[0.06] pt-2.5 text-[12px]">
                        <dt className="text-[#6E778A]">Capítulo</dt>
                        <dd className="text-[#D4D9E4]">{entry.effectiveChapter}</dd>
                        <dt className="text-[#6E778A]">Página</dt>
                        <dd className="font-mono tabular-nums text-[#D4D9E4]">
                          {entry.effectivePage}
                        </dd>
                        {entry.effectiveSection && (
                          <>
                            <dt className="text-[#6E778A]">Sección</dt>
                            <dd className="text-[#D4D9E4]">
                              {entry.effectiveSection}
                            </dd>
                          </>
                        )}
                        <dt className="text-[#6E778A]">Entrada</dt>
                        <dd className="truncate text-[#B8C0CF]">
                          <button
                            type="button"
                            onClick={() => onJumpToEntry(entry)}
                            className="text-left hover:text-[#C9A462] hover:underline"
                          >
                            {entry.line.title}
                          </button>
                        </dd>
                      </dl>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Current FEN reference */}
        <div className="mt-5 border-t border-white/[0.06] pt-3">
          <p className="mb-1 text-[11px] font-medium text-[#6E778A]">
            FEN de la posición
          </p>
          <p className="break-all font-mono text-[11px] leading-relaxed text-[#7C8699]">
            {currentFen}
          </p>
        </div>
      </section>
    </aside>
  );
}
