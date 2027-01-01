import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess, type Square } from 'chess.js';
import { Chessboard, type Arrow, type PieceDropHandlerArgs, type SquareHandlerArgs } from 'react-chessboard';
import {
  AlertTriangle,
  BookOpen,
  Bot,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Copy,
  Flag,
  FlipVertical2,
  Loader2,
  Play,
  RotateCcw,
  Sparkles,
  Undo2,
  XCircle,
} from 'lucide-react';
import type {
  BoardThemeId,
  BookSource,
  ChapterRecord,
  ImportedLine,
  VariationNode,
} from '../types/database';
import { getLegalPromotion, getMoveNumberAndTurn, getTurnFromFen, STANDARD_STARTING_FEN } from '../lib/chessUtils';
import { buildDatabaseIndex, type DatabaseIndex } from '../lib/databaseIndex';
import { mergeLinesByChapter } from '../lib/chapterTreeMerger';
import { buildSearchIndex } from '../lib/searchIndex';
import {
  analyzeGameTheoryDeviation,
  computeTheoryStatusFromHistory,
  countPlayableLines,
  evaluatePositionTheoryStatus,
  pickRepertoireReply,
  type TheoryExitState,
  type TheoryPreference,
} from '../lib/practiceTheoryBook';
import { BOARD_THEMES } from '../lib/studyHelpers';
import {
  analyzeGameMoves,
  DIFFICULTY_PRESETS,
  StockfishWorkerController,
  type AnalyzedMistake,
  type DifficultyId,
  type GameAnalysisSummary,
  type MistakeClassification,
  type PlayedMoveRecord,
} from '../lib/stockfishEngine';

interface PracticeAiViewProps {
  studyCurrentFen: string;
  boardTheme: BoardThemeId;
  sources: BookSource[];
  chapters: ChapterRecord[];
  lines: ImportedLine[];
  repertoireIndex: DatabaseIndex;
  onOpenInStudy?: (line: ImportedLine, targetNode: VariationNode | null) => void;
}

type StartSource = 'standard' | 'study' | 'custom';

interface PendingPromotion {
  from: string;
  to: string;
  color: 'w' | 'b';
}

interface GameOverState {
  reason: 'checkmate' | 'stalemate' | 'draw' | 'threefold' | 'insufficient' | 'resign';
  winner: 'w' | 'b' | null;
  label: string;
}

const PROMOTION_LABELS: Array<{ piece: 'q' | 'r' | 'b' | 'n'; label: string }> = [
  { piece: 'q', label: 'Dama' },
  { piece: 'r', label: 'Torre' },
  { piece: 'b', label: 'Alfil' },
  { piece: 'n', label: 'Caballo' },
];

const CLASSIFICATION_META: Record<
  MistakeClassification,
  { label: string; shortLabel: string; badgeClass: string; arrowColor: string }
> = {
  inaccuracy: {
    label: 'Imprecisión',
    shortLabel: '?!',
    badgeClass: 'border-[#E6C26B]/40 bg-[#E6C26B]/14 text-[#F3D891]',
    arrowColor: 'rgba(230, 194, 107, 0.85)',
  },
  mistake: {
    label: 'Error',
    shortLabel: '?',
    badgeClass: 'border-[#E5925B]/45 bg-[#E5925B]/16 text-[#F5B084]',
    arrowColor: 'rgba(229, 146, 91, 0.88)',
  },
  blunder: {
    label: 'Error grave',
    shortLabel: '??',
    badgeClass: 'border-[#E06C75]/50 bg-[#E06C75]/18 text-[#F29AA1]',
    arrowColor: 'rgba(224, 108, 117, 0.90)',
  },
};

function detectGameOver(fen: string): GameOverState | null {
  try {
    const chess = new Chess(fen);
    if (chess.isCheckmate()) {
      const loser = chess.turn();
      const winner: 'w' | 'b' = loser === 'w' ? 'b' : 'w';
      return {
        reason: 'checkmate',
        winner,
        label: `Jaque mate · Ganan ${winner === 'w' ? 'blancas' : 'negras'}`,
      };
    }
    if (chess.isStalemate()) {
      return { reason: 'stalemate', winner: null, label: 'Tablas por ahogado' };
    }
    if (chess.isThreefoldRepetition()) {
      return { reason: 'threefold', winner: null, label: 'Tablas por triple repetición' };
    }
    if (chess.isInsufficientMaterial()) {
      return { reason: 'insufficient', winner: null, label: 'Tablas por material insuficiente' };
    }
    if (chess.isDraw()) {
      return { reason: 'draw', winner: null, label: 'Tablas (regla de 50 jugadas)' };
    }
  } catch {
    return null;
  }
  return null;
}

function isStandardStartFen(fen: string): boolean {
  const a = fen.trim().split(/\s+/).slice(0, 4).join(' ');
  const b = STANDARD_STARTING_FEN.split(' ').slice(0, 4).join(' ');
  return a === b;
}

function translateFenError(rawMessage: string): string {
  const msg = rawMessage.toLowerCase();
  if (msg.includes('6 space-delimited fields') || msg.includes('fields')) {
    return 'El FEN debe tener 6 campos separados por espacios (piezas, turno, enroque, al paso, medio turno y jugada).';
  }
  if (msg.includes('piece') || msg.includes('row') || msg.includes('rank') || msg.includes('square')) {
    return 'La disposición de piezas o filas en el tablero no es válida.';
  }
  if (msg.includes('side-to-move') || msg.includes('color')) {
    return 'El turno indicado no es válido (usa "w" para blancas o "b" para negras).';
  }
  if (msg.includes('castling')) {
    return 'Los derechos de enroque no son válidos o no coinciden con la posición de reyes y torres.';
  }
  if (msg.includes('en passant')) {
    return 'La casilla de captura al paso no es válida.';
  }
  if (msg.includes('king')) {
    return 'La posición debe tener exactamente un rey blanco y un rey negro en casillas legales.';
  }
  if (msg.includes('attack')) {
    return 'El bando que no tiene el turno no puede estar en jaque.';
  }
  return 'El FEN introducido no corresponde a una posición legal de ajedrez.';
}

function validateCustomFen(rawFen: string): { ok: true; fen: string } | { ok: false; error: string } {
  const trimmed = rawFen.trim().replace(/\s+/g, ' ');
  if (!trimmed) {
    return { ok: false, error: 'Pega una cadena FEN para empezar desde una posición personalizada.' };
  }
  try {
    const chess = new Chess(trimmed);
    const board = chess.board();
    let whiteKings = 0;
    let blackKings = 0;
    for (const row of board) {
      for (const cell of row) {
        if (cell?.type === 'k') {
          if (cell.color === 'w') whiteKings++;
          else blackKings++;
        }
      }
    }
    if (whiteKings !== 1 || blackKings !== 1) {
      return {
        ok: false,
        error: 'La posición debe contener exactamente un rey blanco y un rey negro.',
      };
    }
    return { ok: true, fen: chess.fen() };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    return { ok: false, error: translateFenError(raw) };
  }
}

function buildFullPgn(params: {
  startFen: string;
  moves: PlayedMoveRecord[];
  userColor: 'w' | 'b';
  difficultyLabel: string;
  gameOver: GameOverState | null;
}): string {
  const { startFen, moves, userColor, difficultyLabel, gameOver } = params;
  const result =
    gameOver === null
      ? '*'
      : gameOver.winner === 'w'
        ? '1-0'
        : gameOver.winner === 'b'
          ? '0-1'
          : '1/2-1/2';

  const now = new Date();
  const dateStr = `${now.getFullYear()}.${String(now.getMonth() + 1).padStart(2, '0')}.${String(now.getDate()).padStart(2, '0')}`;
  const isCustomStart = !isStandardStartFen(startFen);

  const chess = new Chess(startFen);
  chess.setHeader('Event', 'Práctica contra IA');
  chess.setHeader('Site', 'English Opening Database');
  chess.setHeader('Date', dateStr);
  chess.setHeader('White', userColor === 'w' ? 'Usuario' : `Stockfish 19 (${difficultyLabel})`);
  chess.setHeader('Black', userColor === 'b' ? 'Usuario' : `Stockfish 19 (${difficultyLabel})`);
  chess.setHeader('Result', result);
  if (isCustomStart) {
    chess.setHeader('SetUp', '1');
    chess.setHeader('FEN', startFen);
  }

  for (const m of moves) {
    chess.move({
      from: m.from,
      to: m.to,
      promotion: m.promotion as 'q' | 'r' | 'b' | 'n' | undefined,
    });
  }

  const pgn = chess.pgn({ maxWidth: 0, newline: '\n' }).trim();
  if (pgn.endsWith(result)) return pgn;
  // Ensure explicit result token at end of movetext (important for Lichess import)
  return `${pgn} ${result}`.trim();
}

export function PracticeAiView({
  studyCurrentFen,
  boardTheme,
  sources,
  chapters,
  lines,
  repertoireIndex,
  onOpenInStudy,
}: PracticeAiViewProps) {
  const themeConfig = BOARD_THEMES[boardTheme] ?? BOARD_THEMES.slate;

  // Repertoire scope selectors (defaults to entire uploaded repertoire)
  const searchIndex = useMemo(
    () => buildSearchIndex(sources, chapters, lines),
    [sources, chapters, lines]
  );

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

  const [selectedVolumeId, setSelectedVolumeId] = useState<string>('all');
  const [selectedChapterKey, setSelectedChapterKey] = useState<string>('all');
  const [theoryPreference, setTheoryPreference] = useState<TheoryPreference>('mainline');

  const availableChapters = useMemo(() => {
    if (selectedVolumeId === 'all') return searchIndex.allChapters;
    return searchIndex.chaptersByVolume.get(selectedVolumeId) ?? [];
  }, [searchIndex, selectedVolumeId]);

  const scopedLines = useMemo(() => {
    if (selectedVolumeId === 'all' && selectedChapterKey === 'all') {
      return lines;
    }
    return searchIndex.lines
      .filter((entry) => {
        if (selectedVolumeId !== 'all' && entry.volumeId !== selectedVolumeId) return false;
        if (selectedChapterKey !== 'all' && entry.chapterKey !== selectedChapterKey) return false;
        return entry.line.rootNodes.length > 0;
      })
      .map((entry) => entry.line);
  }, [selectedVolumeId, selectedChapterKey, lines, searchIndex.lines]);

  const scopedPlayableCount = useMemo(
    () => countPlayableLines(scopedLines),
    [scopedLines]
  );

  const activeTheoryIndex = useMemo(() => {
    if (selectedVolumeId === 'all' && selectedChapterKey === 'all') {
      return repertoireIndex;
    }
    const unified = mergeLinesByChapter(scopedLines);
    return buildDatabaseIndex(
      sources,
      unified,
      new Set(sources.map((s) => s.id))
    );
  }, [selectedVolumeId, selectedChapterKey, repertoireIndex, scopedLines, sources]);

  // Setup configuration
  const studyDiffersFromStart = useMemo(() => {
    const a = studyCurrentFen.split(' ').slice(0, 4).join(' ');
    const b = STANDARD_STARTING_FEN.split(' ').slice(0, 4).join(' ');
    return a !== b;
  }, [studyCurrentFen]);

  const [startSource, setStartSource] = useState<StartSource>(() =>
    studyDiffersFromStart ? 'study' : 'standard'
  );
  const [customFenInput, setCustomFenInput] = useState<string>('');
  const [userColor, setUserColor] = useState<'w' | 'b'>('w');
  const difficultyId: DifficultyId = 'max';

  const customFenValidation = useMemo(
    () => validateCustomFen(customFenInput),
    [customFenInput]
  );

  // Copy feedback state
  const [copiedTarget, setCopiedTarget] = useState<'fen' | 'pgn' | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);

  // Active game state
  const [gameActive, setGameActive] = useState(false);
  const [gameStartFen, setGameStartFen] = useState<string>(STANDARD_STARTING_FEN);
  const [moves, setMoves] = useState<PlayedMoveRecord[]>([]);
  const [gameOver, setGameOver] = useState<GameOverState | null>(null);
  const [orientation, setOrientation] = useState<'white' | 'black'>('white');
  const [selectedSquare, setSelectedSquare] = useState<string | null>(null);
  const [pendingPromotion, setPendingPromotion] = useState<PendingPromotion | null>(null);
  const [viewPlyIndex, setViewPlyIndex] = useState<number | null>(null); // null = live end
  const [isEngineThinking, setIsEngineThinking] = useState(false);
  const [engineError, setEngineError] = useState<string | null>(null);
  const [theoryStatus, setTheoryStatus] = useState<TheoryExitState>({
    mode: 'out_of_theory',
    reason: 'no_repertoire',
    exitPlyIndex: null,
    exitMoveLabel: null,
    lastChapterLabel: null,
  });

  // Analysis state
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [analysisProgress, setAnalysisProgress] = useState<{ done: number; total: number }>({
    done: 0,
    total: 0,
  });
  const [analysis, setAnalysis] = useState<GameAnalysisSummary | null>(null);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [selectedMistakeId, setSelectedMistakeId] = useState<string | null>(null);
  const [showTheoryInAnalysis, setShowTheoryInAnalysis] = useState(false);
  const [selectedAltUci, setSelectedAltUci] = useState<string | null>(null);
  const [theoryReplay, setTheoryReplay] = useState<{
    altUci: string;
    stepIndex: number; // -1 = fenBeforeDeviation, 0..N-1 = continuation step fenAfter
  } | null>(null);

  // Gemini explanation state (optional single request)
  const [isExplaining, setIsExplaining] = useState(false);
  const [geminiExplanation, setGeminiExplanation] = useState<string | null>(null);
  const [geminiError, setGeminiError] = useState<string | null>(null);

  const engineRef = useRef<StockfishWorkerController | null>(null);
  const engineReadyForGameRef = useRef(false);
  const theoryActiveRef = useRef(false);
  const gameEpochRef = useRef(0);
  const analysisCancelRef = useRef(false);
  const movesEndRef = useRef<HTMLDivElement | null>(null);

  const difficulty = useMemo(
    () => DIFFICULTY_PRESETS.find((d) => d.id === difficultyId) ?? DIFFICULTY_PRESETS[1],
    [difficultyId]
  );

  const liveFen = useMemo(
    () => (moves.length > 0 ? moves[moves.length - 1].fenAfter : gameStartFen),
    [moves, gameStartFen]
  );

  const theoryAnalysis = useMemo(
    () =>
      analyzeGameTheoryDeviation({
        startFen: gameStartFen,
        moves,
        userColor,
        index: activeTheoryIndex,
        hasScopedLines: scopedPlayableCount > 0,
        maxContinuationPlies: 8,
      }),
    [gameStartFen, moves, userColor, activeTheoryIndex, scopedPlayableCount]
  );

  const activeTheoryAlt = useMemo(() => {
    if (theoryAnalysis.status !== 'user_deviated') return null;
    if (selectedAltUci) {
      const found = theoryAnalysis.alternatives.find((a) => a.uci === selectedAltUci);
      if (found) return found;
    }
    return theoryAnalysis.primaryMove;
  }, [theoryAnalysis, selectedAltUci]);

  const replayTheoryAlt = useMemo(() => {
    if (!theoryReplay || theoryAnalysis.status !== 'user_deviated') return null;
    return (
      theoryAnalysis.alternatives.find((a) => a.uci === theoryReplay.altUci) ??
      theoryAnalysis.primaryMove
    );
  }, [theoryReplay, theoryAnalysis]);

  const showTheoryCard =
    moves.length > 0 &&
    (gameOver !== null || isAnalyzing || analysis !== null || showTheoryInAnalysis);

  const selectedMistake = useMemo(
    () =>
      selectedMistakeId && analysis
        ? analysis.mistakes.find((m) => m.id === selectedMistakeId) ?? null
        : null,
    [selectedMistakeId, analysis]
  );

  const displayedFen = useMemo(() => {
    if (theoryReplay && replayTheoryAlt) {
      if (theoryReplay.stepIndex < 0) {
        return theoryAnalysis.fenBeforeDeviation ?? liveFen;
      }
      const step = replayTheoryAlt.continuation[theoryReplay.stepIndex];
      if (step) return step.fenAfter;
    }
    if (selectedMistake) return selectedMistake.fenBefore;
    if (viewPlyIndex !== null) {
      if (viewPlyIndex < 0) return gameStartFen;
      return moves[viewPlyIndex]?.fenAfter ?? liveFen;
    }
    return liveFen;
  }, [
    theoryReplay,
    replayTheoryAlt,
    theoryAnalysis.fenBeforeDeviation,
    selectedMistake,
    viewPlyIndex,
    gameStartFen,
    moves,
    liveFen,
  ]);

  const activeTurn = getTurnFromFen(liveFen);
  const isAtLiveEnd =
    theoryReplay === null && selectedMistake === null && viewPlyIndex === null;
  const canUserMove =
    gameActive && !gameOver && !isEngineThinking && isAtLiveEnd && activeTurn === userColor;

  const ensureEngine = useCallback(() => {
    if (!engineRef.current) {
      engineRef.current = new StockfishWorkerController();
    }
    return engineRef.current;
  }, []);

  useEffect(() => {
    return () => {
      analysisCancelRef.current = true;
      engineRef.current?.dispose();
      engineRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (isAtLiveEnd && movesEndRef.current) {
      movesEndRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [moves.length, isAtLiveEnd]);

  const runAnalysis = useCallback(
    async (targetMoves: PlayedMoveRecord[], playerColor: 'w' | 'b') => {
      if (targetMoves.length === 0) return;
      analysisCancelRef.current = false;
      setShowTheoryInAnalysis(true);
      setIsAnalyzing(true);
      setAnalysisError(null);
      setSelectedMistakeId(null);
      setTheoryReplay(null);
      setGeminiExplanation(null);
      setGeminiError(null);
      setAnalysisProgress({ done: 0, total: targetMoves.length + 1 });

      const engine = ensureEngine();
      try {
        const result = await analyzeGameMoves({
          engine,
          moves: targetMoves,
          userColor: playerColor,
          onProgress: (done, total) => {
            if (!analysisCancelRef.current) {
              setAnalysisProgress({ done, total });
            }
          },
          isCancelled: () => analysisCancelRef.current,
        });
        if (!analysisCancelRef.current && result) {
          setAnalysis(result);
        }
      } catch (err) {
        if (!analysisCancelRef.current) {
          setAnalysisError(
            err instanceof Error
              ? err.message
              : 'No se pudo completar el análisis con Stockfish.'
          );
        }
      } finally {
        if (!analysisCancelRef.current) {
          setIsAnalyzing(false);
        }
      }
    },
    [ensureEngine]
  );

  const requestEngineMove = useCallback(
    async (currentFen: string, currentMoves: PlayedMoveRecord[], epoch: number) => {
      const terminal = detectGameOver(currentFen);
      if (terminal) {
        setGameOver(terminal);
        setIsEngineThinking(false);
        return;
      }

      setEngineError(null);

      // 1. Strict repertoire-first priority: while still inside uploaded theory,
      // reply exclusively with a recorded move and NEVER ask Stockfish to improvise.
      if (theoryActiveRef.current) {
        const bookReply = pickRepertoireReply({
          fen: currentFen,
          index: activeTheoryIndex,
          preference: theoryPreference,
        });

        if (bookReply.status === 'in_theory' && bookReply.move) {
          setIsEngineThinking(true);
          await new Promise((resolve) => window.setTimeout(resolve, 160));
          if (gameEpochRef.current !== epoch) return;

          try {
            const chess = new Chess(currentFen);
            const moved = chess.move({
              from: bookReply.move.from,
              to: bookReply.move.to,
              promotion: bookReply.move.promotion,
            });
            if (moved) {
              const { moveNumber, turn } = getMoveNumberAndTurn(moved.before);
              const record: PlayedMoveRecord = {
                plyIndex: currentMoves.length,
                moveNumber,
                turn,
                san: moved.san,
                uci: `${moved.from}${moved.to}${moved.promotion ?? ''}`,
                from: moved.from,
                to: moved.to,
                promotion: moved.promotion,
                fenBefore: moved.before,
                fenAfter: moved.after,
              };

              const nextMoves = [...currentMoves, record];
              setMoves(nextMoves);
              setTheoryStatus({
                mode: 'in_theory',
                reason: null,
                exitPlyIndex: null,
                exitMoveLabel: null,
                lastChapterLabel: bookReply.move.chapterLabel,
              });
              setIsEngineThinking(false);

              const nextEnd = detectGameOver(moved.after);
              if (nextEnd) {
                setGameOver(nextEnd);
                void runAnalysis(nextMoves, userColor);
              }
              return;
            }
          } catch {
            // Fall through safely to Stockfish if chess.js rejects move
          }
        } else {
          // Out of theory: switch permanently for the rest of this game to Stockfish free play
          theoryActiveRef.current = false;
          const lastMove = currentMoves[currentMoves.length - 1];
          const lastLabel = lastMove
            ? lastMove.turn === 'w'
              ? `${lastMove.moveNumber}. ${lastMove.san}`
              : `${lastMove.moveNumber}... ${lastMove.san}`
            : 'Posición inicial';
          setTheoryStatus((prev) => ({
            mode: 'out_of_theory',
            reason: bookReply.status === 'end_of_line' ? 'end_of_line' : 'user_deviated',
            exitPlyIndex: lastMove ? lastMove.plyIndex : -1,
            exitMoveLabel: lastLabel,
            lastChapterLabel: prev.lastChapterLabel,
          }));
        }
      }

      // 2. Free play with local Stockfish (only reached once out of theory or end of line)
      setIsEngineThinking(true);

      try {
        const engine = ensureEngine();
        if (!engineReadyForGameRef.current) {
          await engine.resetGame();
          if (gameEpochRef.current !== epoch) return;
          engineReadyForGameRef.current = true;
        }
        const result = await engine.searchFen(currentFen, {
          skillLevel: difficulty.skillLevel,
          depth: difficulty.depth,
          movetimeMs: difficulty.movetimeMs,
        });

        if (gameEpochRef.current !== epoch) return;

        if (!result.bestMove || result.bestMove.length < 4) {
          const checkEnd = detectGameOver(currentFen);
          if (checkEnd) setGameOver(checkEnd);
          setIsEngineThinking(false);
          return;
        }

        const from = result.bestMove.slice(0, 2);
        const to = result.bestMove.slice(2, 4);
        const promotion =
          result.bestMove.length > 4
            ? (result.bestMove[4] as 'q' | 'r' | 'b' | 'n')
            : undefined;

        const chess = new Chess(currentFen);
        const moved = chess.move({ from, to, promotion });
        if (!moved) {
          setEngineError('Stockfish devolvió una jugada no válida para esta posición.');
          setIsEngineThinking(false);
          return;
        }

        const { moveNumber, turn } = getMoveNumberAndTurn(moved.before);
        const record: PlayedMoveRecord = {
          plyIndex: currentMoves.length,
          moveNumber,
          turn,
          san: moved.san,
          uci: `${moved.from}${moved.to}${moved.promotion ?? ''}`,
          from: moved.from,
          to: moved.to,
          promotion: moved.promotion,
          fenBefore: moved.before,
          fenAfter: moved.after,
        };

        const nextMoves = [...currentMoves, record];
        setMoves(nextMoves);
        setIsEngineThinking(false);

        const nextEnd = detectGameOver(moved.after);
        if (nextEnd) {
          setGameOver(nextEnd);
          void runAnalysis(nextMoves, userColor);
        }
      } catch (err) {
        if (gameEpochRef.current !== epoch) return;
        setEngineError(
          err instanceof Error
            ? err.message
            : 'No se pudo ejecutar el motor local Stockfish.'
        );
        setIsEngineThinking(false);
      }
    },
    [activeTheoryIndex, theoryPreference, difficulty, ensureEngine, runAnalysis, userColor]
  );

  const handleStartGame = useCallback(
    async (overrideSource?: StartSource, overrideColor?: 'w' | 'b') => {
      const source = overrideSource ?? startSource;
      const color = overrideColor ?? userColor;

      let chosenFen = STANDARD_STARTING_FEN;
      if (source === 'study' && studyDiffersFromStart) {
        chosenFen = studyCurrentFen;
      } else if (source === 'custom') {
        const checked = validateCustomFen(customFenInput);
        if (!checked.ok) {
          setEngineError(checked.error);
          return;
        }
        chosenFen = checked.fen;
      }

      analysisCancelRef.current = true;
      gameEpochRef.current += 1;
      const epoch = gameEpochRef.current;
      engineRef.current?.stop();
      engineReadyForGameRef.current = false;

      const initialTheory = computeTheoryStatusFromHistory({
        startFen: chosenFen,
        moves: [],
        index: activeTheoryIndex,
        hasScopedLines: scopedPlayableCount > 0,
      });
      theoryActiveRef.current = initialTheory.mode === 'in_theory';
      setTheoryStatus(initialTheory);

      setGameActive(true);
      setGameStartFen(chosenFen);
      setMoves([]);
      setGameOver(null);
      setOrientation(color === 'w' ? 'white' : 'black');
      setSelectedSquare(null);
      setPendingPromotion(null);
      setViewPlyIndex(null);
      setEngineError(null);
      setIsAnalyzing(false);
      setAnalysis(null);
      setAnalysisError(null);
      setSelectedMistakeId(null);
      setShowTheoryInAnalysis(false);
      setSelectedAltUci(null);
      setTheoryReplay(null);
      setGeminiExplanation(null);
      setGeminiError(null);
      setIsEngineThinking(false);

      const startEnd = detectGameOver(chosenFen);
      if (startEnd) {
        setGameOver(startEnd);
        return;
      }

      // If it is the opponent's turn in the chosen starting position, respond via theory first (or Stockfish if out of book)
      if (getTurnFromFen(chosenFen) !== color) {
        void requestEngineMove(chosenFen, [], epoch);
      }
    },
    [
      startSource,
      userColor,
      studyDiffersFromStart,
      studyCurrentFen,
      customFenInput,
      activeTheoryIndex,
      scopedPlayableCount,
      requestEngineMove,
    ]
  );

  const applyUserMove = useCallback(
    (from: string, to: string, promotion?: string): boolean => {
      if (!canUserMove) return false;
      try {
        const chess = new Chess(liveFen);
        const moved = chess.move({
          from,
          to,
          promotion: promotion as 'q' | 'r' | 'b' | 'n' | undefined,
        });
        if (!moved) return false;

        const { moveNumber, turn } = getMoveNumberAndTurn(moved.before);
        const record: PlayedMoveRecord = {
          plyIndex: moves.length,
          moveNumber,
          turn,
          san: moved.san,
          uci: `${moved.from}${moved.to}${moved.promotion ?? ''}`,
          from: moved.from,
          to: moved.to,
          promotion: moved.promotion,
          fenBefore: moved.before,
          fenAfter: moved.after,
        };

        const nextMoves = [...moves, record];
        setMoves(nextMoves);
        setSelectedSquare(null);
        setPendingPromotion(null);
        setViewPlyIndex(null);

        // Immediately reflect whether the user's move stayed inside theory or deviated
        if (theoryActiveRef.current) {
          const check = evaluatePositionTheoryStatus(moved.after, activeTheoryIndex);
          if (check.status === 'in_theory') {
            setTheoryStatus({
              mode: 'in_theory',
              reason: null,
              exitPlyIndex: null,
              exitMoveLabel: null,
              lastChapterLabel: check.chapterLabel,
            });
          } else {
            theoryActiveRef.current = false;
            const label =
              record.turn === 'w'
                ? `${record.moveNumber}. ${record.san}`
                : `${record.moveNumber}... ${record.san}`;
            setTheoryStatus((prev) => ({
              mode: 'out_of_theory',
              reason: check.status === 'end_of_line' ? 'end_of_line' : 'user_deviated',
              exitPlyIndex: record.plyIndex,
              exitMoveLabel: label,
              lastChapterLabel: check.chapterLabel ?? prev.lastChapterLabel,
            }));
          }
        }

        const nextEnd = detectGameOver(moved.after);
        if (nextEnd) {
          setGameOver(nextEnd);
          void runAnalysis(nextMoves, userColor);
          return true;
        }

        const epoch = gameEpochRef.current;
        void requestEngineMove(moved.after, nextMoves, epoch);
        return true;
      } catch {
        return false;
      }
    },
    [
      canUserMove,
      liveFen,
      moves,
      activeTheoryIndex,
      requestEngineMove,
      runAnalysis,
      userColor,
    ]
  );

  const handleUndoMove = () => {
    if (!gameActive || moves.length === 0) return;

    gameEpochRef.current += 1;
    analysisCancelRef.current = true;
    engineRef.current?.stop();

    setIsEngineThinking(false);
    setIsAnalyzing(false);
    setAnalysis(null);
    setAnalysisError(null);
    setSelectedMistakeId(null);
    setShowTheoryInAnalysis(false);
    setSelectedAltUci(null);
    setTheoryReplay(null);
    setGeminiExplanation(null);
    setGeminiError(null);
    setViewPlyIndex(null);
    setSelectedSquare(null);
    setPendingPromotion(null);
    setGameOver(null);

    const lastMove = moves[moves.length - 1];
    let popCount = 1;
    if (lastMove.turn !== userColor && moves.length >= 2) {
      popCount = 2;
    } else if (lastMove.turn !== userColor && moves.length === 1) {
      // Do not undo the opponent's sole opening move when the user has not moved yet
      return;
    }

    const nextMoves = moves.slice(0, moves.length - popCount);
    setMoves(nextMoves);

    // Recompute whether the undone position is back inside theory or still outside
    const restoredTheory = computeTheoryStatusFromHistory({
      startFen: gameStartFen,
      moves: nextMoves,
      index: activeTheoryIndex,
      hasScopedLines: scopedPlayableCount > 0,
    });
    theoryActiveRef.current = restoredTheory.mode === 'in_theory';
    setTheoryStatus(restoredTheory);

    // Ensure if after undo it's somehow still engine's turn, it moves cleanly
    const nextFen = nextMoves.length > 0 ? nextMoves[nextMoves.length - 1].fenAfter : gameStartFen;
    if (getTurnFromFen(nextFen) !== userColor) {
      void requestEngineMove(nextFen, nextMoves, gameEpochRef.current);
    }
  };

  const handleResign = () => {
    if (!gameActive || gameOver) return;
    gameEpochRef.current += 1;
    engineRef.current?.stop();
    setIsEngineThinking(false);
    const winner: 'w' | 'b' = userColor === 'w' ? 'b' : 'w';
    const resignedState: GameOverState = {
      reason: 'resign',
      winner,
      label: `Te rendiste · Ganan ${winner === 'w' ? 'blancas' : 'negras'}`,
    };
    setGameOver(resignedState);
    if (moves.length > 0) {
      void runAnalysis(moves, userColor);
    }
  };

  const handleCancelAnalysis = () => {
    analysisCancelRef.current = true;
    engineRef.current?.stop();
    setIsAnalyzing(false);
  };

  const handleExplainWithGemini = async () => {
    if (!analysis || analysis.mistakes.length === 0 || isExplaining) return;
    setIsExplaining(true);
    setGeminiError(null);

    try {
      const response = await fetch('/api/practice/explain-mistakes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userColor,
          mistakes: analysis.mistakes.slice(0, 25).map((m) => ({
            moveNumber: m.moveNumber,
            turn: m.turn,
            fenBefore: m.fenBefore,
            playedSan: m.playedSan,
            bestSan: m.bestSan,
            classification: m.classification,
            cpLoss: m.cpLoss,
            evalBeforeLabel: m.evalBeforeLabel,
            evalAfterLabel: m.evalAfterLabel,
          })),
        }),
      });

      const data = (await response.json()) as { explanation?: string; error?: string };
      if (!response.ok || !data.explanation) {
        throw new Error(data.error || 'No se pudo obtener la explicación de Gemini.');
      }

      setGeminiExplanation(data.explanation);
    } catch (err) {
      setGeminiError(
        err instanceof Error ? err.message : 'Error al consultar Gemini.'
      );
    } finally {
      setIsExplaining(false);
    }
  };

  const copyTextWithFeedback = async (target: 'fen' | 'pgn', text: string) => {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(text);
      setCopiedTarget(target);
      window.setTimeout(() => {
        setCopiedTarget((prev) => (prev === target ? null : prev));
      }, 1800);
    } catch {
      setCopyError('No se pudo acceder al portapapeles del navegador.');
    }
  };

  const handleCopyFinalFen = () => {
    void copyTextWithFeedback('fen', liveFen);
  };

  const handleCopyFullPgn = () => {
    try {
      const pgn = buildFullPgn({
        startFen: gameStartFen,
        moves,
        userColor,
        difficultyLabel: difficulty.label,
        gameOver,
      });
      void copyTextWithFeedback('pgn', pgn);
    } catch {
      setCopyError('No se pudo generar el PGN de la partida.');
    }
  };

  // Board interaction helpers
  const legalMovesFromSelected = useMemo(() => {
    if (!selectedSquare || !canUserMove) return [];
    try {
      const chess = new Chess(displayedFen);
      return chess.moves({ square: selectedSquare as Square, verbose: true });
    } catch {
      return [];
    }
  }, [selectedSquare, canUserMove, displayedFen]);

  const squareStyles = useMemo(() => {
    const styles: Record<string, React.CSSProperties> = {};

    if (theoryReplay && replayTheoryAlt) {
      if (theoryReplay.stepIndex < 0) {
        const devMove =
          theoryAnalysis.deviationPlyIndex !== null
            ? moves[theoryAnalysis.deviationPlyIndex]
            : null;
        if (devMove) {
          styles[devMove.from] = { backgroundColor: 'rgba(224, 108, 117, 0.24)' };
          styles[devMove.to] = { backgroundColor: 'rgba(224, 108, 117, 0.36)' };
        }
        styles[replayTheoryAlt.from] = { backgroundColor: 'rgba(95, 184, 138, 0.28)' };
        styles[replayTheoryAlt.to] = { backgroundColor: 'rgba(95, 184, 138, 0.42)' };
      } else {
        const step = replayTheoryAlt.continuation[theoryReplay.stepIndex];
        if (step) {
          styles[step.from] = { backgroundColor: 'rgba(95, 184, 138, 0.28)' };
          styles[step.to] = { backgroundColor: 'rgba(95, 184, 138, 0.44)' };
        }
      }
      return styles;
    }

    if (selectedMistake) {
      styles[selectedMistake.playedFrom] = {
        backgroundColor: 'rgba(224, 108, 117, 0.28)',
      };
      styles[selectedMistake.playedTo] = {
        backgroundColor: 'rgba(224, 108, 117, 0.42)',
      };
      styles[selectedMistake.bestFrom] = {
        backgroundColor: 'rgba(95, 184, 138, 0.24)',
      };
      styles[selectedMistake.bestTo] = {
        backgroundColor: 'rgba(95, 184, 138, 0.36)',
      };
      return styles;
    }

    const activeMove =
      viewPlyIndex !== null
        ? viewPlyIndex >= 0
          ? moves[viewPlyIndex]
          : null
        : moves[moves.length - 1] ?? null;

    if (activeMove) {
      styles[activeMove.from] = { backgroundColor: 'rgba(201, 164, 98, 0.30)' };
      styles[activeMove.to] = { backgroundColor: 'rgba(201, 164, 98, 0.42)' };
    }

    if (selectedSquare && canUserMove) {
      styles[selectedSquare] = { backgroundColor: 'rgba(95, 184, 138, 0.42)' };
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
  }, [
    theoryReplay,
    replayTheoryAlt,
    theoryAnalysis.deviationPlyIndex,
    selectedMistake,
    viewPlyIndex,
    moves,
    selectedSquare,
    canUserMove,
    legalMovesFromSelected,
  ]);

  const boardArrows = useMemo<Arrow[]>(() => {
    if (theoryReplay && replayTheoryAlt) {
      if (theoryReplay.stepIndex < 0) {
        const arrows: Arrow[] = [];
        const devMove =
          theoryAnalysis.deviationPlyIndex !== null
            ? moves[theoryAnalysis.deviationPlyIndex]
            : null;
        if (devMove) {
          arrows.push({
            startSquare: devMove.from,
            endSquare: devMove.to,
            color: 'rgba(224, 108, 117, 0.85)',
          });
        }
        arrows.push({
          startSquare: replayTheoryAlt.from,
          endSquare: replayTheoryAlt.to,
          color: 'rgba(95, 184, 138, 0.92)',
        });
        return arrows;
      }
      return [];
    }
    if (!selectedMistake) return [];
    const meta = CLASSIFICATION_META[selectedMistake.classification];
    return [
      {
        startSquare: selectedMistake.playedFrom,
        endSquare: selectedMistake.playedTo,
        color: meta.arrowColor,
      },
      {
        startSquare: selectedMistake.bestFrom,
        endSquare: selectedMistake.bestTo,
        color: 'rgba(95, 184, 138, 0.90)',
      },
    ];
  }, [theoryReplay, replayTheoryAlt, theoryAnalysis.deviationPlyIndex, moves, selectedMistake]);

  const attemptUserMove = (from: string, to: string): boolean => {
    if (!canUserMove) return false;
    if (getLegalPromotion(liveFen, from, to)) {
      setPendingPromotion({ from, to, color: userColor });
      return false;
    }
    return applyUserMove(from, to);
  };

  const handlePieceDrop = ({ sourceSquare, targetSquare }: PieceDropHandlerArgs): boolean => {
    if (!targetSquare || sourceSquare === targetSquare) return false;
    return attemptUserMove(sourceSquare, targetSquare);
  };

  const handleSquareClick = ({ square }: SquareHandlerArgs) => {
    if (!canUserMove) return;
    if (selectedSquare) {
      if (selectedSquare === square) {
        setSelectedSquare(null);
        return;
      }
      const isLegalTarget = legalMovesFromSelected.some((m) => m.to === square);
      if (isLegalTarget) {
        attemptUserMove(selectedSquare, square);
        return;
      }
    }

    try {
      const chess = new Chess(liveFen);
      const piece = chess.get(square as Square);
      if (piece && piece.color === userColor) {
        setSelectedSquare(square);
      } else {
        setSelectedSquare(null);
      }
    } catch {
      setSelectedSquare(null);
    }
  };

  // Group moves into table rows (move number + white + black)
  const moveRows = useMemo(() => {
    const rows: Array<{
      moveNumber: number;
      white: PlayedMoveRecord | null;
      black: PlayedMoveRecord | null;
    }> = [];
    for (const move of moves) {
      const last = rows[rows.length - 1];
      if (!last || last.moveNumber !== move.moveNumber) {
        rows.push({
          moveNumber: move.moveNumber,
          white: move.turn === 'w' ? move : null,
          black: move.turn === 'b' ? move : null,
        });
      } else if (move.turn === 'w') {
        last.white = move;
      } else {
        last.black = move;
      }
    }
    return rows;
  }, [moves]);

  const mistakeByPly = useMemo(() => {
    const map = new Map<number, AnalyzedMistake>();
    if (analysis) {
      for (const m of analysis.mistakes) {
        map.set(m.plyIndex, m);
      }
    }
    return map;
  }, [analysis]);

  const currentEffectivePly =
    selectedMistake !== null
      ? selectedMistake.plyIndex - 1
      : viewPlyIndex !== null
        ? viewPlyIndex
        : moves.length - 1;

  const canUndo =
    gameActive &&
    !gameOver &&
    moves.length > 0 &&
    !(moves.length === 1 && moves[0].turn !== userColor);

  const previewSetupFen = useMemo(() => {
    if (startSource === 'study' && studyDiffersFromStart) return studyCurrentFen;
    if (startSource === 'custom' && customFenValidation.ok) return customFenValidation.fen;
    return STANDARD_STARTING_FEN;
  }, [startSource, studyDiffersFromStart, studyCurrentFen, customFenValidation]);

  const canStartSelectedSource =
    startSource !== 'custom' || customFenValidation.ok;

  const isImmersivePlay =
    gameActive && !gameOver && !isAnalyzing && !analysis;

  return (
    <main
      className={`grid min-h-0 flex-1 grid-cols-1 overflow-y-auto bg-[#0F1115] max-md:flex max-md:flex-col max-md:flex-1 max-md:min-h-0 max-md:overflow-y-auto max-md:overflow-x-hidden lg:overflow-hidden ${
        isImmersivePlay
          ? 'lg:grid-cols-1'
          : 'lg:grid-cols-[268px_minmax(0,1fr)_272px] xl:grid-cols-[284px_minmax(0,1fr)_292px]'
      }`}
    >
      {/* Left Sidebar: Setup & Controls */}
      {!isImmersivePlay && (
      <aside className="flex min-w-0 flex-col gap-5 border-b border-white/[0.08] bg-[#15181E] p-5 max-md:order-3 max-md:w-full max-md:shrink-0 lg:min-h-0 lg:overflow-y-auto lg:border-r lg:border-b-0">
        <div>
          <div className="flex items-center gap-2 text-[#C9A462]">
            <Bot className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="text-[11px] font-semibold uppercase tracking-[0.12em]">
              Motor local
            </span>
          </div>
          <h1 className="mt-1 font-serif text-[22px] font-semibold tracking-tight text-[#ECEEF2]">
            Practicar
          </h1>
        </div>

        {/* Starting Position */}
        <section className="flex flex-col gap-2">
          <span className="text-[11.5px] font-semibold uppercase tracking-[0.08em] text-[#9BA3B4]">
            Posición inicial
          </span>
          <div className="grid grid-cols-1 gap-1.5">
            <button
              type="button"
              onClick={() => setStartSource('standard')}
              className={`rounded-md border px-3 py-2 text-left text-[12.5px] font-medium transition-colors ${
                startSource === 'standard'
                  ? 'border-[#C9A462]/60 bg-[#C9A462]/14 text-[#F4EBD7]'
                  : 'border-white/[0.08] bg-[#1A1E26] text-[#B8C0CF] hover:border-white/[0.18]'
              }`}
            >
              Posición inicial estándar
            </button>
            <button
              type="button"
              disabled={!studyDiffersFromStart}
              onClick={() => setStartSource('study')}
              className={`rounded-md border px-3 py-2 text-left transition-colors ${
                startSource === 'study' && studyDiffersFromStart
                  ? 'border-[#C9A462]/60 bg-[#C9A462]/14 text-[#F4EBD7]'
                  : 'border-white/[0.08] bg-[#1A1E26] text-[#B8C0CF] hover:border-white/[0.18] disabled:cursor-not-allowed disabled:opacity-45'
              }`}
            >
              <span className="block text-[12.5px] font-medium">
                Posición actual de Estudio
              </span>
              <span className="mt-0.5 block truncate font-mono text-[10.5px] text-[#7E8799]">
                {studyDiffersFromStart
                  ? studyCurrentFen
                  : 'Igual a la posición inicial'}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setStartSource('custom')}
              className={`rounded-md border px-3 py-2 text-left text-[12.5px] font-medium transition-colors ${
                startSource === 'custom'
                  ? 'border-[#C9A462]/60 bg-[#C9A462]/14 text-[#F4EBD7]'
                  : 'border-white/[0.08] bg-[#1A1E26] text-[#B8C0CF] hover:border-white/[0.18]'
              }`}
            >
              Posición personalizada (FEN)
            </button>
          </div>

          {startSource === 'custom' && (
            <div className="mt-1 flex flex-col gap-1.5">
              <label htmlFor="custom-fen-input" className="sr-only">
                FEN personalizado
              </label>
              <textarea
                id="custom-fen-input"
                rows={2}
                value={customFenInput}
                onChange={(e) => {
                  setCustomFenInput(e.target.value);
                  setEngineError(null);
                }}
                placeholder="rnbqkbnr/pppppppp/8/8/2P5/8/PP1PPPPP/RNBQKBNR b KQkq - 0 1"
                spellCheck={false}
                className={`w-full resize-none rounded-md border bg-[#0F1218] px-2.5 py-2 font-mono text-[11px] leading-snug text-[#ECEEF2] placeholder:text-[#555E70] focus:outline-none focus:ring-1 ${
                  customFenInput.trim() === ''
                    ? 'border-white/[0.1] focus:border-[#C9A462]/60 focus:ring-[#C9A462]/40'
                    : customFenValidation.ok
                      ? 'border-[#5FB88A]/50 focus:border-[#5FB88A] focus:ring-[#5FB88A]/35'
                      : 'border-[#E06C75]/60 focus:border-[#E06C75] focus:ring-[#E06C75]/35'
                }`}
              />
              {customFenInput.trim() !== '' && (
                customFenValidation.ok ? (
                  <p className="flex items-center gap-1.5 text-[11px] text-[#8ED0AC]">
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      FEN válido · Juegan{' '}
                      {getTurnFromFen(customFenValidation.fen) === 'w' ? 'blancas' : 'negras'}
                    </span>
                  </p>
                ) : (
                  <p className="flex items-start gap-1.5 text-[11px] leading-snug text-[#F29AA1]">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>{customFenValidation.error}</span>
                  </p>
                )
              )}
            </div>
          )}
        </section>

        {/* Color Selector */}
        <section className="flex flex-col gap-2">
          <span className="text-[11.5px] font-semibold uppercase tracking-[0.08em] text-[#9BA3B4]">
            Jugar con
          </span>
          <div className="grid grid-cols-2 gap-1.5">
            {(
              [
                { id: 'w', label: 'Blancas', swatch: 'bg-[#F1EFEA] border-white/30' },
                { id: 'b', label: 'Negras', swatch: 'bg-[#22262E] border-white/25' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setUserColor(opt.id)}
                className={`inline-flex items-center justify-center gap-2 rounded-md border px-3 py-2 text-[12.5px] font-medium transition-colors ${
                  userColor === opt.id
                    ? 'border-[#C9A462]/60 bg-[#C9A462]/14 text-[#F4EBD7]'
                    : 'border-white/[0.08] bg-[#1A1E26] text-[#B8C0CF] hover:border-white/[0.18]'
                }`}
              >
                <span className={`h-3 w-3 rounded-full border ${opt.swatch}`} aria-hidden="true" />
                {opt.label}
              </button>
            ))}
          </div>
        </section>

        {/* Repertoire / Theory Scope */}
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold uppercase tracking-[0.08em] text-[#9BA3B4]">
              <BookOpen className="h-3.5 w-3.5 text-[#C9A462]" aria-hidden="true" />
              Repertorio teórico
            </span>
            <span className="font-mono text-[10.5px] tabular-nums text-[#7E8799]">
              {scopedPlayableCount} {scopedPlayableCount === 1 ? 'línea' : 'líneas'}
            </span>
          </div>

          <div className="grid grid-cols-1 gap-1.5">
            <select
              aria-label="Volumen del repertorio teórico"
              value={selectedVolumeId}
              onChange={(e) => {
                setSelectedVolumeId(e.target.value);
                setSelectedChapterKey('all');
              }}
              className="w-full rounded-md border border-white/[0.1] bg-[#0F1218] px-2.5 py-1.5 text-[12px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
            >
              <option value="all">Todos los volúmenes</option>
              {volumeOptions.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.label}
                </option>
              ))}
            </select>

            <select
              aria-label="Capítulo del repertorio teórico"
              value={selectedChapterKey}
              onChange={(e) => setSelectedChapterKey(e.target.value)}
              className="w-full rounded-md border border-white/[0.1] bg-[#0F1218] px-2.5 py-1.5 text-[12px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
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

          <div className="grid grid-cols-2 gap-1.5">
            {(
              [
                { id: 'mainline', label: 'Línea principal' },
                { id: 'random', label: 'Variantes al azar' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setTheoryPreference(opt.id)}
                className={`rounded-md border px-2 py-1.5 text-[11px] font-medium transition-colors ${
                  theoryPreference === opt.id
                    ? 'border-[#C9A462]/55 bg-[#C9A462]/14 text-[#F4EBD7]'
                    : 'border-white/[0.08] bg-[#1A1E26] text-[#9BA3B4] hover:border-white/[0.16] hover:text-[#ECEEF2]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </section>

        {/* Start / Restart Action */}
        <button
          type="button"
          disabled={!canStartSelectedSource}
          onClick={() => void handleStartGame()}
          className="inline-flex w-full items-center justify-center gap-2 rounded-md bg-[#C9A462] px-4 py-2.5 text-[13px] font-semibold text-[#111419] transition-colors hover:bg-[#D7B577] disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-[#C9A462]"
        >
          {gameActive ? (
            <>
              <RotateCcw className="h-4 w-4" aria-hidden="true" />
              Reiniciar partida
            </>
          ) : (
            <>
              <Play className="h-4 w-4" aria-hidden="true" />
              Empezar partida
            </>
          )}
        </button>

        {/* In-game controls */}
        {gameActive && (
          <div className="flex flex-col gap-2 border-t border-white/[0.08] pt-4">
            <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#7E8799]">
              Controles de partida
            </span>
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                disabled={!canUndo}
                onClick={handleUndoMove}
                className="inline-flex items-center justify-center gap-1.5 rounded-md border border-white/[0.1] bg-[#1B1F27] px-3 py-2 text-[12px] font-medium text-[#C8D0DF] transition-colors hover:bg-[#242934] disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
                Deshacer
              </button>
              <button
                type="button"
                disabled={Boolean(gameOver)}
                onClick={handleResign}
                className="inline-flex items-center justify-center gap-1.5 rounded-md border border-[#E06C75]/30 bg-[#E06C75]/10 px-3 py-2 text-[12px] font-medium text-[#F29AA1] transition-colors hover:bg-[#E06C75]/20 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Flag className="h-3.5 w-3.5" aria-hidden="true" />
                Rendirse
              </button>
            </div>
          </div>
        )}
      </aside>
      )}

      {/* Center Column: Interactive Chessboard */}
      <section
        className={`flex min-h-0 min-w-0 flex-col items-center justify-center px-4 max-md:order-1 max-md:h-auto max-md:w-full max-md:shrink-0 max-md:justify-start max-md:px-2 max-md:py-2 lg:overflow-y-auto ${
          isImmersivePlay ? 'py-3 lg:px-6' : 'py-4 lg:px-6'
        }`}
      >
        <div
          className={`flex w-full flex-col gap-2.5 max-md:max-w-[calc(100vw-1rem)] ${
            isImmersivePlay
              ? 'max-w-[min(780px,calc(100vh-165px))]'
              : 'max-w-[min(720px,calc(100vh-195px))]'
          }`}
        >
          {/* Status bar above board */}
          <div className="flex min-h-[28px] flex-wrap items-center justify-between gap-2 text-[12.5px] max-md:min-w-0 max-md:max-w-full max-md:gap-1.5">
            <div className="flex flex-wrap items-center gap-2 max-md:min-w-0 max-md:max-w-full">
              {!gameActive ? (
                <span className="text-[#9BA3B4]">
                  Configura tu partida a la izquierda y pulsa{' '}
                  <strong className="font-medium text-[#ECEEF2]">Empezar partida</strong>.
                </span>
              ) : gameOver ? (
                <span className="inline-flex items-center gap-1.5 font-medium text-[#F4EBD7]">
                  <CheckCircle2 className="h-4 w-4 text-[#C9A462]" aria-hidden="true" />
                  {gameOver.label}
                </span>
              ) : isEngineThinking ? (
                <span className="inline-flex items-center gap-2 text-[#C9A462]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  {theoryStatus.mode === 'in_theory'
                    ? 'Buscando en tu repertorio…'
                    : `Stockfish está pensando (${difficulty.label})…`}
                </span>
              ) : (
                <span className="text-[#C8D0DF]">
                  Turno de{' '}
                  <strong className="font-medium text-[#ECEEF2]">
                    {activeTurn === 'w' ? 'blancas' : 'negras'}
                  </strong>
                  {activeTurn === userColor ? ' (tu turno)' : ''}
                </span>
              )}

              {gameActive && (
                <span
                  title={
                    theoryStatus.mode === 'in_theory'
                      ? 'La IA responde exclusivamente con jugadas registradas en tu repertorio.'
                      : theoryStatus.reason === 'end_of_line'
                        ? 'Se alcanzó el final de la línea guardada; Stockfish juega libremente.'
                        : theoryStatus.reason === 'no_repertoire'
                          ? 'No hay líneas en el ámbito seleccionado; Stockfish juega libremente.'
                          : 'Posición fuera de las líneas guardadas; Stockfish juega libremente.'
                  }
                  className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-[11px] font-medium max-md:max-w-full max-md:flex-wrap ${
                    theoryStatus.mode === 'in_theory'
                      ? 'border-[#5FB88A]/40 bg-[#5FB88A]/12 text-[#8ED0AC]'
                      : 'border-white/[0.1] bg-[#191D26] text-[#9BA3B4]'
                  }`}
                >
                  {theoryStatus.mode === 'in_theory' ? (
                    <>
                      <BookOpen className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span>En teoría</span>
                      {theoryStatus.lastChapterLabel && (
                        <span className="max-w-[160px] truncate text-[#BFE5CE]/85">
                          · {theoryStatus.lastChapterLabel}
                        </span>
                      )}
                    </>
                  ) : (
                    <>
                      <Bot className="h-3 w-3 shrink-0 text-[#C9A462]" aria-hidden="true" />
                      <span>Fuera de teoría (IA libre)</span>
                      {theoryStatus.exitMoveLabel && (
                        <span className="text-[#7E8799]">
                          ·{' '}
                          {theoryStatus.reason === 'end_of_line'
                            ? `fin tras ${theoryStatus.exitMoveLabel}`
                            : `tras ${theoryStatus.exitMoveLabel}`}
                        </span>
                      )}
                    </>
                  )}
                </span>
              )}
            </div>

            {(selectedMistake || theoryReplay) && (
              <button
                type="button"
                onClick={() => {
                  setTheoryReplay(null);
                  setSelectedMistakeId(null);
                  setViewPlyIndex(null);
                }}
                className="rounded border border-white/[0.12] bg-[#1B1F27] px-2.5 py-1 text-[11.5px] font-medium text-[#ECEEF2] transition-colors hover:bg-[#242934]"
              >
                Volver a la partida
              </button>
            )}
          </div>

          {engineError && (
            <div className="flex items-center gap-2 rounded-md border border-[#E06C75]/40 bg-[#E06C75]/12 px-3 py-2 text-[12px] text-[#F29AA1]">
              <XCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{engineError}</span>
            </div>
          )}

          {/* Theoretical Line Replay Banner */}
          {theoryReplay && replayTheoryAlt && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#5FB88A]/40 bg-[#5FB88A]/[0.09] px-3.5 py-2 text-[12px]">
              <div className="flex flex-wrap items-center gap-2 max-md:min-w-0 max-md:max-w-full">
                <span className="inline-flex items-center gap-1 rounded border border-[#5FB88A]/45 bg-[#5FB88A]/18 px-1.5 py-0.5 text-[11px] font-semibold text-[#A9DFC1]">
                  <BookOpen className="h-3 w-3" aria-hidden="true" />
                  Línea teórica
                </span>
                <span className="truncate font-medium text-[#ECEEF2] max-md:max-w-full">
                  {replayTheoryAlt.chapterLabel}
                </span>
                {theoryReplay.stepIndex < 0 ? (
                  <span className="font-mono text-[11.5px] text-[#A9DFC1]">
                    esperada: {replayTheoryAlt.san}
                    {theoryAnalysis.deviationMoveLabel
                      ? ` (jugaste ${theoryAnalysis.deviationMoveLabel})`
                      : ''}
                  </span>
                ) : (
                  <span className="font-mono text-[11.5px] text-[#D4D9E4]">
                    {replayTheoryAlt.continuation[theoryReplay.stepIndex]?.moveNumber}
                    {replayTheoryAlt.continuation[theoryReplay.stepIndex]?.turn === 'b'
                      ? '... '
                      : '. '}
                    {replayTheoryAlt.continuation[theoryReplay.stepIndex]?.san}
                    <span className="ml-1.5 text-[#7E8799]">
                      ({theoryReplay.stepIndex + 1}/{replayTheoryAlt.continuation.length})
                    </span>
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={theoryReplay.stepIndex < 0}
                  onClick={() =>
                    setTheoryReplay((prev) =>
                      prev ? { ...prev, stepIndex: Math.max(-1, prev.stepIndex - 1) } : null
                    )
                  }
                  aria-label="Jugada teórica anterior"
                  className="rounded border border-white/[0.12] bg-[#161920] px-1.5 py-0.5 text-[#C8D0DF] hover:bg-[#222732] disabled:opacity-35"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={theoryReplay.stepIndex >= replayTheoryAlt.continuation.length - 1}
                  onClick={() =>
                    setTheoryReplay((prev) =>
                      prev
                        ? {
                            ...prev,
                            stepIndex: Math.min(
                              replayTheoryAlt.continuation.length - 1,
                              prev.stepIndex + 1
                            ),
                          }
                        : null
                    )
                  }
                  aria-label="Jugada teórica siguiente"
                  className="rounded border border-white/[0.12] bg-[#161920] px-1.5 py-0.5 text-[#C8D0DF] hover:bg-[#222732] disabled:opacity-35"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Mistake comparison banner */}
          {!theoryReplay && selectedMistake && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-white/[0.12] bg-[#181C24] px-3.5 py-2 text-[12px]">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`rounded border px-1.5 py-0.5 text-[11px] font-medium ${
                    CLASSIFICATION_META[selectedMistake.classification].badgeClass
                  }`}
                >
                  {CLASSIFICATION_META[selectedMistake.classification].label}
                </span>
                <span className="font-mono text-[#F29AA1]">
                  {selectedMistake.moveNumber}
                  {selectedMistake.turn === 'b' ? '...' : '.'} {selectedMistake.playedSan}
                </span>
                <span className="text-[#6E7788]">vs</span>
                <span className="font-mono text-[#8ED0AC]">
                  mejor: {selectedMistake.bestSan}
                </span>
              </div>
              <span className="font-mono text-[11.5px] tabular-nums text-[#9BA3B4]">
                {selectedMistake.evalBeforeLabel} → {selectedMistake.evalAfterLabel} (−
                {selectedMistake.cpLoss} cp)
              </span>
            </div>
          )}

          {/* Chessboard */}
          <div
            className={`mobile-ai-board relative mx-auto aspect-square w-full overflow-hidden rounded-[6px] border border-white/[0.12] bg-[#15181E] shadow-[0_24px_60px_-28px_rgba(0,0,0,0.9)] max-md:aspect-square max-md:h-auto max-md:w-full max-md:max-w-[calc(100vw-1rem)] max-md:shrink-0 ${
              isImmersivePlay
                ? 'max-w-[min(780px,calc(100vh-165px))]'
                : 'max-w-[min(720px,calc(100vh-195px))]'
            }`}
          >
            <Chessboard
              options={{
                id: 'practice-ai-board',
                position: gameActive ? displayedFen : previewSetupFen,
                boardOrientation: gameActive
                  ? orientation
                  : userColor === 'w'
                    ? 'white'
                    : 'black',
                showNotation: true,
                allowDragging: canUserMove,
                allowDrawingArrows: true,
                animationDurationInMs: 160,
                arrows: boardArrows,
                squareStyles: gameActive ? squareStyles : {},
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
                        onClick={() =>
                          applyUserMove(
                            pendingPromotion.from,
                            pendingPromotion.to,
                            item.piece
                          )
                        }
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

          {/* Transport & minimal in-game controls bar */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={
                  theoryReplay && replayTheoryAlt
                    ? theoryReplay.stepIndex < 0
                    : !gameActive || moves.length === 0 || currentEffectivePly < 0
                }
                onClick={() => {
                  if (theoryReplay && replayTheoryAlt) {
                    setTheoryReplay({ ...theoryReplay, stepIndex: -1 });
                    return;
                  }
                  setSelectedMistakeId(null);
                  setViewPlyIndex(-1);
                }}
                aria-label="Ir al inicio"
                className="flex h-9 w-9 items-center justify-center rounded-md border border-white/[0.08] bg-[#161920] text-[#C8D0DF] transition-colors hover:bg-[#20242E] disabled:opacity-35"
              >
                <ChevronsLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                disabled={
                  theoryReplay && replayTheoryAlt
                    ? theoryReplay.stepIndex < 0
                    : !gameActive || moves.length === 0 || currentEffectivePly < 0
                }
                onClick={() => {
                  if (theoryReplay && replayTheoryAlt) {
                    setTheoryReplay({
                      ...theoryReplay,
                      stepIndex: Math.max(-1, theoryReplay.stepIndex - 1),
                    });
                    return;
                  }
                  setSelectedMistakeId(null);
                  setViewPlyIndex(Math.max(-1, currentEffectivePly - 1));
                }}
                aria-label="Jugada anterior"
                className="flex h-9 w-10 items-center justify-center rounded-md border border-white/[0.08] bg-[#161920] text-[#C8D0DF] transition-colors hover:bg-[#20242E] disabled:opacity-35"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                disabled={
                  theoryReplay && replayTheoryAlt
                    ? theoryReplay.stepIndex >= replayTheoryAlt.continuation.length - 1
                    : !gameActive ||
                      moves.length === 0 ||
                      currentEffectivePly >= moves.length - 1
                }
                onClick={() => {
                  if (theoryReplay && replayTheoryAlt) {
                    setTheoryReplay({
                      ...theoryReplay,
                      stepIndex: Math.min(
                        replayTheoryAlt.continuation.length - 1,
                        theoryReplay.stepIndex + 1
                      ),
                    });
                    return;
                  }
                  setSelectedMistakeId(null);
                  const next = currentEffectivePly + 1;
                  setViewPlyIndex(next >= moves.length - 1 ? null : next);
                }}
                aria-label="Jugada siguiente"
                className="flex h-9 w-10 items-center justify-center rounded-md border border-white/[0.08] bg-[#161920] text-[#C8D0DF] transition-colors hover:bg-[#20242E] disabled:opacity-35"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
              <button
                type="button"
                disabled={
                  theoryReplay && replayTheoryAlt
                    ? theoryReplay.stepIndex >= replayTheoryAlt.continuation.length - 1
                    : !gameActive || moves.length === 0 || (viewPlyIndex === null && !selectedMistake)
                }
                onClick={() => {
                  if (theoryReplay && replayTheoryAlt) {
                    setTheoryReplay({
                      ...theoryReplay,
                      stepIndex: replayTheoryAlt.continuation.length - 1,
                    });
                    return;
                  }
                  setSelectedMistakeId(null);
                  setViewPlyIndex(null);
                }}
                aria-label="Ir al final"
                className="flex h-9 w-9 items-center justify-center rounded-md border border-white/[0.08] bg-[#161920] text-[#C8D0DF] transition-colors hover:bg-[#20242E] disabled:opacity-35"
              >
                <ChevronsRight className="h-4 w-4" />
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setOrientation((o) => (o === 'white' ? 'black' : 'white'))}
                className="inline-flex h-9 items-center gap-1.5 rounded-md border border-white/[0.08] bg-[#161920] px-2.5 text-[12px] font-medium text-[#9BA3B4] transition-colors hover:bg-[#20242E] hover:text-[#ECEEF2]"
              >
                <FlipVertical2 className="h-3.5 w-3.5" aria-hidden="true" />
                Invertir
              </button>

              {isImmersivePlay && (
                <>
                  <button
                    type="button"
                    disabled={!canUndo}
                    onClick={handleUndoMove}
                    className="inline-flex h-9 items-center gap-1.5 rounded-md border border-white/[0.08] bg-[#161920] px-2.5 text-[12px] font-medium text-[#C8D0DF] transition-colors hover:bg-[#20242E] hover:text-[#ECEEF2] disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
                    Deshacer
                  </button>
                  <button
                    type="button"
                    onClick={handleResign}
                    className="inline-flex h-9 items-center gap-1.5 rounded-md border border-[#E06C75]/35 bg-[#E06C75]/10 px-2.5 text-[12px] font-medium text-[#F29AA1] transition-colors hover:bg-[#E06C75]/20"
                  >
                    <Flag className="h-3.5 w-3.5" aria-hidden="true" />
                    Rendirse
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Right Panel: Moves & Post-Game Analysis */}
      {!isImmersivePlay && (
      <aside className="flex min-h-0 min-w-0 flex-col overflow-hidden border-t border-white/[0.08] bg-[#15181E] max-md:order-2 max-md:w-full max-md:shrink-0 max-md:overflow-visible lg:border-t-0 lg:border-l">
        {/* Move List */}
        <div className="flex max-h-[260px] min-w-0 flex-col border-b border-white/[0.08] lg:max-h-[42%]">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5 border-b border-white/[0.06] px-3.5 py-2.5">
            <h2 className="text-[12px] font-semibold uppercase tracking-[0.08em] text-[#9BA3B4]">
              Jugadas
            </h2>
            <span className="whitespace-nowrap font-mono text-[10.5px] tabular-nums text-[#6E7788]">
              {moves.length} {moves.length === 1 ? 'media jugada' : 'medias jugadas'}
            </span>
          </div>
          <div className="study-scroll flex-1 overflow-y-auto px-2 py-2">
            {moveRows.length === 0 ? (
              <p className="px-2 py-4 text-center text-[12px] text-[#6E7788]">
                Las jugadas aparecerán aquí.
              </p>
            ) : (
              <div className="flex flex-col gap-0.5">
                {moveRows.map((row) => (
                  <div
                    key={row.moveNumber}
                    className="grid grid-cols-[34px_1fr_1fr] items-center gap-1 rounded px-1 py-0.5 font-mono text-[12.5px] tabular-nums"
                  >
                    <span className="text-[11px] text-[#5E6778]">{row.moveNumber}.</span>
                    {[row.white, row.black].map((m, idx) => {
                      if (!m) return <span key={idx} />;
                      const isActive =
                        theoryReplay === null &&
                        selectedMistake === null &&
                        (viewPlyIndex === null
                          ? m.plyIndex === moves.length - 1
                          : m.plyIndex === viewPlyIndex);
                      const mistake = mistakeByPly.get(m.plyIndex);
                      const isTheoryDeviation =
                        showTheoryCard &&
                        theoryAnalysis.status === 'user_deviated' &&
                        theoryAnalysis.deviationPlyIndex === m.plyIndex;
                      return (
                        <button
                          key={m.plyIndex}
                          type="button"
                          title={
                            isTheoryDeviation && theoryAnalysis.primaryMove
                              ? `Fuera de teoría · Esperada: ${theoryAnalysis.primaryMove.san}`
                              : undefined
                          }
                          onClick={() => {
                            setTheoryReplay(null);
                            setSelectedMistakeId(null);
                            setViewPlyIndex(
                              m.plyIndex === moves.length - 1 ? null : m.plyIndex
                            );
                          }}
                          className={`flex items-center justify-between gap-1 rounded px-2 py-1 text-left transition-colors ${
                            isActive
                              ? 'bg-[#C9A462]/24 font-semibold text-[#F4EBD7]'
                              : isTheoryDeviation
                                ? 'border border-[#D98C5F]/45 bg-[#D98C5F]/14 text-[#F3B997] hover:bg-[#D98C5F]/22'
                                : 'text-[#C8D0DF] hover:bg-white/[0.05]'
                          }`}
                        >
                          <span className="truncate">{m.san}</span>
                          <span className="flex shrink-0 items-center gap-0.5">
                            {isTheoryDeviation && (
                              <span className="rounded border border-[#D98C5F]/50 bg-[#D98C5F]/22 px-1 text-[9.5px] font-semibold uppercase tracking-wide text-[#F3B997]">
                                Fuera
                              </span>
                            )}
                            {mistake && (
                              <span
                                className={`rounded px-1 text-[10px] font-semibold ${
                                  CLASSIFICATION_META[mistake.classification].badgeClass
                                }`}
                              >
                                {CLASSIFICATION_META[mistake.classification].shortLabel}
                              </span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ))}
                <div ref={movesEndRef} />
              </div>
            )}
          </div>
        </div>

        {/* Export Section */}
        {gameActive && (gameOver || moves.length > 0) && (
          <div className="flex min-w-0 flex-col gap-2 border-b border-white/[0.08] px-3.5 py-3">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
              <h2 className="text-[11.5px] font-semibold uppercase tracking-[0.08em] text-[#9BA3B4]">
                Exportar
              </h2>
              {!isStandardStartFen(gameStartFen) && (
                <span className="text-[10.5px] text-[#C9A462]">Incluye [SetUp]/[FEN]</span>
              )}
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={handleCopyFinalFen}
                className="inline-flex min-w-0 items-center justify-center gap-1 rounded-md border border-white/[0.1] bg-[#1A1E26] px-2 py-1.5 text-[11px] font-medium text-[#D8DEE9] transition-colors hover:border-[#C9A462]/50 hover:bg-[#222731]"
              >
                {copiedTarget === 'fen' ? (
                  <>
                    <Check className="h-3.5 w-3.5 shrink-0 text-[#5FB88A]" aria-hidden="true" />
                    <span className="truncate text-[#8ED0AC]">Copiado</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5 shrink-0 text-[#9BA3B4]" aria-hidden="true" />
                    <span className="truncate">Copiar FEN</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={handleCopyFullPgn}
                className="inline-flex min-w-0 items-center justify-center gap-1 rounded-md border border-white/[0.1] bg-[#1A1E26] px-2 py-1.5 text-[11px] font-medium text-[#D8DEE9] transition-colors hover:border-[#C9A462]/50 hover:bg-[#222731]"
              >
                {copiedTarget === 'pgn' ? (
                  <>
                    <Check className="h-3.5 w-3.5 shrink-0 text-[#5FB88A]" aria-hidden="true" />
                    <span className="truncate text-[#8ED0AC]">Copiado</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5 shrink-0 text-[#9BA3B4]" aria-hidden="true" />
                    <span className="truncate">Copiar PGN</span>
                  </>
                )}
              </button>
            </div>
            {copyError && (
              <p className="break-words text-[11px] text-[#F29AA1]">{copyError}</p>
            )}
          </div>
        )}

        {/* Post-Game Analysis */}
        <div className="study-scroll flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto overflow-x-hidden break-words p-3.5">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <h2 className="text-[12px] font-semibold uppercase tracking-[0.08em] text-[#9BA3B4]">
              Análisis de errores
            </h2>
            {isAnalyzing && (
              <button
                type="button"
                onClick={handleCancelAnalysis}
                className="text-[11.5px] text-[#9BA3B4] hover:text-[#ECEEF2]"
              >
                Cancelar
              </button>
            )}
          </div>

          {isAnalyzing && (
            <div className="rounded-md border border-white/[0.08] bg-[#1A1E26] p-3">
              <div className="flex items-center justify-between text-[12px] text-[#C8D0DF]">
                <span className="inline-flex items-center gap-1.5">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-[#C9A462]" aria-hidden="true" />
                  Evaluando con Stockfish…
                </span>
                <span className="font-mono tabular-nums text-[#9BA3B4]">
                  {analysisProgress.done}/{analysisProgress.total}
                </span>
              </div>
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
                <div
                  className="h-full bg-[#C9A462] transition-all duration-200"
                  style={{
                    width: `${
                      analysisProgress.total > 0
                        ? Math.round((analysisProgress.done / analysisProgress.total) * 100)
                        : 0
                    }%`,
                  }}
                />
              </div>
            </div>
          )}

          {analysisError && (
            <div className="flex items-start gap-2 rounded-md border border-[#E06C75]/35 bg-[#E06C75]/10 px-3 py-2 text-[12px] text-[#F29AA1]">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{analysisError}</span>
            </div>
          )}

          {/* Repertoire Theory Deviation Review Card */}
          {showTheoryCard && theoryAnalysis.status !== 'no_repertoire' && (
            theoryAnalysis.status === 'user_deviated' && activeTheoryAlt ? (
              <section className="space-y-2.5 rounded-md border border-[#C9A462]/40 bg-[#C9A462]/[0.07] p-3">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="inline-flex items-center gap-1.5 rounded border border-[#D98C5F]/45 bg-[#D98C5F]/18 px-1.5 py-0.5 text-[10.5px] font-semibold text-[#F3B997]">
                    <BookOpen className="h-3 w-3" aria-hidden="true" />
                    Fuera de teoría
                  </span>
                  {theoryAnalysis.deviationMoveLabel && (
                    <span className="font-mono text-[11px] font-semibold text-[#F29AA1]">
                      en {theoryAnalysis.deviationMoveLabel}
                    </span>
                  )}
                </div>

                {/* Source Chapter / Variant */}
                {(theoryAnalysis.chapterLabel || theoryAnalysis.sourceLabel) && (
                  <p className="text-[11.5px] leading-snug text-[#C8D0DF]">
                    {theoryAnalysis.sourceLabel && (
                      <span className="font-semibold text-[#C9A462]">
                        {theoryAnalysis.sourceLabel}
                      </span>
                    )}
                    {theoryAnalysis.sourceLabel && theoryAnalysis.chapterLabel && (
                      <span className="mx-1 text-[#6E7788]">·</span>
                    )}
                    <span>{theoryAnalysis.chapterLabel}</span>
                    {theoryAnalysis.variantTitle &&
                      theoryAnalysis.variantTitle !== theoryAnalysis.chapterLabel && (
                        <span className="text-[#8F98AB]">
                          {' '}— {theoryAnalysis.variantTitle}
                        </span>
                      )}
                  </p>
                )}

                {/* Expected primary move + valid alternatives */}
                <div className="space-y-1.5 rounded border border-white/[0.08] bg-[#111419] p-2.5">
                  <div className="flex flex-wrap items-baseline justify-between gap-2 text-[12px]">
                    <span className="text-[#8F98AB]">Jugada esperada:</span>
                    <span className="font-mono text-[13px] font-semibold text-[#8ED0AC]">
                      {activeTheoryAlt.continuation[0]?.moveNumber}
                      {activeTheoryAlt.continuation[0]?.turn === 'b' ? '... ' : '. '}
                      {activeTheoryAlt.san}
                      {activeTheoryAlt.isMainLine && (
                        <span className="ml-1.5 font-sans text-[10px] font-medium text-[#A9DFC1]/80">
                          (principal)
                        </span>
                      )}
                    </span>
                  </div>

                  {theoryAnalysis.alternatives.length > 1 && (
                    <div className="flex flex-wrap items-center gap-1 pt-0.5">
                      <span className="mr-0.5 text-[10.5px] text-[#7E8799]">Opciones:</span>
                      {theoryAnalysis.alternatives.map((alt) => {
                        const isSelected = activeTheoryAlt.uci === alt.uci;
                        return (
                          <button
                            key={alt.uci}
                            type="button"
                            onClick={() => {
                              setSelectedAltUci(alt.uci);
                              if (theoryReplay) {
                                setTheoryReplay({ altUci: alt.uci, stepIndex: -1 });
                              }
                            }}
                            className={`rounded border px-1.5 py-0.5 font-mono text-[11px] transition-colors ${
                              isSelected
                                ? 'border-[#5FB88A]/55 bg-[#5FB88A]/18 font-semibold text-[#A9DFC1]'
                                : 'border-white/[0.1] bg-[#181C24] text-[#9BA3B4] hover:border-white/[0.25] hover:text-[#ECEEF2]'
                            }`}
                          >
                            {alt.san}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {/* Continuation line (up to 8 plies) — clickable to jump on board */}
                  {activeTheoryAlt.continuation.length > 0 && (
                    <div className="border-t border-white/[0.06] pt-2">
                      <p className="mb-1 text-[10.5px] text-[#7E8799]">
                        Continuación recomendada:
                      </p>
                      <div className="flex flex-wrap gap-1 font-mono text-[11.5px]">
                        {activeTheoryAlt.continuation.map((step) => {
                          const isReplayingStep =
                            theoryReplay?.altUci === activeTheoryAlt.uci &&
                            theoryReplay.stepIndex === step.plyOffset;
                          const label =
                            step.turn === 'w'
                              ? `${step.moveNumber}. ${step.san}`
                              : step.plyOffset === 0
                                ? `${step.moveNumber}... ${step.san}`
                                : step.san;
                          return (
                            <button
                              key={`${activeTheoryAlt.uci}-${step.plyOffset}`}
                              type="button"
                              onClick={() => {
                                setSelectedMistakeId(null);
                                setTheoryReplay({
                                  altUci: activeTheoryAlt.uci,
                                  stepIndex: step.plyOffset,
                                });
                              }}
                              className={`rounded px-1.5 py-0.5 transition-colors ${
                                isReplayingStep
                                  ? 'bg-[#5FB88A]/28 font-semibold text-[#E8F6EE]'
                                  : step.plyOffset === 0
                                    ? 'bg-[#5FB88A]/12 text-[#A9DFC1] hover:bg-[#5FB88A]/22'
                                    : 'text-[#C8D0DF] hover:bg-white/[0.07]'
                              }`}
                            >
                              {label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Book comment/note associated with the position or expected move */}
                  {(activeTheoryAlt.comment ?? theoryAnalysis.comment) && (
                    <p className="border-t border-white/[0.06] pt-2 text-[11.5px] leading-relaxed text-[#D8DEE9]">
                      {activeTheoryAlt.comment ?? theoryAnalysis.comment}
                    </p>
                  )}
                </div>

                {/* Quick Study Actions */}
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedMistakeId(null);
                      setTheoryReplay({
                        altUci: activeTheoryAlt.uci,
                        stepIndex: -1,
                      });
                    }}
                    className="inline-flex items-center justify-center gap-1.5 rounded-md border border-[#5FB88A]/45 bg-[#5FB88A]/15 px-2.5 py-1.5 text-[11.5px] font-medium text-[#BFE5CE] transition-colors hover:bg-[#5FB88A]/25"
                  >
                    <Play className="h-3.5 w-3.5" aria-hidden="true" />
                    Reproducir línea
                  </button>
                  {onOpenInStudy && theoryAnalysis.targetLine && (
                    <button
                      type="button"
                      onClick={() =>
                        onOpenInStudy(
                          activeTheoryAlt.line ?? theoryAnalysis.targetLine!,
                          activeTheoryAlt.node.parentId
                            ? (activeTheoryIndex.nodeById.get(activeTheoryAlt.node.parentId) ??
                                theoryAnalysis.targetNode)
                            : theoryAnalysis.targetNode
                        )
                      }
                      className="inline-flex items-center justify-center gap-1.5 rounded-md border border-[#C9A462]/45 bg-[#C9A462]/14 px-2.5 py-1.5 text-[11.5px] font-medium text-[#F4EBD7] transition-colors hover:bg-[#C9A462]/24"
                    >
                      <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
                      Abrir en Estudio
                    </button>
                  )}
                </div>
              </section>
            ) : (
              <section className="flex flex-col gap-2 rounded-md border border-[#5FB88A]/35 bg-[#5FB88A]/[0.08] p-3 text-[12px] text-[#BFE5CE]">
                <div className="flex items-start gap-2">
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#8ED0AC]" aria-hidden="true" />
                  <div className="space-y-0.5">
                    <p className="font-semibold text-[#E8F6EE]">
                      {theoryAnalysis.lastInTheoryMoveNumber
                        ? `Mantuviste la teoría hasta la jugada ${theoryAnalysis.lastInTheoryMoveNumber}`
                        : 'La posición inicial está fuera de tu repertorio actual'}
                    </p>
                    <p className="text-[11.5px] text-[#BFE5CE]/85">
                      {theoryAnalysis.status === 'end_of_line'
                        ? 'Llegaste al final de la variante guardada.'
                        : theoryAnalysis.status === 'opponent_deviated' &&
                            theoryAnalysis.lastInTheoryMoveNumber
                          ? 'La IA salió del repertorio después de esa jugada.'
                          : theoryAnalysis.lastInTheoryMoveNumber
                            ? 'Toda la partida permaneció dentro de tu repertorio.'
                            : 'Puedes cambiar el ámbito del repertorio en el panel izquierdo.'}
                      {theoryAnalysis.chapterLabel ? ` · ${theoryAnalysis.chapterLabel}` : ''}
                    </p>
                  </div>
                </div>
                {onOpenInStudy && theoryAnalysis.targetLine && (
                  <button
                    type="button"
                    onClick={() =>
                      onOpenInStudy(theoryAnalysis.targetLine!, theoryAnalysis.targetNode)
                    }
                    className="inline-flex w-fit items-center gap-1.5 rounded border border-[#5FB88A]/40 bg-[#5FB88A]/12 px-2.5 py-1 text-[11px] font-medium text-[#D8F0E2] hover:bg-[#5FB88A]/22"
                  >
                    <BookOpen className="h-3 w-3" aria-hidden="true" />
                    Abrir en Estudio
                  </button>
                )}
              </section>
            )
          )}

          {!isAnalyzing && !analysis && !analysisError && !showTheoryCard && (
            <p className="text-[12.5px] leading-relaxed text-[#7E8799]">
              Al terminar la partida, se detectará si saliste de la teoría y Stockfish revisará tus jugadas.
            </p>
          )}

          {analysis && !isAnalyzing && (
            <>
              <div className="grid grid-cols-3 gap-1.5">
                <div className="rounded-md border border-[#E6C26B]/25 bg-[#E6C26B]/[0.07] px-2.5 py-2 text-center">
                  <div className="font-mono text-[17px] font-semibold tabular-nums text-[#F3D891]">
                    {analysis.inaccuraciesCount}
                  </div>
                  <div className="text-[10.5px] text-[#B8A679]">Imprec.</div>
                </div>
                <div className="rounded-md border border-[#E5925B]/25 bg-[#E5925B]/[0.08] px-2.5 py-2 text-center">
                  <div className="font-mono text-[17px] font-semibold tabular-nums text-[#F5B084]">
                    {analysis.mistakesCount}
                  </div>
                  <div className="text-[10.5px] text-[#C49678]">Errores</div>
                </div>
                <div className="rounded-md border border-[#E06C75]/30 bg-[#E06C75]/[0.09] px-2.5 py-2 text-center">
                  <div className="font-mono text-[17px] font-semibold tabular-nums text-[#F29AA1]">
                    {analysis.blundersCount}
                  </div>
                  <div className="text-[10.5px] text-[#BF8489]">Graves</div>
                </div>
              </div>

              <div className="flex items-center justify-between text-[11.5px] text-[#8F98AB]">
                <span>Pérdida media por jugada</span>
                <span className="font-mono tabular-nums text-[#ECEEF2]">
                  {analysis.averageCpLoss} cp
                </span>
              </div>

              {analysis.mistakes.length === 0 ? (
                <div className="flex items-center gap-2 rounded-md border border-[#5FB88A]/30 bg-[#5FB88A]/10 px-3 py-2.5 text-[12.5px] text-[#8ED0AC]">
                  <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>¡Buena partida! No se detectaron errores de 50 cp o más.</span>
                </div>
              ) : (
                <>
                  <div className="flex flex-col gap-1.5">
                    {analysis.mistakes.map((mistake) => {
                      const meta = CLASSIFICATION_META[mistake.classification];
                      const active = selectedMistakeId === mistake.id;
                      return (
                        <button
                          key={mistake.id}
                          type="button"
                          onClick={() => {
                            setTheoryReplay(null);
                            setSelectedMistakeId(mistake.id);
                          }}
                          className={`flex w-full flex-col gap-1 rounded-md border px-3 py-2 text-left transition-colors ${
                            active
                              ? 'border-[#C9A462]/70 bg-[#C9A462]/14'
                              : 'border-white/[0.08] bg-[#1A1E26] hover:border-white/[0.2]'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span
                              className={`rounded border px-1.5 py-0.5 text-[10.5px] font-medium ${meta.badgeClass}`}
                            >
                              {meta.label}
                            </span>
                            <span className="font-mono text-[11px] tabular-nums text-[#9BA3B4]">
                              −{mistake.cpLoss} cp
                            </span>
                          </div>
                          <div className="flex items-center justify-between font-mono text-[12px]">
                            <span className="text-[#F29AA1]">
                              {mistake.moveNumber}
                              {mistake.turn === 'b' ? '...' : '.'} {mistake.playedSan}
                            </span>
                            <span className="text-[#8ED0AC]">
                              mejor: {mistake.bestSan}
                            </span>
                          </div>
                          <div className="font-mono text-[10.5px] tabular-nums text-[#7E8799]">
                            Eval: {mistake.evalBeforeLabel} → {mistake.evalAfterLabel}
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {/* Optional Gemini single-request explanation */}
                  <div className="mt-1 flex flex-col gap-2 border-t border-white/[0.08] pt-3">
                    <button
                      type="button"
                      disabled={isExplaining}
                      onClick={() => void handleExplainWithGemini()}
                      className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-[#C9A462]/45 bg-[#C9A462]/12 px-3 py-2 text-[12.5px] font-medium text-[#F4EBD7] transition-colors hover:bg-[#C9A462]/20 disabled:opacity-50"
                    >
                      {isExplaining ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          Consultando a Gemini…
                        </>
                      ) : (
                        <>
                          <Sparkles className="h-3.5 w-3.5 text-[#C9A462]" aria-hidden="true" />
                          Explicar mis errores con Gemini
                        </>
                      )}
                    </button>

                    {geminiError && (
                      <p className="rounded-md border border-[#E06C75]/35 bg-[#E06C75]/10 px-3 py-2 text-[12px] text-[#F29AA1]">
                        {geminiError}
                      </p>
                    )}

                    {geminiExplanation && (
                      <div className="rounded-md border border-white/[0.1] bg-[#1A1E26] px-3 py-2.5 text-[12.5px] leading-relaxed whitespace-pre-wrap text-[#D8DEE9]">
                        {geminiExplanation}
                      </div>
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </aside>
      )}
    </main>
  );
}
