import { useEffect, useMemo, useRef, useState } from 'react';
import { Chess, type Square } from 'chess.js';
import { Chessboard, type Arrow, type PieceDropHandlerArgs, type SquareHandlerArgs } from 'react-chessboard';
import {
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Copy,
  Check,
  ExternalLink,
  FlipVertical2,
  MoreVertical,
  MoveUpRight,
  RotateCcw,
  AlertCircle,
  BookOpen,
  GitBranch,
  PanelLeft,
  Pencil,
  Plus,
  Replace,
  Trash2,
  Undo2,
  FileCode2,
} from 'lucide-react';
import type { BoardThemeId, PathStep, PositionEntry, PositionRecord } from '../types/database';
import { getLegalPromotion, getTurnFromFen } from '../lib/chessUtils';
import { getLineMoveOrderToNode } from '../lib/searchQueryDetector';
import { BOARD_THEMES, BOARD_THEME_LIST } from '../lib/studyHelpers';
import type { PendingEditMove } from '../lib/studyEdit';

interface StudyBoardProps {
  currentFen: string;
  path: PathStep[];
  currentStepIndex: number; // -1 = starting position
  positionRecord: PositionRecord;
  globalPositionRecord?: PositionRecord;
  activeChapterContinuationUcis?: Set<string>;
  activeLineId?: string | null;
  activeNodeId?: string | null;
  orientation: 'white' | 'black';
  showContinuationArrows: boolean;
  boardTheme: BoardThemeId;
  treeOpen?: boolean;
  onToggleTreeDrawer?: () => void;
  onChangeBoardTheme?: (theme: BoardThemeId) => void;
  onToggleOrientation: () => void;
  onToggleContinuationArrows: () => void;
  onMakeMove: (from: string, to: string, promotion?: string) => boolean;
  onGoToStep: (index: number) => void;
  onGoFirst: () => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onGoEnd: () => void;
  onReturnToLastDocumented: () => void;
  onJumpToEntry?: (entry: PositionEntry) => void;
  canDeleteFromHere?: boolean;
  onDeleteFromHere?: () => void;
  isEditMode?: boolean;
  onToggleEditMode?: () => void;
  pendingEditMove?: PendingEditMove | null;
  onConfirmAddVariation?: () => void;
  onConfirmReplaceMove?: () => void;
  onCancelPendingEditMove?: () => void;
  canOpenPgn?: boolean;
  onOpenPgnPreview?: () => void;
}

interface PendingPromotion {
  from: string;
  to: string;
  color: 'w' | 'b';
}

const PROMOTION_LABELS: Array<{ piece: 'q' | 'r' | 'b' | 'n'; label: string }> = [
  { piece: 'q', label: 'Dama' },
  { piece: 'r', label: 'Torre' },
  { piece: 'b', label: 'Alfil' },
  { piece: 'n', label: 'Caballo' },
];

export function StudyBoard({
  currentFen,
  path,
  currentStepIndex,
  positionRecord,
  globalPositionRecord,
  activeChapterContinuationUcis,
  activeLineId,
  activeNodeId,
  orientation,
  showContinuationArrows,
  boardTheme,
  treeOpen = false,
  onToggleTreeDrawer,
  onChangeBoardTheme,
  onToggleOrientation,
  onToggleContinuationArrows,
  onMakeMove,
  onGoToStep,
  onGoFirst,
  onGoBack,
  onGoForward,
  onGoEnd,
  onReturnToLastDocumented,
  onJumpToEntry,
  canDeleteFromHere = false,
  onDeleteFromHere,
  isEditMode = false,
  onToggleEditMode,
  pendingEditMove = null,
  onConfirmAddVariation,
  onConfirmReplaceMove,
  onCancelPendingEditMove,
  canOpenPgn = false,
  onOpenPgnPreview,
}: StudyBoardProps) {
  const themeConfig = BOARD_THEMES[boardTheme] ?? BOARD_THEMES.slate;
  const [selectedSquare, setSelectedSquare] = useState<string | null>(null);
  const [copiedFen, setCopiedFen] = useState(false);
  const [pendingPromotion, setPendingPromotion] = useState<PendingPromotion | null>(null);
  const [transpoMenuOpen, setTranspoMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const transpoRef = useRef<HTMLDivElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const activeStepRef = useRef<HTMLButtonElement | null>(null);

  const transpoSourceRecord = globalPositionRecord ?? positionRecord;

  const otherTranspositionEntries = useMemo(() => {
    const entries = transpoSourceRecord.arrivingEntries ?? [];
    const seen = new Set<string>();
    const list: Array<{
      key: string;
      entry: PositionEntry;
      moveOrderText: string;
    }> = [];

    for (const entry of entries) {
      const nodeKey = entry.node?.id ?? 'root';
      const dedupKey = `${entry.line.id}::${nodeKey}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      const isExactCurrent =
        entry.line.id === activeLineId &&
        (entry.node?.id ?? null) === (activeNodeId ?? null);
      if (isExactCurrent) continue;

      // Skip starting root entries when there is no node (standard starting position appears in every chapter)
      if (currentStepIndex === -1 && entry.node === null) continue;

      const { moveOrderText } = getLineMoveOrderToNode(entry.line, entry.node);
      list.push({
        key: dedupKey,
        entry,
        moveOrderText,
      });
    }
    return list;
  }, [transpoSourceRecord, activeLineId, activeNodeId, currentStepIndex]);

  useEffect(() => {
    setTranspoMenuOpen(false);
  }, [currentFen]);

  useEffect(() => {
    if (!transpoMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (transpoRef.current && !transpoRef.current.contains(e.target as Node)) {
        setTranspoMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setTranspoMenuOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [transpoMenuOpen]);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreMenuOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [moreMenuOpen]);

  useEffect(() => {
    if (activeStepRef.current) {
      activeStepRef.current.scrollIntoView({
        inline: 'nearest',
        block: 'nearest',
        behavior: 'smooth',
      });
    }
  }, [currentStepIndex]);

  const displayedFen = pendingEditMove ? pendingEditMove.fullFenAfter : currentFen;
  const lastStep = currentStepIndex >= 0 ? path[currentStepIndex] : null;
  const activeTurn = getTurnFromFen(displayedFen);

  const legalMovesFromSelected = useMemo(() => {
    if (!selectedSquare || pendingEditMove) return [];
    try {
      const chess = new Chess(currentFen);
      return chess.moves({ square: selectedSquare as Square, verbose: true });
    } catch {
      return [];
    }
  }, [currentFen, selectedSquare, pendingEditMove]);

  const squareStyles = useMemo(() => {
    const styles: Record<string, React.CSSProperties> = {};

    if (pendingEditMove) {
      styles[pendingEditMove.from] = {
        backgroundColor: 'rgba(95, 184, 138, 0.34)',
      };
      styles[pendingEditMove.to] = {
        backgroundColor: 'rgba(95, 184, 138, 0.50)',
      };
      return styles;
    }

    if (lastStep) {
      styles[lastStep.from] = {
        backgroundColor: 'rgba(201, 164, 98, 0.30)',
      };
      styles[lastStep.to] = {
        backgroundColor: 'rgba(201, 164, 98, 0.42)',
      };
    }

    if (selectedSquare) {
      styles[selectedSquare] = {
        backgroundColor: 'rgba(95, 184, 138, 0.42)',
      };
    }

    for (const move of legalMovesFromSelected) {
      const isCapture = Boolean(move.captured);
      styles[move.to] = {
        ...styles[move.to],
        backgroundImage: isCapture
          ? 'radial-gradient(circle, transparent 58%, rgba(20, 24, 30, 0.46) 60%)'
          : 'radial-gradient(circle, rgba(20, 24, 30, 0.36) 20%, transparent 22%)',
      };
    }

    return styles;
  }, [pendingEditMove, lastStep, selectedSquare, legalMovesFromSelected]);

  const continuationArrows = useMemo<Arrow[]>(() => {
    if (pendingEditMove) {
      const arrows: Arrow[] = [
        {
          startSquare: pendingEditMove.from,
          endSquare: pendingEditMove.to,
          color: 'rgba(95, 184, 138, 0.85)',
        },
      ];
      return arrows;
    }
    if (!showContinuationArrows || !positionRecord.isDocumented) return [];
    return positionRecord.continuations.slice(0, 5).map((cont, idx) => {
      const fromActive =
        !activeChapterContinuationUcis ||
        activeChapterContinuationUcis.has(cont.uci);
      return {
        startSquare: cont.from,
        endSquare: cont.to,
        color:
          idx === 0 && fromActive
            ? 'rgba(201, 164, 98, 0.78)'
            : fromActive
              ? 'rgba(125, 162, 214, 0.56)'
              : 'rgba(125, 162, 214, 0.28)',
      };
    });
  }, [pendingEditMove, showContinuationArrows, positionRecord, activeChapterContinuationUcis]);

  const attemptMove = (from: string, to: string): boolean => {
    if (getLegalPromotion(currentFen, from, to)) {
      setPendingPromotion({ from, to, color: activeTurn });
      return false;
    }
    const ok = onMakeMove(from, to);
    setSelectedSquare(null);
    return ok;
  };

  const handlePieceDrop = ({ sourceSquare, targetSquare }: PieceDropHandlerArgs): boolean => {
    if (!targetSquare || sourceSquare === targetSquare) return false;
    return attemptMove(sourceSquare, targetSquare);
  };

  const handleSquareClick = ({ square }: SquareHandlerArgs) => {
    if (pendingEditMove) return;
    if (selectedSquare) {
      if (selectedSquare === square) {
        setSelectedSquare(null);
        return;
      }
      const isLegalTarget = legalMovesFromSelected.some((m) => m.to === square);
      if (isLegalTarget) {
        attemptMove(selectedSquare, square);
        return;
      }
    }

    // Select square if it has a piece belonging to the side to move
    try {
      const chess = new Chess(currentFen);
      const piece = chess.get(square as Square);
      if (piece && piece.color === activeTurn) {
        setSelectedSquare(square);
      } else {
        setSelectedSquare(null);
      }
    } catch {
      setSelectedSquare(null);
    }
  };

  const handleCopyFen = async () => {
    try {
      await navigator.clipboard.writeText(currentFen);
      setCopiedFen(true);
      setTimeout(() => setCopiedFen(false), 1600);
    } catch {
      // Clipboard API unavailable
    }
  };

  const lastDocumentedIndex = useMemo(() => {
    for (let i = path.length - 1; i >= 0; i--) {
      if (path[i].isDocumented) return i;
    }
    return -1;
  }, [path]);

  const canGoForward =
    currentStepIndex < path.length - 1 || positionRecord.continuations.length > 0;

  return (
    <div className="flex min-h-full w-full flex-col items-center px-3 py-2.5 max-md:min-h-0 max-md:px-2 max-md:py-2 lg:px-6 lg:py-3">
      <div className="my-auto flex w-full max-w-[min(660px,calc(100vh-215px))] min-w-0 flex-col gap-2 max-md:my-0 max-md:max-w-[calc(100vw-1rem)] max-md:gap-1.5">
        {/* Top bar: Single clean aligned row (Status left, Turn + Edit Mode right) */}
        <div className="flex min-h-[32px] w-full min-w-0 flex-wrap items-center justify-between gap-2 text-[12px] max-md:gap-1.5 sm:flex-nowrap">
          <div className="flex min-w-0 items-center gap-2 overflow-hidden max-md:max-w-full max-md:flex-wrap max-md:overflow-visible">
            {onToggleTreeDrawer && (
              <button
                type="button"
                onClick={onToggleTreeDrawer}
                aria-expanded={treeOpen}
                className={`hidden h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 text-[12px] font-medium transition-colors lg:inline-flex ${
                  treeOpen
                    ? 'border-[#C9A462]/50 bg-[#C9A462]/14 text-[#F4EBD7]'
                    : 'border-white/[0.1] bg-[#161920] text-[#B8C0CF] hover:border-white/[0.2] hover:text-[#ECEEF2]'
                }`}
              >
                <PanelLeft className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Índice</span>
              </button>
            )}

            <div className="flex min-w-0 items-center gap-1.5">
              {positionRecord.isDocumented ? (
                <>
                  <BookOpen className="h-3.5 w-3.5 shrink-0 text-[#5FB88A]" aria-hidden="true" />
                  <span className="shrink-0 font-medium text-[#8ED0AC]">
                    Documentada
                  </span>
                  <span className="shrink-0 text-[#4F5666]" aria-hidden="true">·</span>
                  <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-[#9BA3B4]">
                    {positionRecord.continuations.length}{' '}
                    {positionRecord.continuations.length === 1 ? 'cont.' : 'conts.'}
                  </span>
                  {otherTranspositionEntries.length > 0 && (
                    <>
                      <span className="shrink-0 text-[#4F5666]" aria-hidden="true">·</span>
                      <div ref={transpoRef} className="relative shrink-0">
                        <button
                          type="button"
                          onClick={() => setTranspoMenuOpen((v) => !v)}
                          aria-expanded={transpoMenuOpen}
                          title={`Transpone a ${otherTranspositionEntries.length} ${otherTranspositionEntries.length === 1 ? 'variante' : 'variantes'}`}
                          className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded border border-[#7DA2D6]/35 bg-[#7DA2D6]/12 px-1.5 text-[11px] font-medium text-[#A8C4EA] transition-colors hover:border-[#7DA2D6]/60 hover:bg-[#7DA2D6]/20"
                        >
                          <GitBranch className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span className="hidden xl:inline">
                            Transpone ({otherTranspositionEntries.length})
                          </span>
                          <span className="xl:hidden">
                            {otherTranspositionEntries.length}
                          </span>
                        </button>

                        {transpoMenuOpen && (
                          <div className="mobile-fit-popover absolute left-0 top-full z-30 mt-1.5 w-[300px] overflow-hidden rounded-md border border-white/[0.14] bg-[#171B23] shadow-2xl max-md:w-[calc(100vw-2rem)] sm:w-[340px]">
                            <div className="border-b border-white/[0.08] px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[#9BA3B4]">
                              Misma posición en otros capítulos/ramas
                            </div>
                            <div className="study-scroll max-h-[260px] divide-y divide-white/[0.06] overflow-y-auto">
                              {otherTranspositionEntries.map((item) => (
                                <button
                                  key={item.key}
                                  type="button"
                                  onClick={() => {
                                    onJumpToEntry?.(item.entry);
                                    setTranspoMenuOpen(false);
                                  }}
                                  className="flex w-full flex-col gap-0.5 px-3 py-2 text-left transition-colors hover:bg-white/[0.05]"
                                >
                                  <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                                    <span
                                      className="font-semibold"
                                      style={{ color: item.entry.source.accentColor || '#C9A462' }}
                                    >
                                      {item.entry.source.shortLabel || item.entry.source.title}
                                    </span>
                                    <span className="text-[#4F5666]">·</span>
                                    <span className="text-[#ECEEF2]">
                                      {item.entry.effectiveChapter}
                                    </span>
                                  </div>
                                  <span className="truncate font-mono text-[10.5px] text-[#8F98AB]">
                                    {item.moveOrderText}
                                  </span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </>
              ) : (
                <>
                  <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[#D98C5F]" aria-hidden="true" />
                  <span className="truncate font-medium text-[#E5A780]">
                    Fuera de la base
                  </span>
                </>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span className="whitespace-nowrap text-[11.5px] text-[#8F98AB]">
              Juegan {activeTurn === 'w' ? 'blancas' : 'negras'}
            </span>
            {onToggleEditMode && (
              <button
                type="button"
                onClick={onToggleEditMode}
                aria-pressed={isEditMode}
                title={
                  isEditMode
                    ? 'Desactivar Modo Edición para volver al estudio normal'
                    : 'Activar Modo Edición para añadir variantes, reemplazar jugadas y editar comentarios'
                }
                className={`inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 text-[12px] font-medium transition-colors ${
                  isEditMode
                    ? 'border-[#C9A462]/70 bg-[#C9A462]/20 text-[#F6EBD4] shadow-[0_0_0_1px_rgba(201,164,98,0.22)]'
                    : 'border-white/[0.1] bg-[#161920] text-[#B8C0CF] hover:border-white/[0.22] hover:text-[#ECEEF2]'
                }`}
              >
                <Pencil className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>Modo Edición</span>
                {isEditMode && (
                  <span className="rounded bg-[#C9A462]/30 px-1 py-px text-[10px] font-semibold uppercase tracking-wide text-[#FFF3D8]">
                    ON
                  </span>
                )}
              </button>
            )}
          </div>
        </div>

        {/* Chessboard Container */}
        <div
          className={`mobile-square-board relative aspect-square w-full overflow-hidden rounded-[6px] border bg-[#15181E] shadow-[0_24px_60px_-28px_rgba(0,0,0,0.9)] transition-colors max-md:aspect-square max-md:h-auto max-md:w-full max-md:max-w-[calc(100vw-1rem)] max-md:shrink-0 ${
            isEditMode
              ? 'border-[#C9A462]/55 ring-1 ring-[#C9A462]/25'
              : 'border-white/[0.12]'
          }`}
        >
          <Chessboard
            options={{
              id: 'english-opening-board',
              position: displayedFen,
              boardOrientation: orientation,
              showNotation: true,
              allowDragging: !pendingEditMove,
              allowDrawingArrows: true,
              animationDurationInMs: 160,
              arrows: continuationArrows,
              squareStyles,
              darkSquareStyle: { backgroundColor: themeConfig.darkSquare },
              lightSquareStyle: { backgroundColor: themeConfig.lightSquare },
              darkSquareNotationStyle: {
                color: themeConfig.darkNotation,
                fontFamily: 'JetBrains Mono, monospace',
                fontSize: '11px',
                fontWeight: 500,
              },
              lightSquareNotationStyle: {
                color: themeConfig.lightNotation,
                fontFamily: 'JetBrains Mono, monospace',
                fontSize: '11px',
                fontWeight: 500,
              },
              dropSquareStyle: {
                boxShadow: 'inset 0 0 0 2px #C9A462',
              },
              onPieceDrop: handlePieceDrop,
              onSquareClick: handleSquareClick,
            }}
          />

          {/* Pawn Promotion Picker */}
          {pendingPromotion && (
            <div className="absolute inset-0 z-20 flex items-center justify-center bg-[#0F1115]/75 backdrop-blur-[2px]">
              <div className="rounded-lg border border-white/[0.14] bg-[#181C24] p-4 shadow-2xl">
                <p className="mb-3 text-center text-[13px] font-medium text-[#ECEEF2]">
                  Elegir coronación
                </p>
                <div className="flex items-center gap-2">
                  {PROMOTION_LABELS.map((item) => (
                    <button
                      key={item.piece}
                      type="button"
                      onClick={() => {
                        onMakeMove(
                          pendingPromotion.from,
                          pendingPromotion.to,
                          item.piece
                        );
                        setPendingPromotion(null);
                        setSelectedSquare(null);
                      }}
                      className="rounded-md border border-white/[0.1] bg-[#222731] px-3 py-2 text-[12.5px] font-medium text-[#ECEEF2] transition-colors hover:border-[#C9A462]/60 hover:bg-[#2B313E]"
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => setPendingPromotion(null)}
                  className="mt-3 w-full text-center text-[12px] text-[#8F98AB] hover:text-[#ECEEF2]"
                >
                  Cancelar
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Pending Edit Move Quick Action Bar (only when Modo Edición is ON) */}
        {isEditMode && pendingEditMove && (
          <div
            role="region"
            aria-label="Opciones para la jugada fuera de teoría"
            className="flex flex-col gap-2.5 rounded-md border border-[#C9A462]/45 bg-[#1B1F27] px-3.5 py-3 text-[12.5px] shadow-lg"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 space-y-0.5">
                <p className="font-medium text-[#F4EBD7]">
                  Jugada{' '}
                  <span className="font-mono font-semibold text-[#8ED0AC]">
                    {pendingEditMove.turn === 'w'
                      ? `${pendingEditMove.moveNumber}. ${pendingEditMove.san}`
                      : `${pendingEditMove.moveNumber}... ${pendingEditMove.san}`}
                  </span>{' '}
                  no está en la teoría guardada
                </p>
                {pendingEditMove.replaceTarget && pendingEditMove.replaceTarget.descendantsCount > 0 && (
                  <p className="text-[11.5px] text-[#E5B89B]">
                    Si reemplazas{' '}
                    <span className="font-mono font-medium">
                      {pendingEditMove.replaceTarget.moveLabel}
                    </span>
                    , se borrarán sus{' '}
                    {pendingEditMove.replaceTarget.descendantsCount}{' '}
                    {pendingEditMove.replaceTarget.descendantsCount === 1
                      ? 'jugada posterior'
                      : 'jugadas posteriores'}
                    .
                  </p>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {onConfirmAddVariation && (
                <button
                  type="button"
                  onClick={onConfirmAddVariation}
                  className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-[#5FB88A]/55 bg-[#2A6F4E] px-3 py-1.5 text-[12px] font-semibold text-white transition-colors hover:bg-[#32815B]"
                >
                  <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    {pendingEditMove.replaceTarget
                      ? 'Añadir como nueva variante'
                      : 'Añadir jugada a la línea'}
                  </span>
                </button>
              )}

              {pendingEditMove.replaceTarget && onConfirmReplaceMove && (
                <button
                  type="button"
                  onClick={onConfirmReplaceMove}
                  className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-[#D98C5F]/55 bg-[#D98C5F]/18 px-3 py-1.5 text-[12px] font-medium text-[#F5D3BD] transition-colors hover:bg-[#D98C5F]/28"
                >
                  <Replace className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    Reemplazar jugada actual ({pendingEditMove.replaceTarget.moveLabel})
                  </span>
                </button>
              )}

              {onCancelPendingEditMove && (
                <button
                  type="button"
                  onClick={onCancelPendingEditMove}
                  className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-white/[0.12] bg-[#232833] px-3 py-1.5 text-[12px] font-medium text-[#C8D0DF] transition-colors hover:bg-[#2D3341] hover:text-white"
                >
                  <Undo2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>Deshacer</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* Undocumented Position Quick Recovery (normal study mode) */}
        {!isEditMode && !positionRecord.isDocumented && currentStepIndex > lastDocumentedIndex && (
          <div className="flex items-center justify-between gap-3 rounded-md border border-[#D98C5F]/25 bg-[#D98C5F]/[0.08] px-3.5 py-2 text-[12.5px]">
            <span className="text-[#E5B89B]">
              Exploración libre: esta línea se desvió de los libros cargados.
            </span>
            <button
              type="button"
              onClick={onReturnToLastDocumented}
              className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded bg-[#232833] px-2.5 py-1 text-[12px] font-medium text-[#ECEEF2] transition-colors hover:bg-[#2D3341]"
            >
              <RotateCcw className="h-3 w-3" aria-hidden="true" />
              Volver al libro
            </button>
          </div>
        )}

        {/* Active Move Path Breadcrumb */}
        <div className="study-scroll flex min-h-[30px] items-center gap-1 overflow-x-auto rounded-md border border-white/[0.06] bg-[#13161C] px-2.5 py-1.5">
          <button
            type="button"
            onClick={() => onGoToStep(-1)}
            className={`shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[11.5px] font-medium transition-colors ${
              currentStepIndex === -1
                ? 'bg-[#C9A462]/20 text-[#F4EBD7]'
                : 'text-[#7C8699] hover:text-[#ECEEF2]'
            }`}
          >
            Inicio
          </button>
          {path.map((step, idx) => {
            const isCurrent = idx === currentStepIndex;
            return (
              <span key={`${step.uci}-${idx}`} className="flex shrink-0 items-center">
                {step.turn === 'w' && (
                  <span className="mr-0.5 ml-1 font-mono text-[11px] tabular-nums text-[#5E6778]">
                    {step.moveNumber}.
                  </span>
                )}
                <button
                  ref={isCurrent ? activeStepRef : undefined}
                  type="button"
                  onClick={() => onGoToStep(idx)}
                  className={`whitespace-nowrap rounded px-1.5 py-0.5 font-mono text-[12px] tabular-nums transition-colors ${
                    isCurrent
                      ? 'bg-[#C9A462]/22 text-[#F4EBD7] font-semibold'
                      : step.isDocumented
                        ? 'text-[#C8D0DF] hover:bg-white/[0.05]'
                        : 'text-[#D98C5F] hover:bg-[#D98C5F]/10'
                  }`}
                >
                  {step.san}
                </button>
              </span>
            );
          })}
        </div>

        {/* Single compact minimal toolbar matching the board width */}
        <div className="flex h-10 w-full min-w-0 items-center justify-between gap-2 max-md:h-auto max-md:min-h-[44px] max-md:flex-wrap max-md:gap-1.5">
          {/* Left: Unified navigation cluster (ghost buttons, no individual boxes) */}
          <div
            role="group"
            aria-label="Navegación de jugadas"
            className="flex shrink-0 items-center rounded-md bg-white/[0.025] p-0.5"
          >
            <button
              type="button"
              onClick={onGoFirst}
              disabled={currentStepIndex < 0}
              title="Inicio (Home)"
              aria-label="Ir al inicio"
              className="flex h-8 w-8 items-center justify-center rounded text-[#9BA3B4] transition-colors hover:bg-white/[0.08] hover:text-[#ECEEF2] disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-[#9BA3B4] max-md:h-10 max-md:w-10"
            >
              <ChevronsLeft className="h-[17px] w-[17px]" strokeWidth={1.85} />
            </button>
            <button
              type="button"
              onClick={onGoBack}
              disabled={currentStepIndex < 0}
              title="Jugada anterior (←)"
              aria-label="Jugada anterior"
              className="flex h-8 w-9 items-center justify-center rounded text-[#B8C0CF] transition-colors hover:bg-white/[0.08] hover:text-[#ECEEF2] disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-[#B8C0CF] max-md:h-10 max-md:w-10"
            >
              <ChevronLeft className="h-[18px] w-[18px]" strokeWidth={2} />
            </button>
            <button
              type="button"
              onClick={onGoForward}
              disabled={!canGoForward}
              title="Jugada siguiente (→)"
              aria-label="Jugada siguiente"
              className="flex h-8 w-9 items-center justify-center rounded text-[#B8C0CF] transition-colors hover:bg-white/[0.08] hover:text-[#ECEEF2] disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-[#B8C0CF] max-md:h-10 max-md:w-10"
            >
              <ChevronRight className="h-[18px] w-[18px]" strokeWidth={2} />
            </button>
            <button
              type="button"
              onClick={onGoEnd}
              disabled={currentStepIndex >= path.length - 1}
              title="Final de línea (End)"
              aria-label="Ir al final de la línea"
              className="flex h-8 w-8 items-center justify-center rounded text-[#9BA3B4] transition-colors hover:bg-white/[0.08] hover:text-[#ECEEF2] disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-[#9BA3B4] max-md:h-10 max-md:w-10"
            >
              <ChevronsRight className="h-[17px] w-[17px]" strokeWidth={1.85} />
            </button>
          </div>

          {/* Right: Quick study utilities + overflow menu */}
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              onClick={onToggleContinuationArrows}
              aria-pressed={showContinuationArrows}
              title={
                showContinuationArrows
                  ? 'Ocultar flechas de continuaciones documentadas'
                  : 'Mostrar flechas de continuaciones documentadas'
              }
              className={`inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-[12px] font-medium transition-colors max-md:h-10 max-md:w-10 max-md:justify-center max-md:px-0 ${
                showContinuationArrows
                  ? 'bg-[#C9A462]/15 text-[#E5CB98] hover:bg-[#C9A462]/22'
                  : 'text-[#8F98AB] hover:bg-white/[0.07] hover:text-[#ECEEF2]'
              }`}
            >
              <MoveUpRight className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="hidden sm:inline">Flechas</span>
            </button>

            <button
              type="button"
              onClick={onToggleOrientation}
              title="Girar tablero (F)"
              aria-label="Girar tablero"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[#8F98AB] transition-colors hover:bg-white/[0.07] hover:text-[#ECEEF2] max-md:h-10 max-md:w-10"
            >
              <FlipVertical2 className="h-4 w-4" aria-hidden="true" />
            </button>

            <div ref={moreMenuRef} className="relative shrink-0">
              <button
                type="button"
                onClick={() => setMoreMenuOpen((v) => !v)}
                aria-haspopup="menu"
                aria-expanded={moreMenuOpen}
                title="Más opciones"
                aria-label="Más opciones"
                className={`flex h-8 w-8 items-center justify-center rounded-md transition-colors max-md:h-10 max-md:w-10 ${
                  moreMenuOpen
                    ? 'bg-white/[0.1] text-[#ECEEF2]'
                    : 'text-[#8F98AB] hover:bg-white/[0.07] hover:text-[#ECEEF2]'
                }`}
              >
                <MoreVertical className="h-4 w-4" aria-hidden="true" />
              </button>

              {moreMenuOpen && (
                <div
                  role="menu"
                  aria-label="Opciones del tablero"
                  className="mobile-modal-fit absolute bottom-full right-0 z-30 mb-1.5 w-[228px] overflow-hidden rounded-lg border border-white/[0.12] bg-[#171B23] py-1.5 shadow-[0_18px_48px_-12px_rgba(0,0,0,0.85)]"
                >
                  {/* Board theme swatches */}
                  {onChangeBoardTheme && (
                    <div className="px-3 pb-2 pt-1">
                      <span className="mb-1.5 block text-[10.5px] font-medium uppercase tracking-[0.06em] text-[#7D8698]">
                        Tema del tablero
                      </span>
                      <div
                        role="group"
                        aria-label="Tema del tablero"
                        className="flex items-center gap-2"
                      >
                        {BOARD_THEME_LIST.map((t) => {
                          const active = boardTheme === t.id;
                          return (
                            <button
                              key={t.id}
                              type="button"
                              onClick={() => onChangeBoardTheme(t.id)}
                              title={`Tablero: ${t.label}`}
                              aria-label={`Tema ${t.label}`}
                              aria-pressed={active}
                              className={`flex flex-1 items-center justify-center gap-1.5 rounded-md px-1.5 py-1.5 transition-colors ${
                                active
                                  ? 'bg-[#C9A462]/15 ring-1 ring-[#C9A462]/60'
                                  : 'bg-white/[0.03] hover:bg-white/[0.08]'
                              }`}
                            >
                              <span className="grid h-4 w-4 shrink-0 grid-cols-2 grid-rows-2 overflow-hidden rounded-[2px] border border-white/[0.14]">
                                <span style={{ backgroundColor: t.lightSquare }} />
                                <span style={{ backgroundColor: t.darkSquare }} />
                                <span style={{ backgroundColor: t.darkSquare }} />
                                <span style={{ backgroundColor: t.lightSquare }} />
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {onChangeBoardTheme && (
                    <div className="my-1 border-t border-white/[0.07]" role="separator" />
                  )}

                  {/* Tools */}
                  <div className="flex flex-col py-0.5">
                    <a
                      role="menuitem"
                      href={`https://lichess.org/analysis/${currentFen.trim().replace(/\s+/g, '_')}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() => setMoreMenuOpen(false)}
                      title="Abrir esta posición en el análisis de Lichess"
                      className="flex w-full items-center gap-2.5 px-3 py-2 text-[12.5px] font-medium text-[#C8D0DF] transition-colors hover:bg-white/[0.06] hover:text-[#ECEEF2]"
                    >
                      <ExternalLink className="h-3.5 w-3.5 shrink-0 text-[#8F98AB]" aria-hidden="true" />
                      <span>Abrir en Lichess</span>
                    </a>

                    {onOpenPgnPreview && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={!canOpenPgn}
                        onClick={() => {
                          setMoreMenuOpen(false);
                          onOpenPgnPreview();
                        }}
                        title="Ver, copiar o descargar el PGN actualizado de este capítulo"
                        className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12.5px] font-medium text-[#C8D0DF] transition-colors hover:bg-white/[0.06] hover:text-[#ECEEF2] disabled:opacity-35 disabled:hover:bg-transparent"
                      >
                        <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[#8F98AB]" aria-hidden="true" />
                        <span>Copiar PGN</span>
                      </button>
                    )}

                    <button
                      type="button"
                      role="menuitem"
                      onClick={handleCopyFen}
                      title="Copiar FEN de la posición actual"
                      className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12.5px] font-medium text-[#C8D0DF] transition-colors hover:bg-white/[0.06] hover:text-[#ECEEF2]"
                    >
                      {copiedFen ? (
                        <>
                          <Check className="h-3.5 w-3.5 shrink-0 text-[#5FB88A]" aria-hidden="true" />
                          <span className="text-[#8ED0AC]">FEN copiado</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5 shrink-0 text-[#8F98AB]" aria-hidden="true" />
                          <span>Copiar FEN</span>
                        </>
                      )}
                    </button>
                  </div>

                  {/* Danger zone */}
                  {onDeleteFromHere && (
                    <>
                      <div className="my-1 border-t border-white/[0.07]" role="separator" />
                      <button
                        type="button"
                        role="menuitem"
                        disabled={!canDeleteFromHere}
                        onClick={() => {
                          setMoreMenuOpen(false);
                          onDeleteFromHere();
                        }}
                        title={
                          canDeleteFromHere
                            ? 'Eliminar desde aquí (esta jugada y las siguientes)'
                            : 'No se puede eliminar la posición inicial'
                        }
                        className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12.5px] font-medium text-[#E58A84] transition-colors hover:bg-[#E06C65]/12 hover:text-[#F4A6A0] disabled:text-[#6B7280] disabled:opacity-45 disabled:hover:bg-transparent"
                      >
                        <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>Eliminar</span>
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
