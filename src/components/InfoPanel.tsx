import { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronRight,
  FileCode2,
  GitBranch,
  MessageSquareText,
  Star,
  Trash2,
} from 'lucide-react';
import type {
  BookSource,
  CommentFontSizeId,
  ContinuationGroup,
  ImportedLine,
  LineStudyMeta,
  MasteryStatus,
  PositionEntry,
  PositionRecord,
  VariationNode,
} from '../types/database';
import { describeNag, formatNag } from '../lib/chessUtils';
import {
  COMMENT_FONT_SIZES,
  MASTERY_OPTIONS,
  buildCompactBreadcrumb,
  getCommentFontClass,
} from '../lib/studyHelpers';
import { canPromoteNodeToMainLine } from '../lib/promoteVariation';
import { getEditableNodeComment } from '../lib/studyEdit';
import type { PrioritizedContinuationInfo } from '../lib/studyContinuationPriority';

interface InfoPanelProps {
  currentFen: string;
  positionRecord: PositionRecord;
  continuationMeta?: Map<string, PrioritizedContinuationInfo>;
  hasActiveChapterMoves?: boolean;
  sources: BookSource[];
  activeNodeId: string | null;
  activeLine: ImportedLine | null;
  lineMeta: Record<string, LineStudyMeta>;
  commentFontSize: CommentFontSizeId;
  onChangeCommentFontSize: (size: CommentFontSizeId) => void;
  onUpdateLineStudyMeta: (lineId: string, patch: Partial<LineStudyMeta>) => void;
  onPlayContinuation: (cont: ContinuationGroup) => void;
  onJumpToEntry: (entry: PositionEntry) => void;
  onUpdateLineProvenance: (
    lineId: string,
    updates: { chapter: string; page: string; section: string; sourceId: string }
  ) => void;
  onPromoteVariation?: (node: VariationNode, line: ImportedLine) => void;
  isEditMode?: boolean;
  onUpdateNodeComment?: (nodeId: string, line: ImportedLine, newComment: string) => void;
  onRequestDeleteFromHere?: (node: VariationNode, line: ImportedLine) => void;
  onOpenPgnPreview?: () => void;
}

export function InfoPanel({
  currentFen: _currentFen,
  positionRecord,
  continuationMeta,
  hasActiveChapterMoves = false,
  sources,
  activeNodeId,
  activeLine,
  lineMeta,
  commentFontSize,
  onChangeCommentFontSize,
  onUpdateLineStudyMeta,
  onPlayContinuation,
  onJumpToEntry: _onJumpToEntry,
  onUpdateLineProvenance: _onUpdateLineProvenance,
  onPromoteVariation,
  isEditMode = false,
  onUpdateNodeComment,
  onRequestDeleteFromHere,
  onOpenPgnPreview,
}: InfoPanelProps) {
  const [draftNodeComment, setDraftNodeComment] = useState('');
  const [activeTab, setActiveTab] = useState<'marin' | 'notes' | 'continuations'>('marin');

  // Prioritize the actively selected node's entry, then list all other book entries reaching this position
  const orderedEntries = [...positionRecord.arrivingEntries].sort((a, b) => {
    if (a.node?.id === activeNodeId) return -1;
    if (b.node?.id === activeNodeId) return 1;
    return 0;
  });

  // Deduplicate provenance summary cards by (lineId + effectiveChapter + effectivePage + nodeId)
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

  const commentEntries = uniqueProvenanceEntries.filter((e) => e.comments.length > 0);
  const primaryEntry = uniqueProvenanceEntries[0] ?? null;
  const targetLine = activeLine ?? primaryEntry?.line ?? null;
  const targetSource = targetLine
    ? sources.find((s) => s.id === targetLine.sourceId) ?? primaryEntry?.source
    : undefined;

  const moveLabel = primaryEntry?.node
    ? primaryEntry.node.turn === 'w'
      ? `${primaryEntry.node.moveNumber}. ${primaryEntry.node.san}`
      : `${primaryEntry.node.moveNumber}... ${primaryEntry.node.san}`
    : null;

  const breadcrumbParts = targetLine
    ? buildCompactBreadcrumb(
        targetSource?.shortLabel ?? '',
        primaryEntry?.effectiveChapter ?? targetLine.provenance.chapter,
        targetLine.headers.Event && targetLine.headers.Event !== '?'
          ? targetLine.headers.Event
          : targetLine.title,
        moveLabel
      )
    : [];

  const targetMeta = targetLine ? lineMeta[targetLine.id] : undefined;
  const targetMastery: MasteryStatus = targetMeta?.mastery ?? 'unseen';
  const targetFavorite = Boolean(targetMeta?.favorite);
  const targetNotes = targetMeta?.notes ?? '';
  const commentFontClass = getCommentFontClass(commentFontSize);

  const activeNodeObj = (() => {
    if (!targetLine || !activeNodeId) return null;
    const findNode = (nodes: VariationNode[]): VariationNode | null => {
      for (const n of nodes) {
        if (n.id === activeNodeId) return n;
        const found = findNode(n.children);
        if (found) return found;
      }
      return null;
    };
    return findNode(targetLine.rootNodes);
  })();

  const promotableNode = (() => {
    if (!targetLine || !activeNodeId || !onPromoteVariation) return null;
    if (!canPromoteNodeToMainLine(targetLine, activeNodeId)) return null;
    return activeNodeObj;
  })();

  const savedNodeComment = getEditableNodeComment(activeNodeObj);
  const isNodeCommentDirty = draftNodeComment.trim() !== savedNodeComment.trim();

  useEffect(() => {
    setDraftNodeComment(savedNodeComment);
  }, [activeNodeId, targetLine?.id, savedNodeComment]);

  const hasBookComments = commentEntries.length > 0;
  const hasPersonalNotes = targetNotes.trim().length > 0;
  const continuationsCount = positionRecord.continuations.length;

  return (
    <aside className="flex min-h-0 flex-1 flex-col overflow-hidden border-l border-white/[0.08] bg-[#15181E] max-md:flex-none max-md:overflow-visible max-md:border-l-0 max-md:border-t max-md:border-white/[0.08]">
      {/* Fixed Header: Breadcrumbs + Promote/Edit + Mastery & Favorite controls */}
      {targetLine && (
        <div className="shrink-0 space-y-2 border-b border-white/[0.08] bg-[#13161C] px-3.5 py-2.5">
          <nav
            aria-label="Ubicación en el árbol de variantes"
            className="flex flex-wrap items-center gap-1 text-[11.5px] text-[#9BA3B4]"
          >
            {breadcrumbParts.map((part, idx) => {
              const isLast = idx === breadcrumbParts.length - 1;
              return (
                <span key={`${part}-${idx}`} className="inline-flex min-w-0 items-center gap-1">
                  {idx > 0 && (
                    <ChevronRight className="h-3 w-3 shrink-0 text-[#555E70]" aria-hidden="true" />
                  )}
                  <span
                    className={`truncate ${
                      idx === 0
                        ? 'font-semibold'
                        : isLast
                          ? 'font-medium text-[#ECEEF2]'
                          : 'text-[#9BA3B4]'
                    }`}
                    style={idx === 0 && targetSource?.accentColor ? { color: targetSource.accentColor } : undefined}
                  >
                    {part}
                  </span>
                </span>
              );
            })}
          </nav>

          {isEditMode && targetLine ? (
            <div className="space-y-1.5 rounded-md border border-[#C9A462]/35 bg-[#C9A462]/[0.07] p-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[#E8C98A]">
                  Modo Edición
                </span>
                {onOpenPgnPreview && (
                  <button
                    type="button"
                    onClick={onOpenPgnPreview}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-[#D8C294] hover:bg-[#C9A462]/15 hover:text-[#FFF3D8]"
                  >
                    <FileCode2 className="h-3 w-3" aria-hidden="true" />
                    Ver PGN
                  </button>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {activeNodeObj && onPromoteVariation && (
                  <button
                    type="button"
                    onClick={() => onPromoteVariation(activeNodeObj, targetLine)}
                    disabled={!promotableNode}
                    title={
                      promotableNode
                        ? 'Convertir esta variante en línea principal'
                        : 'Esta jugada ya pertenece a la línea principal'
                    }
                    className="inline-flex flex-1 items-center justify-center gap-1 whitespace-nowrap rounded border border-[#C9A462]/40 bg-[#C9A462]/14 px-2 py-1 text-[11px] font-medium text-[#F4EBD7] transition-colors hover:bg-[#C9A462]/24 disabled:opacity-45 disabled:hover:bg-[#C9A462]/14"
                  >
                    <ArrowUp className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>{promotableNode ? 'Promover variante' : 'Línea principal'}</span>
                  </button>
                )}
                {activeNodeObj && onRequestDeleteFromHere && (
                  <button
                    type="button"
                    onClick={() => onRequestDeleteFromHere(activeNodeObj, targetLine)}
                    className="inline-flex flex-1 items-center justify-center gap-1 whitespace-nowrap rounded border border-[#E06C65]/40 bg-[#E06C65]/12 px-2 py-1 text-[11px] font-medium text-[#F3A59F] transition-colors hover:bg-[#E06C65]/22"
                  >
                    <Trash2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>Eliminar desde aquí</span>
                  </button>
                )}
              </div>
            </div>
          ) : (
            promotableNode &&
            targetLine &&
            onPromoteVariation && (
              <button
                type="button"
                onClick={() => onPromoteVariation(promotableNode, targetLine)}
                className="flex w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-[#C9A462]/40 bg-[#C9A462]/14 px-2.5 py-1.5 text-[11.5px] font-medium text-[#F4EBD7] transition-colors hover:bg-[#C9A462]/24"
              >
                <ArrowUp className="h-3.5 w-3.5 shrink-0 text-[#E8C98A]" aria-hidden="true" />
                <span>Convertir en variante principal</span>
              </button>
            )
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              role="group"
              aria-label="Estado de dominio de esta línea"
              className="inline-flex items-center gap-1 rounded-md border border-white/[0.07] bg-[#0F1115] p-0.5"
            >
              {MASTERY_OPTIONS.map((opt) => {
                const isActive = targetMastery === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => onUpdateLineStudyMeta(targetLine.id, { mastery: opt.id })}
                    className={`whitespace-nowrap rounded-[4px] border px-2 py-1 text-[11px] font-medium transition-colors ${
                      isActive
                        ? opt.activeClass
                        : 'border-transparent text-[#7C8699] hover:text-[#D4D9E4]'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={() =>
                onUpdateLineStudyMeta(targetLine.id, { favorite: !targetFavorite })
              }
              aria-pressed={targetFavorite}
              title={targetFavorite ? 'Quitar de favoritas' : 'Marcar como favorita'}
              className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                targetFavorite
                  ? 'border-[#C9A462]/50 bg-[#C9A462]/14 text-[#F4EBD7]'
                  : 'border-white/[0.08] bg-[#161920] text-[#8F98AB] hover:border-white/[0.18] hover:text-[#ECEEF2]'
              }`}
            >
              <Star
                className={`h-3.5 w-3.5 ${
                  targetFavorite ? 'fill-[#C9A462] text-[#C9A462]' : ''
                }`}
                aria-hidden="true"
              />
              <span>Favorita</span>
            </button>
          </div>
        </div>
      )}

      {/* Tab Bar */}
      <div
        role="tablist"
        aria-label="Secciones del panel de estudio"
        className="mobile-tabs-scroll flex w-full min-w-0 shrink-0 flex-nowrap items-center justify-between gap-1 overflow-hidden border-b border-white/[0.08] bg-[#13161C] px-3 pt-1.5 max-md:justify-start max-md:gap-3"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'marin'}
          onClick={() => setActiveTab('marin')}
          className={`inline-flex min-w-0 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap border-b-2 px-1.5 py-2 text-[12px] font-medium transition-colors ${
            activeTab === 'marin'
              ? 'border-[#C9A462] text-[#F4EBD7]'
              : 'border-transparent text-[#8F98AB] hover:text-[#ECEEF2]'
          }`}
        >
          <span>Marin</span>
          {hasBookComments && (
            <span
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#C9A462]"
              title="Esta jugada tiene comentarios del libro"
              aria-label="Con comentarios del libro"
            />
          )}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'notes'}
          onClick={() => setActiveTab('notes')}
          className={`inline-flex min-w-0 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap border-b-2 px-1.5 py-2 text-[12px] font-medium transition-colors ${
            activeTab === 'notes'
              ? 'border-[#C9A462] text-[#F4EBD7]'
              : 'border-transparent text-[#8F98AB] hover:text-[#ECEEF2]'
          }`}
        >
          <span>Mis notas</span>
          {hasPersonalNotes && (
            <span
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#5FB88A]"
              title="Tienes apuntes guardados en esta variante"
              aria-label="Con apuntes guardados"
            />
          )}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'continuations'}
          onClick={() => setActiveTab('continuations')}
          className={`inline-flex min-w-0 shrink-0 items-center justify-center gap-1 whitespace-nowrap border-b-2 px-1.5 py-2 text-[12px] font-medium transition-colors ${
            activeTab === 'continuations'
              ? 'border-[#C9A462] text-[#F4EBD7]'
              : 'border-transparent text-[#8F98AB] hover:text-[#ECEEF2]'
          }`}
          title={`Continuaciones (${continuationsCount})`}
        >
          <span className="hidden xl:inline">Continuaciones</span>
          <span className="xl:hidden">Cont.</span>
          <span className="shrink-0 font-mono text-[11px] tabular-nums opacity-80">
            ({continuationsCount})
          </span>
        </button>
      </div>

      {/* Scrollable Active Tab Content */}
      <div className="study-scroll flex min-h-0 flex-1 flex-col overflow-y-auto max-md:overflow-visible">
        {activeTab === 'marin' && (
          <section className="flex-1 px-3.5 py-3">
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <h2 className="text-[12.5px] font-semibold text-[#ECEEF2]">
                Comentarios de Marin
              </h2>
          <div
            role="group"
            aria-label="Tamaño de letra de comentarios"
            className="inline-flex items-center gap-0.5 rounded-md border border-white/[0.07] bg-[#0F1115] p-0.5"
          >
            {COMMENT_FONT_SIZES.map((sz) => {
              const active = commentFontSize === sz.id;
              return (
                <button
                  key={sz.id}
                  type="button"
                  title={`Tamaño de comentario: ${sz.label}`}
                  onClick={() => onChangeCommentFontSize(sz.id)}
                  className={`rounded-[3px] px-1.5 py-0.5 font-serif text-[11.5px] transition-colors ${
                    active
                      ? 'bg-[#222834] font-semibold text-[#F4EBD7]'
                      : 'text-[#7C8699] hover:text-[#D4D9E4]'
                  }`}
                >
                  {sz.shortLabel}
                </button>
              );
            })}
          </div>
        </div>

        {isEditMode && activeNodeObj && targetLine && onUpdateNodeComment ? (
          <div className="space-y-2">
            <label
              htmlFor={`edit-comment-${activeNodeObj.id}`}
              className="block text-[11.5px] text-[#9BA3B4]"
            >
              Editar comentario de{' '}
              <span className="font-mono font-semibold text-[#F4EBD7]">
                {activeNodeObj.turn === 'w'
                  ? `${activeNodeObj.moveNumber}. ${activeNodeObj.san}`
                  : `${activeNodeObj.moveNumber}... ${activeNodeObj.san}`}
              </span>
            </label>
            <textarea
              id={`edit-comment-${activeNodeObj.id}`}
              value={draftNodeComment}
              onChange={(e) => setDraftNodeComment(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && isNodeCommentDirty) {
                  e.preventDefault();
                  onUpdateNodeComment(activeNodeObj.id, targetLine, draftNodeComment);
                }
              }}
              rows={4}
              placeholder="Escribe o corrige la anotación teórica de esta jugada..."
              className={`w-full resize-y rounded-md border border-[#C9A462]/35 bg-[#101318] px-2.5 py-2 font-serif text-[#ECEEF2] placeholder:font-sans placeholder:text-[#5B6374] focus:border-[#C9A462]/70 focus:outline-none ${commentFontClass}`}
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10.5px] text-[#6E778A]">
                {isNodeCommentDirty ? 'Cambios sin guardar' : 'Guardado en el árbol y PGN'}
              </span>
              <div className="flex items-center gap-1.5">
                {isNodeCommentDirty && (
                  <button
                    type="button"
                    onClick={() => setDraftNodeComment(savedNodeComment)}
                    className="rounded px-2 py-1 text-[11.5px] text-[#9BA3B4] hover:text-[#ECEEF2]"
                  >
                    Descartar
                  </button>
                )}
                <button
                  type="button"
                  disabled={!isNodeCommentDirty}
                  onClick={() =>
                    onUpdateNodeComment(activeNodeObj.id, targetLine, draftNodeComment)
                  }
                  className="inline-flex items-center gap-1 rounded bg-[#C9A462] px-2.5 py-1 text-[11.5px] font-semibold text-[#111317] transition-colors hover:bg-[#D8B779] disabled:opacity-40"
                >
                  <Check className="h-3 w-3" aria-hidden="true" />
                  <span>Guardar</span>
                </button>
              </div>
            </div>
          </div>
        ) : commentEntries.length === 0 ? (
          <p className="text-[13px] leading-relaxed text-[#7C8699]">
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
                    className={`font-serif text-[#E3E7F0] ${commentFontClass}`}
                  >
                    {text}
                  </p>
                ))}
              </article>
            ))}
          </div>
        )}

          </section>
        )}

        {activeTab === 'notes' && (
          <section className="flex min-h-0 flex-1 flex-col p-3.5">
            {targetLine ? (
              <div className="flex min-h-0 flex-1 flex-col rounded-lg border border-[#C9A462]/35 bg-[#C9A462]/[0.06] p-3.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.03)]">
                <div className="mb-2.5 flex shrink-0 items-center justify-between gap-2">
                  <label
                    htmlFor={`personal-notes-${targetLine.id}`}
                    className="text-[12.5px] font-semibold tracking-[0.01em] text-[#E8C98A]"
                  >
                    Mis notas
                  </label>
                  <span className="text-[11px] font-medium text-[#9BA3B4]">
                    Auto-guardado
                  </span>
                </div>
                <textarea
                  id={`personal-notes-${targetLine.id}`}
                  value={targetNotes}
                  onChange={(e) =>
                    onUpdateLineStudyMeta(targetLine.id, { notes: e.target.value })
                  }
                  placeholder="Tus apuntes propios sobre esta variante..."
                  className="study-scroll min-h-[220px] w-full flex-1 resize-none rounded-md border border-[#C9A462]/25 bg-[#0F1218] px-3 py-2.5 text-[13.5px] leading-relaxed text-[#ECEEF2] placeholder:text-[#6B7487] focus:border-[#C9A462]/65 focus:bg-[#0D1016] focus:outline-none focus:ring-1 focus:ring-[#C9A462]/35"
                />
              </div>
            ) : (
              <p className="text-[13px] leading-relaxed text-[#7C8699]">
                Selecciona una línea o capítulo para añadir tus apuntes personales.
              </p>
            )}
          </section>
        )}

        {activeTab === 'continuations' && (
          <section className="flex-1 px-3.5 py-3">
            <div className="mb-2.5 flex items-baseline justify-between gap-2">
              <h2 className="text-[12.5px] font-semibold text-[#ECEEF2]">
                Continuaciones registradas
              </h2>
              <span className="font-mono text-[11.5px] tabular-nums text-[#7C8699]">
                {continuationsCount}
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
              const meta = continuationMeta?.get(cont.uci);
              const isPrimary = Boolean(meta?.isPrimaryForActiveChapter);
              const isOtherChapter =
                hasActiveChapterMoves && meta && !meta.isFromActiveChapter;
              return (
                <button
                  key={cont.uci}
                  type="button"
                  onClick={() => onPlayContinuation(cont)}
                  className={`group flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-[#1B2029] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[#C9A462]/70 ${
                    isPrimary
                      ? 'bg-[#C9A462]/[0.06]'
                      : isOtherChapter
                        ? 'opacity-70 hover:opacity-100'
                        : ''
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`font-mono text-[14px] font-semibold tabular-nums ${
                          isPrimary
                            ? 'text-[#F4EBD7]'
                            : 'text-[#ECEEF2] group-hover:text-[#F4EBD7]'
                        }`}
                      >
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
                      {isPrimary && (
                        <span className="rounded bg-[#C9A462]/20 px-1.5 py-0.5 text-[10px] font-semibold text-[#E8C98A]">
                          Principal
                        </span>
                      )}
                      {isOtherChapter && (
                        <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-[#8F98AB]">
                          Otro capítulo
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
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11.5px] text-[#7C8699]">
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
        )}
      </div>
    </aside>
  );
}
