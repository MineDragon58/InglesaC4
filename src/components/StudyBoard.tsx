import { useMemo, useState } from 'react';
import { Chess, type Square } from 'chess.js';
import { Chessboard, type Arrow, type PieceDropHandlerArgs, type SquareHandlerArgs } from 'react-chessboard';
import {
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Copy,
  Check,
  FlipVertical2,
  MoveUpRight,
  RotateCcw,
  AlertCircle,
  BookOpen,
  GitBranch,
} from 'lucide-react';
import type { PathStep, PositionRecord } from '../types/database';
import { getLegalPromotion, getTurnFromFen } from '../lib/chessUtils';

interface StudyBoardProps {
  currentFen: string;
  path: PathStep[];
  currentStepIndex: number; // -1 = starting position
  positionRecord: PositionRecord;
  orientation: 'white' | 'black';
  showContinuationArrows: boolean;
  onToggleOrientation: () => void;
  onToggleContinuationArrows: () => void;
  onMakeMove: (from: string, to: string, promotion?: string) => boolean;
  onGoToStep: (index: number) => void;
  onGoFirst: () => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onGoEnd: () => void;
  onReturnToLastDocumented: () => void;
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
  orientation,
  showContinuationArrows,
  onToggleOrientation,
  onToggleContinuationArrows,
  onMakeMove,
  onGoToStep,
  onGoFirst,
  onGoBack,
  onGoForward,
  onGoEnd,
  onReturnToLastDocumented,
}: StudyBoardProps) {
  const [selectedSquare, setSelectedSquare] = useState<string | null>(null);
  const [copiedFen, setCopiedFen] = useState(false);
  const [pendingPromotion, setPendingPromotion] = useState<PendingPromotion | null>(null);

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
    return positionRecord.continuations.slice(0, 5).map((cont, idx) => ({
      startSquare: cont.from,
      endSquare: cont.to,
      color: idx === 0 ? 'rgba(201, 164, 98, 0.72)' : 'rgba(125, 162, 214, 0.56)',
    }));
  }, [showContinuationArrows, positionRecord]);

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
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-4 py-4 lg:px-8">
      <div className="flex w-full max-w-[600px] flex-col gap-3">
        {/* Documented vs Undocumented Position Header */}
        <div className="flex min-h-[28px] flex-wrap items-center justify-between gap-2 text-[12.5px]">
          <div className="flex items-center gap-2">
            {positionRecord.isDocumented ? (
              <>
                <BookOpen className="h-3.5 w-3.5 shrink-0 text-[#5FB88A]" aria-hidden="true" />
                <span className="font-medium text-[#8ED0AC]">
                  Posición documentada
                </span>
                <span className="text-[#4F5666]" aria-hidden="true">·</span>
                <span className="font-mono text-[12px] tabular-nums text-[#9BA3B4]">
                  {positionRecord.continuations.length}{' '}
                  {positionRecord.continuations.length === 1
                    ? 'continuación'
                    : 'continuaciones'}
                </span>
                {positionRecord.isTransposition && (
                  <>
                    <span className="text-[#4F5666]" aria-hidden="true">·</span>
                    <span className="inline-flex items-center gap-1 text-[#7DA2D6]">
                      <GitBranch className="h-3 w-3" aria-hidden="true" />
                      Transposición ({positionRecord.distinctMoveOrders} órdenes)
                    </span>
                  </>
                )}
              </>
            ) : (
              <>
                <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[#D98C5F]" aria-hidden="true" />
                <span className="font-medium text-[#E5A780]">
                  Fuera de la base de datos
                </span>
                <span className="text-[#4F5666]" aria-hidden="true">·</span>
                <span className="text-[#8F98AB]">
                  No aparece en las fuentes cargadas
                </span>
              </>
            )}
          </div>

          <span className="text-[12px] text-[#7C8699]">
            Juegan {activeTurn === 'w' ? 'blancas' : 'negras'}
          </span>
        </div>

        {/* Chessboard Container */}
        <div className="relative mx-auto aspect-square w-full max-w-[min(560px,calc(100vh-250px))] overflow-hidden rounded-[6px] border border-white/[0.12] bg-[#15181E] shadow-[0_20px_50px_-24px_rgba(0,0,0,0.85)]">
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
              darkSquareStyle: { backgroundColor: '#667282' },
              lightSquareStyle: { backgroundColor: '#CBC4B4' },
              darkSquareNotationStyle: {
                color: '#E5DFD2',
                fontFamily: 'JetBrains Mono, monospace',
                fontSize: '11px',
                fontWeight: 500,
              },
              lightSquareNotationStyle: {
                color: '#46505D',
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

          <div className="flex items-center gap-1.5">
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
          </div>
        </div>
      </div>
    </div>
  );
}
