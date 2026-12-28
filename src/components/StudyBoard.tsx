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
  MoveUpRight,
  RotateCcw,
  AlertCircle,
  BookOpen,
  GitBranch,
  PanelLeft,
  Trash2,
} from 'lucide-react';
import type { BoardThemeId, PathStep, PositionEntry, PositionRecord } from '../types/database';
import { getLegalPromotion, getTurnFromFen } from '../lib/chessUtils';
import { getLineMoveOrderToNode } from '../lib/searchQueryDetector';
import { BOARD_THEMES, BOARD_THEME_LIST } from '../lib/studyHelpers';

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
}: StudyBoardProps) {
  const themeConfig = BOARD_THEMES[boardTheme] ?? BOARD_THEMES.slate;
  const [selectedSquare, setSelectedSquare] = useState<string | null>(null);
  const [copiedFen, setCopiedFen] = useState(false);
  const [pendingPromotion, setPendingPromotion] = useState<PendingPromotion | null>(null);
  const [transpoMenuOpen, setTranspoMenuOpen] = useState(false);
  const transpoRef = useRef<HTMLDivElement | null>(null);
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
    if (activeStepRef.current) {
      activeStepRef.current.scrollIntoView({
        inline: 'nearest',
        block: 'nearest',
        behavior: 'smooth',
      });
    }
  }, [currentStepIndex]);

  const lastStep = currentStepIndex >= 0 ? path[currentStepIndex] : null;
  const activeTurn = getTurnFromFen(currentFen);

  const legalMovesFromSelected = useMemo(() => {
    if (!selectedSquare) return [];
    try {
      const chess = new Chess(currentFen);
      return chess.moves({ square: selectedSquare as Square, verbose: true });
    } catch {
      return [];
    }
  }, [currentFen, selectedSquare]);

  const squareStyles = useMemo(() => {
    const styles: Record<string, React.CSSProperties> = {};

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
  }, [lastStep, selectedSquare, legalMovesFromSelected]);

  const continuationArrows = useMemo<Arrow[]>(() => {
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
  }, [showContinuationArrows, positionRecord, activeChapterContinuationUcis]);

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
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-4 py-4 lg:px-8 lg:py-5">
      <div className="flex w-full max-w-[700px] flex-col gap-3">
        {/* Top bar: Tree Drawer toggle + Position status + Turn */}
        <div className="flex min-h-[30px] flex-wrap items-center justify-between gap-2 text-[12.5px]">
          <div className="flex flex-wrap items-center gap-2.5">
            {onToggleTreeDrawer && (
              <button
                type="button"
                onClick={onToggleTreeDrawer}
                aria-expanded={treeOpen}
                className={`hidden lg:inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 py-1 text-[12px] font-medium transition-colors ${
                  treeOpen
                    ? 'border-[#C9A462]/50 bg-[#C9A462]/14 text-[#F4EBD7]'
                    : 'border-white/[0.1] bg-[#161920] text-[#B8C0CF] hover:border-white/[0.2] hover:text-[#ECEEF2]'
                }`}
              >
                <PanelLeft className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Índice de líneas</span>
              </button>
            )}

            <div className="flex items-center gap-2">
              {positionRecord.isDocumented ? (
                <>
                  <BookOpen className="h-3.5 w-3.5 shrink-0 text-[#5FB88A]" aria-hidden="true" />
                  <span className="font-medium text-[#8ED0AC]">
                    Documentada
                  </span>
                  <span className="text-[#4F5666]" aria-hidden="true">·</span>
                  <span className="font-mono text-[12px] tabular-nums text-[#9BA3B4]">
                    {positionRecord.continuations.length}{' '}
                    {positionRecord.continuations.length === 1 ? 'cont.' : 'conts.'}
                  </span>
                  {otherTranspositionEntries.length > 0 && (
                    <>
                      <span className="text-[#4F5666]" aria-hidden="true">·</span>
                      <div ref={transpoRef} className="relative">
                        <button
                          type="button"
                          onClick={() => setTranspoMenuOpen((v) => !v)}
                          aria-expanded={transpoMenuOpen}
                          className="inline-flex items-center gap-1 rounded border border-[#7DA2D6]/35 bg-[#7DA2D6]/12 px-2 py-0.5 text-[11.5px] font-medium text-[#A8C4EA] transition-colors hover:border-[#7DA2D6]/60 hover:bg-[#7DA2D6]/20"
                        >
                          <GitBranch className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span>
                            Transpone a {otherTranspositionEntries.length}{' '}
                            {otherTranspositionEntries.length === 1 ? 'variante' : 'variantes'}
                          </span>
                        </button>

                        {transpoMenuOpen && (
                          <div className="absolute left-0 top-full z-30 mt-1.5 w-[300px] overflow-hidden rounded-md border border-white/[0.14] bg-[#171B23] shadow-2xl sm:w-[340px]">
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
                  <span className="font-medium text-[#E5A780]">
                    Fuera de la base
                  </span>
                </>
              )}
            </div>
          </div>

          <span className="text-[12px] text-[#8F98AB]">
            Juegan {activeTurn === 'w' ? 'blancas' : 'negras'}
          </span>
        </div>

        {/* Chessboard Container */}
        <div className="relative mx-auto aspect-square w-full max-w-[min(660px,calc(100vh-225px))] overflow-hidden rounded-[6px] border border-white/[0.12] bg-[#15181E] shadow-[0_24px_60px_-28px_rgba(0,0,0,0.9)]">
          <Chessboard
            options={{
              id: 'english-opening-board',
              position: currentFen,
              boardOrientation: orientation,
              showNotation: true,
              allowDragging: true,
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

        {/* Undocumented Position Quick Recovery */}
        {!positionRecord.isDocumented && currentStepIndex > lastDocumentedIndex && (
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

        {/* Transport Controls */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={onGoFirst}
              disabled={currentStepIndex < 0}
              title="Inicio (Home)"
              aria-label="Ir al inicio"
              className="flex h-9 w-9 items-center justify-center rounded-md border border-white/[0.08] bg-[#161920] text-[#C8D0DF] transition-colors hover:bg-[#20242E] disabled:opacity-35 disabled:hover:bg-[#161920]"
            >
              <ChevronsLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={onGoBack}
              disabled={currentStepIndex < 0}
              title="Jugada anterior (←)"
              aria-label="Jugada anterior"
              className="flex h-9 w-11 items-center justify-center rounded-md border border-white/[0.08] bg-[#161920] text-[#C8D0DF] transition-colors hover:bg-[#20242E] disabled:opacity-35 disabled:hover:bg-[#161920]"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={onGoForward}
              disabled={!canGoForward}
              title="Jugada siguiente (→)"
              aria-label="Jugada siguiente"
              className="flex h-9 w-11 items-center justify-center rounded-md border border-white/[0.08] bg-[#161920] text-[#C8D0DF] transition-colors hover:bg-[#20242E] disabled:opacity-35 disabled:hover:bg-[#161920]"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={onGoEnd}
              disabled={currentStepIndex >= path.length - 1}
              title="Final de línea (End)"
              aria-label="Ir al final de la línea"
              className="flex h-9 w-9 items-center justify-center rounded-md border border-white/[0.08] bg-[#161920] text-[#C8D0DF] transition-colors hover:bg-[#20242E] disabled:opacity-35 disabled:hover:bg-[#161920]"
            >
              <ChevronsRight className="h-4 w-4" />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {onChangeBoardTheme && (
              <div
                role="group"
                aria-label="Tema del tablero"
                className="inline-flex h-9 items-center gap-1 rounded-md border border-white/[0.08] bg-[#161920] px-1.5"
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
                      className={`h-5 w-5 overflow-hidden rounded-[3px] border transition-transform ${
                        active
                          ? 'scale-105 border-[#C9A462] ring-1 ring-[#C9A462]/60'
                          : 'border-white/[0.15] opacity-75 hover:opacity-100'
                      }`}
                    >
                      <span className="grid h-full w-full grid-cols-2 grid-rows-2">
                        <span style={{ backgroundColor: t.lightSquare }} />
                        <span style={{ backgroundColor: t.darkSquare }} />
                        <span style={{ backgroundColor: t.darkSquare }} />
                        <span style={{ backgroundColor: t.lightSquare }} />
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            <button
              type="button"
              onClick={onToggleContinuationArrows}
              title="Mostrar u ocultar flechas de continuaciones documentadas"
              className={`inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 text-[12px] font-medium transition-colors ${
                showContinuationArrows
                  ? 'border-[#C9A462]/45 bg-[#C9A462]/14 text-[#E6CE9E]'
                  : 'border-white/[0.08] bg-[#161920] text-[#9BA3B4] hover:bg-[#20242E] hover:text-[#ECEEF2]'
              }`}
            >
              <MoveUpRight className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">Flechas</span>
            </button>
            <button
              type="button"
              onClick={onToggleOrientation}
              title="Invertir tablero (F)"
              aria-label="Invertir tablero"
              className="flex h-9 w-9 items-center justify-center rounded-md border border-white/[0.08] bg-[#161920] text-[#9BA3B4] transition-colors hover:bg-[#20242E] hover:text-[#ECEEF2]"
            >
              <FlipVertical2 className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={handleCopyFen}
              title="Copiar FEN de la posición actual"
              className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-md border border-white/[0.08] bg-[#161920] px-2.5 text-[12px] font-medium text-[#9BA3B4] transition-colors hover:bg-[#20242E] hover:text-[#ECEEF2]"
            >
              {copiedFen ? (
                <>
                  <Check className="h-3.5 w-3.5 text-[#5FB88A]" aria-hidden="true" />
                  <span className="text-[#8ED0AC]">Copiado</span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="hidden sm:inline">FEN</span>
                </>
              )}
            </button>
            <a
              href={`https://lichess.org/analysis/${currentFen.trim().replace(/\s+/g, '_')}`}
              target="_blank"
              rel="noopener noreferrer"
              title="Abrir esta posición en el análisis de Lichess"
              className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-md border border-white/[0.08] bg-[#161920] px-2.5 text-[12px] font-medium text-[#9BA3B4] transition-colors hover:border-[#C9A462]/45 hover:bg-[#20242E] hover:text-[#ECEEF2]"
            >
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">Abrir en Lichess</span>
            </a>
            {onDeleteFromHere && (
              <button
                type="button"
                onClick={onDeleteFromHere}
                disabled={!canDeleteFromHere}
                title={
                  canDeleteFromHere
                    ? 'Eliminar desde aquí (esta jugada y las siguientes)'
                    : 'No se puede eliminar la posición inicial'
                }
                aria-label="Eliminar desde aquí"
                className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-md border border-white/[0.08] bg-[#161920] px-2.5 text-[12px] font-medium text-[#9BA3B4] transition-colors hover:border-[#E06C65]/50 hover:bg-[#E06C65]/12 hover:text-[#F09B95] disabled:opacity-35 disabled:hover:border-white/[0.08] disabled:hover:bg-[#161920] disabled:hover:text-[#9BA3B4]"
              >
                <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="hidden xl:inline">Eliminar desde aquí</span>
                <span className="hidden sm:inline xl:hidden">Eliminar</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
