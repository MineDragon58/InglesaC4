import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chessboard, type Arrow } from 'react-chessboard';
import {
  AlertTriangle,
  ArrowUpRight,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Copy,
  Crosshair,
  ExternalLink,
  FlipVertical2,
  Plus,
  Search,
  Trash2,
  Upload,
  User,
  X,
} from 'lucide-react';
import type {
  BoardThemeId,
  ImportedLine,
  MyGameColor,
  MyGameMove,
  MyGameRecord,
  VariationNode,
} from '../types/database';
import type { DatabaseIndex } from '../lib/databaseIndex';
import { BOARD_THEMES } from '../lib/studyHelpers';
import {
  compareGameWithRepertoire,
  parseUserGamesPgn,
  type RepertoireComparisonResult,
} from '../lib/myGames';
import { normalizeFen, STANDARD_STARTING_FEN } from '../lib/chessUtils';

interface MyGamesViewProps {
  games: MyGameRecord[];
  repertoireIndex: DatabaseIndex;
  boardTheme: BoardThemeId;
  username: string;
  onChangeUsername: (nextUsername: string) => void;
  onImportGames: (newGames: MyGameRecord[]) => Promise<{ added: number; skipped: number }>;
  onUpdateGameColor: (gameId: string, color: MyGameColor | null) => Promise<void>;
  onDeleteGame: (gameId: string) => Promise<void>;
  onOpenRepertoirePosition: (line: ImportedLine, node: VariationNode | null) => void;
}

type ResultFilter = 'all' | '1-0' | '0-1' | '1/2-1/2';

const PAGE_SIZE = 30;

function formatMoveLabel(move: MyGameMove): string {
  return `${move.moveNumber}${move.turn === 'b' ? '...' : '.'} ${move.san}`;
}

function formatCompactResult(result: string): string {
  return result === '1/2-1/2' ? '½' : result || '*';
}

function formatShortDate(raw: string): string {
  const m = raw?.match(/^(\d{4})[.\-/](\d{2})[.\-/](\d{2})$/);
  if (!m) return raw && raw !== '????.??.??' ? raw : '';
  return `${m[3]}/${m[2]}/${m[1].slice(2)}`;
}

function getGameDateSortKey(raw: string): number {
  const m = raw?.match(/^(\d{4})[.\-/](\d{2}|\?\?)[.\-/](\d{2}|\?\?)/);
  if (!m) return 0;
  const year = Number.parseInt(m[1], 10);
  const month = m[2] === '??' ? 0 : Number.parseInt(m[2], 10);
  const day = m[3] === '??' ? 0 : Number.parseInt(m[3], 10);
  if (!Number.isFinite(year)) return 0;
  return year * 10000 + (Number.isFinite(month) ? month : 0) * 100 + (Number.isFinite(day) ? day : 0);
}

function parseManualFenFilter(raw: string): string | null {
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (!trimmed) return null;
  const parts = trimmed.split(' ');
  if (parts.length < 2) return null;
  const ranks = parts[0].split('/');
  if (ranks.length !== 8) return null;
  if (parts[1] !== 'w' && parts[1] !== 'b') return null;
  return normalizeFen(trimmed);
}

export function MyGamesView({
  games,
  repertoireIndex,
  boardTheme,
  username,
  onChangeUsername,
  onImportGames,
  onUpdateGameColor,
  onDeleteGame,
  onOpenRepertoirePosition,
}: MyGamesViewProps) {
  const themeConfig = BOARD_THEMES[boardTheme] ?? BOARD_THEMES.slate;

  const [selectedGameId, setSelectedGameId] = useState<string | null>(() => games[0]?.id ?? null);
  const [stepIndex, setStepIndex] = useState<number>(-1); // -1 = startingFen
  const [orientation, setOrientation] = useState<'white' | 'black'>('white');
  const [copiedFen, setCopiedFen] = useState(false);

  // Import panel state
  const [showImportPanel, setShowImportPanel] = useState(() => games.length === 0);
  const [pgnInput, setPgnInput] = useState('');
  const [importNotice, setImportNotice] = useState<{
    ok: boolean;
    message: string;
    errors?: string[];
  } | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Filter / search / position / pagination state
  const [searchQuery, setSearchQuery] = useState('');
  const [resultFilter, setResultFilter] = useState<ResultFilter>('all');
  const [positionFilterFen, setPositionFilterFen] = useState<string | null>(null);
  const [positionFilterSource, setPositionFilterSource] = useState<'board' | 'manual' | null>(null);
  const [showFenInput, setShowFenInput] = useState(false);
  const [manualFenInput, setManualFenInput] = useState('');
  const [fenInputError, setFenInputError] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState<number>(PAGE_SIZE);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const activeMoveRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [searchQuery, resultFilter, positionFilterFen]);

  // Keep selectedGameId valid when games change
  useEffect(() => {
    if (games.length === 0) {
      setSelectedGameId(null);
      return;
    }
    if (!selectedGameId || !games.some((g) => g.id === selectedGameId)) {
      setSelectedGameId(games[0].id);
      setStepIndex(-1);
    }
  }, [games, selectedGameId]);

  const effectiveColor = useCallback(
    (g: MyGameRecord): MyGameColor | null => {
      if (g.userColor === 'w' || g.userColor === 'b') return g.userColor;
      const target = username.trim().toLowerCase();
      if (!target) return null;
      const w = g.white.toLowerCase();
      const b = g.black.toLowerCase();
      if (w === target) return 'w';
      if (b === target) return 'b';
      if (w.includes(target) && !b.includes(target)) return 'w';
      if (b.includes(target) && !w.includes(target)) return 'b';
      return null;
    },
    [username]
  );

  // Precompute repertoire comparison for every game (fast 4-field FEN lookup in memory)
  const comparisonsById = useMemo(() => {
    const map = new Map<string, RepertoireComparisonResult>();
    for (const g of games) {
      map.set(g.id, compareGameWithRepertoire(g, repertoireIndex));
    }
    return map;
  }, [games, repertoireIndex]);

  // Index normalized 4-field FEN -> earliest stepIndex per game for instant transposition-aware position search
  const positionsByGameId = useMemo(() => {
    const map = new Map<string, Map<string, number>>();
    for (const g of games) {
      const fenMap = new Map<string, number>();
      fenMap.set(normalizeFen(g.startingFen), -1);
      for (let i = 0; i < g.moves.length; i++) {
        const key = normalizeFen(g.moves[i].fenAfter);
        if (!fenMap.has(key)) {
          fenMap.set(key, i);
        }
      }
      map.set(g.id, fenMap);
    }
    return map;
  }, [games]);

  const positionMatchPlyById = useMemo(() => {
    if (!positionFilterFen) return null;
    const matches = new Map<string, number>();
    for (const g of games) {
      const ply = positionsByGameId.get(g.id)?.get(positionFilterFen);
      if (ply !== undefined) {
        matches.set(g.id, ply);
      }
    }
    return matches;
  }, [games, positionsByGameId, positionFilterFen]);

  // Flat list always ordered by most recent game date (fallback: importedAt)
  const sortedGames = useMemo(() => {
    return [...games].sort((a, b) => {
      const dateDiff = getGameDateSortKey(b.date) - getGameDateSortKey(a.date);
      if (dateDiff !== 0) return dateDiff;
      return (Date.parse(b.importedAt) || 0) - (Date.parse(a.importedAt) || 0);
    });
  }, [games]);

  const filteredGames = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return sortedGames.filter((g) => {
      if (resultFilter !== 'all' && g.result !== resultFilter) {
        return false;
      }
      if (positionMatchPlyById && !positionMatchPlyById.has(g.id)) {
        return false;
      }
      if (q) {
        const hay = `${g.white} ${g.black} ${g.event} ${g.eco ?? ''} ${g.opening ?? ''} ${g.date}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [sortedGames, searchQuery, resultFilter, positionMatchPlyById]);

  const visibleGames = useMemo(
    () => filteredGames.slice(0, visibleCount),
    [filteredGames, visibleCount]
  );

  const activeGame = useMemo(
    () => (selectedGameId ? games.find((g) => g.id === selectedGameId) ?? null : null),
    [games, selectedGameId]
  );

  const activeComparison = activeGame ? comparisonsById.get(activeGame.id) ?? null : null;
  const activeUserColor = activeGame ? effectiveColor(activeGame) : null;

  // Auto-orient board to the player's side when switching games
  useEffect(() => {
    if (!activeGame) return;
    const c = effectiveColor(activeGame);
    setOrientation(c === 'b' ? 'black' : 'white');
  }, [activeGame?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (activeMoveRef.current) {
      activeMoveRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [stepIndex]);

  const currentFen = useMemo(() => {
    if (!activeGame) return STANDARD_STARTING_FEN;
    if (stepIndex < 0 || !activeGame.moves[stepIndex]) return activeGame.startingFen;
    return activeGame.moves[stepIndex].fenAfter;
  }, [activeGame, stepIndex]);

  const lastPlayedMove =
    activeGame && stepIndex >= 0 ? activeGame.moves[stepIndex] ?? null : null;

  const isViewingDeviationBefore =
    Boolean(activeComparison?.firstDeviation) &&
    stepIndex === (activeComparison?.firstDeviation?.plyIndex ?? -99) - 1;

  const isViewingDeviationAfter =
    Boolean(activeComparison?.firstDeviation) &&
    stepIndex === activeComparison?.firstDeviation?.plyIndex;

  const boardArrows = useMemo<Arrow[]>(() => {
    const dev = activeComparison?.firstDeviation;
    if (!dev) return [];
    if (!isViewingDeviationBefore && !isViewingDeviationAfter) return [];

    const arrows: Arrow[] = [];
    if (isViewingDeviationBefore) {
      // Show repertoire recommendation(s) in green + actual deviation in red/amber
      for (const rec of dev.recommended.slice(0, 3)) {
        arrows.push({
          startSquare: rec.from,
          endSquare: rec.to,
          color: 'rgba(95, 184, 138, 0.88)',
        });
      }
      arrows.push({
        startSquare: dev.playedFrom,
        endSquare: dev.playedTo,
        color: 'rgba(224, 108, 117, 0.82)',
      });
    } else if (isViewingDeviationAfter) {
      arrows.push({
        startSquare: dev.playedFrom,
        endSquare: dev.playedTo,
        color: 'rgba(224, 108, 117, 0.72)',
      });
    }
    return arrows;
  }, [activeComparison, isViewingDeviationBefore, isViewingDeviationAfter]);

  const squareStyles = useMemo(() => {
    const styles: Record<string, React.CSSProperties> = {};
    if (lastPlayedMove) {
      const isDev = activeComparison?.firstDeviation?.plyIndex === lastPlayedMove.plyIndex;
      styles[lastPlayedMove.from] = {
        backgroundColor: isDev
          ? 'rgba(224, 108, 117, 0.28)'
          : 'rgba(201, 164, 98, 0.30)',
      };
      styles[lastPlayedMove.to] = {
        backgroundColor: isDev
          ? 'rgba(224, 108, 117, 0.42)'
          : 'rgba(201, 164, 98, 0.42)',
      };
    }
    return styles;
  }, [lastPlayedMove, activeComparison]);

  // Keyboard shortcuts matching Estudio (←, →, Home, End, F)
  useEffect(() => {
    if (!activeGame) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setStepIndex((i) => Math.max(-1, i - 1));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setStepIndex((i) => Math.min(activeGame.moves.length - 1, i + 1));
      } else if (e.key === 'Home') {
        e.preventDefault();
        setStepIndex(-1);
      } else if (e.key === 'End') {
        e.preventDefault();
        setStepIndex(activeGame.moves.length - 1);
      } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        setOrientation((o) => (o === 'white' ? 'black' : 'white'));
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeGame]);

  const handleSelectGame = (game: MyGameRecord) => {
    setSelectedGameId(game.id);
    if (positionMatchPlyById) {
      const matchedStep = positionMatchPlyById.get(game.id);
      if (matchedStep !== undefined) {
        setStepIndex(matchedStep);
        return;
      }
    }
    const comp = comparisonsById.get(game.id);
    // Jump nicely to the first deviation position (right before deviating) so user sees the comparison immediately
    if (comp?.firstDeviation) {
      setStepIndex(Math.max(-1, comp.firstDeviation.plyIndex - 1));
    } else if (comp && comp.lastMatchedPly >= 0) {
      setStepIndex(comp.lastMatchedPly);
    } else {
      setStepIndex(-1);
    }
  };

  const handleFilterByCurrentPosition = () => {
    const normalized = normalizeFen(currentFen);
    setPositionFilterFen(normalized);
    setPositionFilterSource('board');
    setFenInputError(null);
    setShowFenInput(false);
  };

  const handleApplyManualFen = () => {
    const normalized = parseManualFenFilter(manualFenInput);
    if (!normalized) {
      setFenInputError('FEN inválido. Pega al menos el tablero y turno (ej. rnbq... w KQkq -).');
      return;
    }
    setPositionFilterFen(normalized);
    setPositionFilterSource('manual');
    setFenInputError(null);
    setShowFenInput(false);
  };

  const handleClearPositionFilter = () => {
    setPositionFilterFen(null);
    setPositionFilterSource(null);
    setFenInputError(null);
  };

  const runPgnImport = async (rawText: string) => {
    setIsImporting(true);
    setImportNotice(null);
    try {
      const parsed = parseUserGamesPgn(rawText, username);
      if (parsed.games.length === 0) {
        setImportNotice({
          ok: false,
          message: parsed.errors[0] || 'No se pudo importar ninguna partida.',
          errors: parsed.errors,
        });
        return;
      }

      const targetUser = username.trim().toLowerCase();
      let skippedNotWhite = 0;
      let skippedNotC4 = 0;

      const eligibleGames = parsed.games.filter((g) => {
        if (targetUser) {
          const w = g.white.trim().toLowerCase();
          const b = g.black.trim().toLowerCase();
          const isUserWhite = w === targetUser || (w.includes(targetUser) && !b.includes(targetUser));
          if (!isUserWhite) {
            skippedNotWhite++;
            return false;
          }
        }

        const firstMove = g.moves[0];
        const isFirstMoveC4 =
          g.startingFen === STANDARD_STARTING_FEN &&
          Boolean(firstMove) &&
          firstMove.moveNumber === 1 &&
          firstMove.turn === 'w' &&
          firstMove.san === 'c4';
        if (!isFirstMoveC4) {
          skippedNotC4++;
          return false;
        }

        return true;
      });

      const userHint = !targetUser
        ? ' Configura tu usuario arriba si quieres filtrar también por partidas con Blancas.'
        : '';

      if (eligibleGames.length === 0) {
        const omitParts: string[] = [];
        if (skippedNotWhite > 0) {
          omitParts.push(
            `${skippedNotWhite} sin jugar con Blancas`
          );
        }
        if (skippedNotC4 > 0) {
          omitParts.push(
            `${skippedNotC4} por no ser 1.c4`
          );
        }
        if (parsed.errors.length > 0) {
          omitParts.push(`${parsed.errors.length} con error`);
        }
        setImportNotice({
          ok: false,
          message: `0 partidas guardadas (${omitParts.join(', ')}).${userHint}`,
          errors: parsed.errors.length > 0 ? parsed.errors : undefined,
        });
        return;
      }

      const { added, skipped } = await onImportGames(eligibleGames);
      const parts: string[] = [
        `${added} ${added === 1 ? 'partida guardada' : 'partidas guardadas'}`,
      ];
      if (skipped > 0) {
        parts.push(
          `${skipped} duplicada${skipped === 1 ? '' : 's'} omitida${skipped === 1 ? '' : 's'}`
        );
      }
      if (skippedNotWhite > 0) {
        parts.push(`${skippedNotWhite} sin jugar con Blancas`);
      }
      if (skippedNotC4 > 0) {
        parts.push(`${skippedNotC4} por no ser 1.c4`);
      }
      if (parsed.errors.length > 0) {
        parts.push(`${parsed.errors.length} con error`);
      }

      setImportNotice({
        ok: true,
        message: `${parts.join(', ')}.${userHint}`,
        errors: parsed.errors.length > 0 ? parsed.errors : undefined,
      });

      if (added > 0 && eligibleGames[0]) {
        const newest = eligibleGames[0];
        setSelectedGameId(newest.id);
        const comp = compareGameWithRepertoire(newest, repertoireIndex);
        if (comp.firstDeviation) {
          setStepIndex(Math.max(-1, comp.firstDeviation.plyIndex - 1));
        } else {
          setStepIndex(Math.max(-1, comp.lastMatchedPly));
        }
        setPgnInput('');
        setShowImportPanel(false);
      }
    } finally {
      setIsImporting(false);
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      await runPgnImport(text);
    } catch {
      setImportNotice({
        ok: false,
        message: 'No se pudo leer el archivo .pgn seleccionado.',
      });
    }
  };

  const handleCopyFen = async () => {
    try {
      await navigator.clipboard.writeText(currentFen);
      setCopiedFen(true);
      window.setTimeout(() => setCopiedFen(false), 1600);
    } catch {
      // Clipboard unavailable
    }
  };

  const moveRows = useMemo(() => {
    if (!activeGame) return [];
    const rows: Array<{
      moveNumber: number;
      white: MyGameMove | null;
      black: MyGameMove | null;
    }> = [];
    for (const move of activeGame.moves) {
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
  }, [activeGame]);

  const lichessUrl = `https://lichess.org/analysis/${currentFen.trim().replace(/\s+/g, '_')}`;

  return (
    <main className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto bg-[#0F1115] max-md:flex max-md:flex-col max-md:flex-1 max-md:min-h-0 max-md:overflow-y-auto max-md:overflow-x-hidden lg:grid-cols-[268px_minmax(0,1fr)_272px] lg:overflow-hidden xl:grid-cols-[284px_minmax(0,1fr)_292px]">
      {/* Left Sidebar: My Games Library & Import */}
      <aside className="flex min-w-0 flex-col overflow-hidden border-b border-white/[0.08] bg-[#15181E] max-md:order-3 max-md:w-full max-md:shrink-0 max-md:overflow-visible lg:min-h-0 lg:border-r lg:border-b-0">
        <div className="flex min-w-0 flex-col gap-2.5 border-b border-white/[0.08] p-3">
          <div className="flex min-w-0 items-center justify-between gap-2">
            <div className="min-w-0">
              <h1 className="font-serif text-[19px] font-semibold tracking-tight text-[#ECEEF2]">
                Mis partidas
              </h1>
              <p className="truncate text-[11px] text-[#8F98AB]">
                {games.length} {games.length === 1 ? 'partida guardada' : 'partidas guardadas'} en IndexedDB
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setShowImportPanel((v) => !v);
                setImportNotice(null);
              }}
              className={`inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[12px] font-medium transition-colors ${
                showImportPanel
                  ? 'border-[#C9A462]/60 bg-[#C9A462]/16 text-[#F4EBD7]'
                  : 'border-white/[0.12] bg-[#1C212B] text-[#ECEEF2] hover:border-[#C9A462]/50'
              }`}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Importar PGN
            </button>
          </div>

          {/* Username quick setting */}
          <div className="flex items-center gap-2 rounded-md border border-white/[0.08] bg-[#0F1115] px-2.5 py-1.5">
            <User className="h-3.5 w-3.5 shrink-0 text-[#7E8799]" aria-hidden="true" />
            <input
              type="text"
              value={username}
              onChange={(e) => onChangeUsername(e.target.value)}
              placeholder="Mi usuario (Lichess / Chess.com)"
              aria-label="Mi nombre de usuario"
              className="min-w-0 flex-1 bg-transparent text-[12px] text-[#ECEEF2] placeholder:text-[#5E6778] focus:outline-none"
            />
            {username && (
              <button
                type="button"
                onClick={() => onChangeUsername('')}
                aria-label="Limpiar usuario"
                className="text-[#6E7788] hover:text-[#ECEEF2]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {/* Import PGN Panel */}
          {showImportPanel && (
            <div className="flex flex-col gap-2 rounded-md border border-[#C9A462]/25 bg-[#101319] p-3">
              <textarea
                value={pgnInput}
                onChange={(e) => setPgnInput(e.target.value)}
                rows={4}
                spellCheck={false}
                placeholder={'Pega una o varias partidas PGN aquí...\n[Event "Rated Blitz"]\n[White "..."]\n[Black "..."]'}
                className="study-scroll w-full resize-none rounded border border-white/[0.1] bg-[#0B0D11] p-2 font-mono text-[11px] text-[#DFE3EC] placeholder:text-[#555E70] focus:border-[#C9A462]/60 focus:outline-none"
              />
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={isImporting || !pgnInput.trim()}
                  onClick={() => void runPgnImport(pgnInput)}
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded bg-[#C9A462] px-2.5 py-1.5 text-[12px] font-semibold text-[#111419] transition-colors hover:bg-[#D7B577] disabled:opacity-45"
                >
                  Guardar PGN
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".pgn,text/plain"
                  className="hidden"
                  onChange={(e) => void handleFileUpload(e)}
                />
                <button
                  type="button"
                  disabled={isImporting}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 rounded border border-white/[0.12] bg-[#1C212B] px-2.5 py-1.5 text-[12px] font-medium text-[#D8DEE9] transition-colors hover:border-[#C9A462]/50 disabled:opacity-45"
                >
                  <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                  Subir .pgn
                </button>
              </div>
            </div>
          )}

          {importNotice && (
            <div
              role="status"
              className={`rounded-md border px-2.5 py-2 text-[11.5px] ${
                importNotice.ok
                  ? 'border-[#5FB88A]/35 bg-[#5FB88A]/10 text-[#9ED8B9]'
                  : 'border-[#E06C75]/40 bg-[#E06C75]/10 text-[#F29AA1]'
              }`}
            >
              <p className="font-medium">{importNotice.message}</p>
              {importNotice.errors && importNotice.errors.length > 0 && (
                <ul className="mt-1 space-y-0.5 text-[10.5px] opacity-85">
                  {importNotice.errors.slice(0, 3).map((err, i) => (
                    <li key={i}>• {err}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* Search & Filters */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2 rounded-md border border-white/[0.08] bg-[#0F1115] px-2.5 py-1.5">
              <Search className="h-3.5 w-3.5 shrink-0 text-[#6E7788]" aria-hidden="true" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Buscar rival, evento, ECO..."
                className="min-w-0 flex-1 bg-transparent text-[12px] text-[#ECEEF2] placeholder:text-[#5E6778] focus:outline-none"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="Limpiar búsqueda"
                  className="text-[#6E7788] hover:text-[#ECEEF2]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <div className="flex min-w-0 flex-wrap items-center gap-1.5 max-md:gap-2">
              <select
                value={resultFilter}
                onChange={(e) => setResultFilter(e.target.value as ResultFilter)}
                aria-label="Filtrar por resultado"
                className="min-w-[100px] flex-1 rounded-md border border-white/[0.08] bg-[#0F1115] px-2 py-1.5 text-[11px] text-[#C8D0DF] focus:border-[#C9A462]/60 focus:outline-none max-md:min-h-[36px]"
              >
                <option value="all">Resultado: Todos</option>
                <option value="1-0">1-0 (Blancas)</option>
                <option value="0-1">0-1 (Negras)</option>
                <option value="1/2-1/2">½-½ (Tablas)</option>
              </select>

              <button
                type="button"
                onClick={handleFilterByCurrentPosition}
                title="Filtrar partidas que alcancen la posición actual del tablero (incluye transposiciones)"
                className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2 py-1.5 text-[11px] font-medium transition-colors max-md:min-h-[36px] ${
                  positionFilterSource === 'board' && positionFilterFen === normalizeFen(currentFen)
                    ? 'border-[#C9A462]/65 bg-[#C9A462]/18 text-[#F4EBD7]'
                    : 'border-white/[0.08] bg-[#0F1115] text-[#C8D0DF] hover:border-[#C9A462]/45 hover:text-[#ECEEF2]'
                }`}
              >
                <Crosshair className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Posición actual
              </button>

              <button
                type="button"
                onClick={() => {
                  setShowFenInput((v) => !v);
                  setFenInputError(null);
                }}
                title="Buscar partidas por un FEN pegado manualmente"
                className={`shrink-0 rounded-md border px-2 py-1.5 font-mono text-[11px] font-medium transition-colors max-md:min-h-[36px] ${
                  showFenInput || positionFilterSource === 'manual'
                    ? 'border-[#C9A462]/65 bg-[#C9A462]/18 text-[#F4EBD7]'
                    : 'border-white/[0.08] bg-[#0F1115] text-[#9BA3B4] hover:border-[#C9A462]/45 hover:text-[#ECEEF2]'
                }`}
              >
                FEN
              </button>
            </div>

            {showFenInput && (
              <div className="flex flex-col gap-1.5 rounded-md border border-[#C9A462]/25 bg-[#101319] p-2">
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={manualFenInput}
                    onChange={(e) => {
                      setManualFenInput(e.target.value);
                      if (fenInputError) setFenInputError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleApplyManualFen();
                    }}
                    placeholder="Pega un FEN..."
                    aria-label="FEN para buscar partidas"
                    className="min-w-0 flex-1 rounded border border-white/[0.1] bg-[#0B0D11] px-2 py-1 font-mono text-[11px] text-[#DFE3EC] placeholder:text-[#555E70] focus:border-[#C9A462]/60 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={handleApplyManualFen}
                    className="shrink-0 rounded bg-[#C9A462] px-2.5 py-1 text-[11px] font-semibold text-[#111419] transition-colors hover:bg-[#D7B577]"
                  >
                    Buscar
                  </button>
                </div>
                {fenInputError && (
                  <p className="text-[10.5px] text-[#F29AA1]">{fenInputError}</p>
                )}
              </div>
            )}

            {positionFilterFen && (
              <div className="flex items-center justify-between gap-2 rounded-md border border-[#5FB88A]/35 bg-[#5FB88A]/10 px-2.5 py-1.5 text-[11px] text-[#9ED8B9]">
                <div className="min-w-0 flex-1 truncate">
                  <span className="font-semibold">
                    {positionFilterSource === 'board' ? 'Posición actual' : 'FEN filtrado'}:
                  </span>{' '}
                  <span className="font-mono text-[10.5px] opacity-85">
                    {positionFilterFen}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={handleClearPositionFilter}
                  aria-label="Quitar filtro de posición"
                  title="Quitar filtro de posición"
                  className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10.5px] font-medium text-[#ECEEF2] transition-colors hover:bg-white/[0.1]"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                  Quitar
                </button>
              </div>
            )}

            <div className="flex items-center justify-between text-[11px] text-[#8F98AB]">
              <span>
                {filteredGames.length === games.length
                  ? `${games.length} ${games.length === 1 ? 'partida' : 'partidas'}`
                  : `${filteredGames.length} de ${games.length} ${games.length === 1 ? 'partida encontrada' : 'partidas encontradas'}`}
              </span>
              {(searchQuery || resultFilter !== 'all' || positionFilterFen) && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    setResultFilter('all');
                    handleClearPositionFilter();
                  }}
                  className="text-[#C9A462] hover:underline"
                >
                  Limpiar filtros
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Games List (flat, most recent first) */}
        <div className="study-scroll flex-1 overflow-y-auto p-2">
          {filteredGames.length === 0 ? (
            <p className="px-3 py-8 text-center text-[12.5px] text-[#7E8799]">
              {games.length === 0
                ? 'Aún no has guardado partidas. Pega un PGN o sube un archivo .pgn arriba.'
                : positionFilterFen
                  ? 'Ninguna partida alcanza la posición filtrada.'
                  : 'Ninguna partida coincide con los filtros actuales.'}
            </p>
          ) : (
            <div className="flex flex-col gap-1">
              {visibleGames.map((g) => {
                const isSelected = g.id === selectedGameId;
                const comp = comparisonsById.get(g.id);
                const c = effectiveColor(g);
                const shortDate = formatShortDate(g.date);
                const matchedStep = positionMatchPlyById?.get(g.id);
                const matchedMoveObj =
                  matchedStep !== undefined && matchedStep >= 0 ? g.moves[matchedStep] : null;
                const hasMatch = Boolean(comp && comp.lastMatchedPly >= 0);
                const secondaryLabel =
                  matchedStep !== undefined
                    ? matchedMoveObj
                      ? `Pos. ${matchedMoveObj.moveNumber}${matchedMoveObj.turn === 'b' ? '...' : '.'}${matchedMoveObj.san}`
                      : 'Pos. inicial'
                    : hasMatch
                      ? `Libro j.${g.moves[comp!.lastMatchedPly].moveNumber}`
                      : comp?.allInBook && g.moves.length > 0
                        ? 'En libro'
                        : 'Sin coincidencia';

                return (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => {
                      handleSelectGame(g);
                      setConfirmDeleteId(null);
                    }}
                    className={`flex w-full flex-col gap-0.5 rounded-md border px-2.5 py-1.5 text-left transition-colors ${
                      isSelected
                        ? 'border-[#C9A462]/65 bg-[#C9A462]/14'
                        : 'border-white/[0.06] bg-[#1A1E26] hover:border-white/[0.16] hover:bg-[#1E232D]'
                    }`}
                  >
                    {/* Line 1: Players + compact result badge */}
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <div className="min-w-0 flex-1 truncate text-[12px] leading-tight">
                        <span
                          className={
                            c === 'w' ? 'font-semibold text-[#F4EBD7]' : 'text-[#D8DEE9]'
                          }
                        >
                          {g.white}
                        </span>
                        <span className="mx-1 text-[#5E6778]">vs</span>
                        <span
                          className={
                            c === 'b' ? 'font-semibold text-[#F4EBD7]' : 'text-[#D8DEE9]'
                          }
                        >
                          {g.black}
                        </span>
                      </div>
                      <span className="shrink-0 rounded border border-white/[0.1] bg-[#111419] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold leading-none tabular-nums text-[#ECEEF2]">
                        {formatCompactResult(g.result)}
                      </span>
                    </div>

                    {/* Line 2: ECO · date · position/theory summary */}
                    <div className="flex min-w-0 items-center gap-1.5 truncate text-[10.5px] leading-tight text-[#8F98AB]">
                      {g.eco && (
                        <>
                          <span className="shrink-0 font-mono text-[#C9A462]">{g.eco}</span>
                          <span className="text-[#4F5666]" aria-hidden="true">·</span>
                        </>
                      )}
                      {shortDate && (
                        <>
                          <span className="shrink-0 font-mono tabular-nums">{shortDate}</span>
                          <span className="text-[#4F5666]" aria-hidden="true">·</span>
                        </>
                      )}
                      <span
                        className={`truncate ${
                          matchedStep !== undefined ||
                          hasMatch ||
                          (comp?.allInBook && g.moves.length > 0)
                            ? 'text-[#8ED0AC]'
                            : 'text-[#7E8799]'
                        }`}
                      >
                        {secondaryLabel}
                      </span>
                    </div>
                  </button>
                );
              })}

              {filteredGames.length > visibleCount && (
                <button
                  type="button"
                  onClick={() => setVisibleCount((prev) => prev + PAGE_SIZE)}
                  className="mt-1.5 w-full rounded-md border border-white/[0.1] bg-[#1A1E26] px-3 py-2 text-center text-[12px] font-medium text-[#D8DEE9] transition-colors hover:border-[#C9A462]/50 hover:text-[#F4EBD7]"
                >
                  Cargar más ({filteredGames.length - visibleCount} restantes)
                </button>
              )}
            </div>
          )}
        </div>
      </aside>

      {/* Center Column: Board Viewer */}
      <section className="flex min-h-0 min-w-0 flex-col items-center justify-center px-3 py-3 max-md:order-1 max-md:h-auto max-md:w-full max-md:shrink-0 max-md:justify-start max-md:px-2 max-md:py-2 lg:overflow-y-auto lg:px-5">
        <div className="flex w-full max-w-[min(720px,calc(100vh-195px))] flex-col gap-2 max-md:min-w-0 max-md:max-w-[calc(100vw-1rem)] max-md:gap-1.5">
          {/* Header status + active game color & delete controls */}
          <div className="flex min-h-[28px] flex-wrap items-center justify-between gap-2 text-[12.5px] max-md:min-w-0 max-md:max-w-full max-md:gap-1.5">
            {activeGame ? (
              <>
                <div className="flex min-w-0 flex-wrap items-center gap-2 max-md:max-w-full max-md:gap-x-1.5 max-md:gap-y-0.5">
                  <span className="font-semibold text-[#ECEEF2] max-md:min-w-0 max-md:truncate">
                    {activeGame.white} vs {activeGame.black}
                  </span>
                  <span className="text-[#4F5666]">·</span>
                  <span className="font-mono text-[#C9A462]">{activeGame.result}</span>
                  {activeGame.event && (
                    <>
                      <span className="text-[#4F5666]">·</span>
                      <span className="truncate text-[12px] text-[#8F98AB] max-md:max-w-full">
                        {activeGame.event}
                      </span>
                    </>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-2 text-[11px] max-md:max-w-full max-md:flex-wrap max-md:gap-1.5">
                  <div className="inline-flex items-center gap-0.5 rounded-md border border-white/[0.08] bg-[#15181E] p-0.5">
                    <span className="px-1.5 text-[#6E7788]">Yo:</span>
                    <button
                      type="button"
                      onClick={() =>
                        void onUpdateGameColor(
                          activeGame.id,
                          activeGame.userColor === 'w' ? null : 'w'
                        )
                      }
                      className={`rounded px-1.5 py-0.5 font-medium transition-colors max-md:min-h-[32px] max-md:px-2 ${
                        activeUserColor === 'w'
                          ? 'bg-[#C9A462]/25 text-[#F4EBD7]'
                          : 'text-[#8F98AB] hover:text-[#ECEEF2]'
                      }`}
                    >
                      Blancas
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void onUpdateGameColor(
                          activeGame.id,
                          activeGame.userColor === 'b' ? null : 'b'
                        )
                      }
                      className={`rounded px-1.5 py-0.5 font-medium transition-colors max-md:min-h-[32px] max-md:px-2 ${
                        activeUserColor === 'b'
                          ? 'bg-[#C9A462]/25 text-[#F4EBD7]'
                          : 'text-[#8F98AB] hover:text-[#ECEEF2]'
                      }`}
                    >
                      Negras
                    </button>
                  </div>

                  {confirmDeleteId === activeGame.id ? (
                    <div className="inline-flex items-center gap-1 rounded-md border border-[#E06C75]/35 bg-[#E06C75]/10 px-1.5 py-0.5">
                      <button
                        type="button"
                        onClick={() => {
                          void onDeleteGame(activeGame.id);
                          setConfirmDeleteId(null);
                        }}
                        className="font-medium text-[#F29AA1] hover:text-[#F8B8BD]"
                      >
                        Borrar
                      </button>
                      <span className="text-[#6E7788]">/</span>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="text-[#9BA3B4] hover:text-[#ECEEF2]"
                      >
                        No
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(activeGame.id)}
                      aria-label="Eliminar partida"
                      title="Eliminar partida"
                      className="rounded-md border border-white/[0.08] bg-[#15181E] p-1.5 text-[#7E8799] transition-colors hover:border-[#E06C75]/40 hover:bg-[#E06C75]/12 hover:text-[#F29AA1] max-md:flex max-md:h-9 max-md:w-9 max-md:items-center max-md:justify-center"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
              </>
            ) : (
              <span className="text-[#8F98AB]">
                Importa o selecciona una partida para compararla con tu repertorio.
              </span>
            )}
          </div>

          {/* Deviation indicator banner above board */}
          {activeGame && activeComparison?.firstDeviation && (isViewingDeviationBefore || isViewingDeviationAfter) && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#E06C75]/35 bg-[#E06C75]/[0.08] px-3 py-2 text-[12px]">
              <div className="flex flex-wrap items-center gap-2">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[#F29AA1]" aria-hidden="true" />
                <span className="font-medium text-[#F29AA1]">
                  Primera desviación ({activeComparison.firstDeviation.turn === 'w' ? 'Blancas' : 'Negras'}):
                </span>
                <span className="font-mono text-[#ECEEF2]">
                  {activeComparison.firstDeviation.moveNumber}
                  {activeComparison.firstDeviation.turn === 'b' ? '...' : '.'}{' '}
                  {activeComparison.firstDeviation.playedSan}
                </span>
                {activeComparison.firstDeviation.recommended.length > 0 && (
                  <span className="font-mono text-[#8ED0AC]">
                    · Libro:{' '}
                    {activeComparison.firstDeviation.recommended
                      .slice(0, 3)
                      .map((r) => r.san)
                      .join(' / ')}
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Chessboard */}
          <div className="mobile-square-board relative mx-auto aspect-square w-full max-w-[min(720px,calc(100vh-195px))] overflow-hidden rounded-[6px] border border-white/[0.12] bg-[#15181E] shadow-[0_24px_60px_-28px_rgba(0,0,0,0.9)] max-md:aspect-square max-md:h-auto max-md:w-full max-md:max-w-[calc(100vw-1rem)] max-md:shrink-0">
            <Chessboard
              options={{
                id: 'my-games-board',
                position: currentFen,
                boardOrientation: orientation,
                showNotation: true,
                allowDragging: false,
                allowDrawingArrows: true,
                animationDurationInMs: 160,
                arrows: boardArrows,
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
              }}
            />
          </div>

          {/* Transport Controls */}
          <div className="flex flex-wrap items-center justify-between gap-1.5 max-md:sticky max-md:bottom-0 max-md:z-20 max-md:rounded-md max-md:border max-md:border-white/[0.12] max-md:bg-[#12151B] max-md:px-2 max-md:py-2 max-md:shadow-[0_-10px_28px_-14px_rgba(0,0,0,0.85)]">
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={!activeGame || stepIndex < 0}
                onClick={() => setStepIndex(-1)}
                title="Inicio (Home)"
                aria-label="Ir al inicio"
                className="flex h-8 w-8 items-center justify-center rounded-md border border-white/[0.08] bg-[#161920] text-[#C8D0DF] transition-colors hover:bg-[#20242E] disabled:opacity-35 max-md:h-10 max-md:w-10"
              >
                <ChevronsLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                disabled={!activeGame || stepIndex < 0}
                onClick={() => setStepIndex((i) => Math.max(-1, i - 1))}
                title="Jugada anterior (←)"
                aria-label="Jugada anterior"
                className="flex h-8 w-10 items-center justify-center rounded-md border border-white/[0.08] bg-[#161920] text-[#C8D0DF] transition-colors hover:bg-[#20242E] disabled:opacity-35 max-md:h-10 max-md:w-11"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                disabled={!activeGame || stepIndex >= (activeGame?.moves.length ?? 0) - 1}
                onClick={() =>
                  setStepIndex((i) =>
                    activeGame ? Math.min(activeGame.moves.length - 1, i + 1) : i
                  )
                }
                title="Jugada siguiente (→)"
                aria-label="Jugada siguiente"
                className="flex h-8 w-10 items-center justify-center rounded-md border border-white/[0.08] bg-[#161920] text-[#C8D0DF] transition-colors hover:bg-[#20242E] disabled:opacity-35 max-md:h-10 max-md:w-11"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
              <button
                type="button"
                disabled={!activeGame || stepIndex >= (activeGame?.moves.length ?? 0) - 1}
                onClick={() => activeGame && setStepIndex(activeGame.moves.length - 1)}
                title="Final de la partida (End)"
                aria-label="Ir al final"
                className="flex h-8 w-8 items-center justify-center rounded-md border border-white/[0.08] bg-[#161920] text-[#C8D0DF] transition-colors hover:bg-[#20242E] disabled:opacity-35 max-md:h-10 max-md:w-10"
              >
                <ChevronsRight className="h-4 w-4" />
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setOrientation((o) => (o === 'white' ? 'black' : 'white'))}
                title="Invertir tablero (F)"
                aria-label="Invertir tablero"
                className="flex h-8 w-8 items-center justify-center rounded-md border border-white/[0.08] bg-[#161920] text-[#9BA3B4] transition-colors hover:bg-[#20242E] hover:text-[#ECEEF2] max-md:h-10 max-md:w-10"
              >
                <FlipVertical2 className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => void handleCopyFen()}
                title="Copiar FEN de la posición actual"
                className="inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-md border border-white/[0.08] bg-[#161920] px-2.5 text-[11.5px] font-medium text-[#9BA3B4] transition-colors hover:bg-[#20242E] hover:text-[#ECEEF2] max-md:h-10 max-md:px-2.5"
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
                href={lichessUrl}
                target="_blank"
                rel="noopener noreferrer"
                title="Abrir esta posición en el análisis de Lichess"
                className="inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-md border border-white/[0.08] bg-[#161920] px-2.5 text-[11.5px] font-medium text-[#9BA3B4] transition-colors hover:border-[#C9A462]/45 hover:bg-[#20242E] hover:text-[#ECEEF2] max-md:h-10 max-md:px-2.5"
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">Abrir en Lichess</span>
              </a>
            </div>
          </div>
        </div>
      </section>

      {/* Right Panel: Repertoire Comparison Summary + Move List */}
      <aside className="flex min-h-0 min-w-0 flex-col overflow-hidden border-t border-white/[0.08] bg-[#15181E] max-md:order-2 max-md:w-full max-md:shrink-0 max-md:overflow-visible lg:border-t-0 lg:border-l">
        {/* Repertoire Comparison Summary */}
        <div className="study-scroll max-h-[54%] min-w-0 overflow-y-auto overflow-x-hidden break-words border-b border-white/[0.08] p-3 max-md:max-h-none">
          <div className="flex min-w-0 items-center gap-2 text-[#C9A462]">
            <BookOpen className="h-4 w-4 shrink-0" aria-hidden="true" />
            <h2 className="min-w-0 break-words text-[11.5px] font-semibold uppercase tracking-[0.07em]">
              Comparación con repertorio
            </h2>
          </div>

          {!activeGame || !activeComparison ? (
            <p className="mt-2.5 text-[12.5px] text-[#7E8799]">
              Selecciona una partida para comprobar hasta qué jugada coincide con tus capítulos importados.
            </p>
          ) : (
            <div className="mt-3 flex flex-col gap-3">
              {/* Matched depth summary */}
              {activeComparison.lastMatchedPly === -2 ? (
                <div className="rounded-md border border-white/[0.1] bg-[#1A1E26] px-3 py-2.5 text-[12px] text-[#9BA3B4]">
                  La posición inicial de esta partida no coincide con ningún capítulo cargado en tu repertorio.
                </div>
              ) : (
                <div
                  className={`rounded-md border px-3 py-2.5 text-[12px] ${
                    activeComparison.allInBook
                      ? 'border-[#5FB88A]/35 bg-[#5FB88A]/10 text-[#9ED8B9]'
                      : activeComparison.lastMatchedPly >= 0
                        ? 'border-[#C9A462]/35 bg-[#C9A462]/[0.08] text-[#F4EBD7]'
                        : 'border-white/[0.1] bg-[#1A1E26] text-[#C8D0DF]'
                  }`}
                >
                  <div className="flex items-center gap-1.5 font-semibold">
                    {activeComparison.allInBook ? (
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-[#5FB88A]" aria-hidden="true" />
                    ) : (
                      <BookOpen className="h-4 w-4 shrink-0 text-[#C9A462]" aria-hidden="true" />
                    )}
                    <span>
                      {activeComparison.allInBook
                        ? 'Toda la partida está en tu repertorio'
                        : activeComparison.lastMatchedPly >= 0
                          ? `En teoría hasta ${formatMoveLabel(activeGame.moves[activeComparison.lastMatchedPly])}`
                          : 'Se salió en la primera jugada'}
                    </span>
                  </div>

                  {activeComparison.lastMatchedEntry && (
                    <p className="mt-1 text-[11.5px] opacity-90">
                      {activeComparison.lastMatchedEntry.source.shortLabel ||
                        activeComparison.lastMatchedEntry.source.title}{' '}
                      · {activeComparison.lastMatchedEntry.effectiveChapter}
                      {activeComparison.lastMatchedEntry.effectivePage
                        ? ` (${activeComparison.lastMatchedEntry.effectivePage})`
                        : ''}
                    </p>
                  )}

                  {activeComparison.lastMatchedRecord?.isTransposition && (
                    <p className="mt-1 text-[11px] text-[#7DA2D6]">
                      Posición alcanzada por transposición (comparación por FEN de 4 campos).
                    </p>
                  )}
                </div>
              )}

              {/* First Deviation Card */}
              {activeComparison.firstDeviation && (
                <div className="flex flex-col gap-2 rounded-md border border-[#E06C75]/35 bg-[#E06C75]/[0.07] p-3 text-[12px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-[#F29AA1]">Primera desviación</span>
                    <button
                      type="button"
                      onClick={() =>
                        setStepIndex(
                          Math.max(-1, activeComparison.firstDeviation!.plyIndex - 1)
                        )
                      }
                      className="rounded border border-white/[0.12] bg-[#161920] px-2 py-0.5 text-[10.5px] font-medium text-[#ECEEF2] hover:bg-[#232833]"
                    >
                      Ver en tablero
                    </button>
                  </div>

                  <p className="text-[#D8DEE9]">
                    Se salió del libro:{' '}
                    <strong className="text-[#ECEEF2]">
                      {activeComparison.firstDeviation.turn === 'w' ? 'Blancas' : 'Negras'}
                    </strong>
                    {activeUserColor && (
                      <span className="ml-1 text-[#C9A462]">
                        ({activeComparison.firstDeviation.turn === activeUserColor ? 'tú' : 'rival'})
                      </span>
                    )}
                  </p>

                  <div className="flex items-center justify-between font-mono text-[12px]">
                    <span className="text-[#F29AA1]">
                      Jugada: {activeComparison.firstDeviation.moveNumber}
                      {activeComparison.firstDeviation.turn === 'b' ? '...' : '.'}{' '}
                      {activeComparison.firstDeviation.playedSan}
                    </span>
                  </div>

                  {activeComparison.firstDeviation.recommended.length > 0 && (
                    <div className="flex flex-col gap-1">
                      <span className="text-[11px] text-[#9BA3B4]">
                        Recomendado en tu repertorio:
                      </span>
                      <div className="flex flex-wrap gap-1.5">
                        {activeComparison.firstDeviation.recommended.map((rec) => (
                          <span
                            key={rec.uci}
                            className="rounded border border-[#5FB88A]/40 bg-[#5FB88A]/14 px-2 py-0.5 font-mono text-[11.5px] font-semibold text-[#9ED8B9]"
                          >
                            {rec.san}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Transposition re-entry card when game returns to repertoire after deviating */}
              {activeComparison.firstReentryPly !== null &&
                activeGame.moves[activeComparison.firstReentryPly] && (
                  <div className="flex flex-col gap-1.5 rounded-md border border-[#7DA2D6]/35 bg-[#7DA2D6]/[0.09] p-3 text-[12px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-[#A9C4EA]">
                        Vuelve por transposición
                      </span>
                      <button
                        type="button"
                        onClick={() => setStepIndex(activeComparison.firstReentryPly!)}
                        className="shrink-0 rounded border border-white/[0.12] bg-[#161920] px-2 py-0.5 text-[10.5px] font-medium text-[#ECEEF2] hover:bg-[#232833]"
                      >
                        Ver en tablero
                      </button>
                    </div>
                    <p className="text-[11.5px] text-[#C8D7EC]">
                      Regresa al repertorio en{' '}
                      <span className="font-mono font-semibold text-[#ECEEF2]">
                        {formatMoveLabel(activeGame.moves[activeComparison.firstReentryPly])}
                      </span>
                      {activeComparison.lastAnyMatchPly > activeComparison.firstReentryPly &&
                        activeGame.moves[activeComparison.lastAnyMatchPly] && (
                          <>
                            {' '}
                            (última coincidencia:{' '}
                            <span className="font-mono font-semibold text-[#ECEEF2]">
                              {formatMoveLabel(activeGame.moves[activeComparison.lastAnyMatchPly])}
                            </span>
                            )
                          </>
                        )}
                      .
                    </p>
                    {activeComparison.lastAnyMatchEntry && (
                      <p className="text-[11px] text-[#9EB7DB]">
                        {activeComparison.lastAnyMatchEntry.source.shortLabel ||
                          activeComparison.lastAnyMatchEntry.source.title}{' '}
                        · {activeComparison.lastAnyMatchEntry.effectiveChapter}
                        {activeComparison.lastAnyMatchEntry.effectivePage
                          ? ` (${activeComparison.lastAnyMatchEntry.effectivePage})`
                          : ''}
                      </p>
                    )}
                  </div>
                )}

              {/* Jump straight to Estudio: prioritize currently viewed matched position, else furthest transposition/match */}
              {(() => {
                const currentStepEntry =
                  stepIndex >= 0
                    ? activeComparison.matchedEntryByPly.get(stepIndex) ?? null
                    : null;
                const hasPostDeviationTransposition =
                  activeComparison.lastAnyMatchEntry !== null &&
                  activeComparison.lastAnyMatchPly > activeComparison.lastMatchedPly;
                const targetEntry =
                  currentStepEntry ??
                  (hasPostDeviationTransposition
                    ? activeComparison.lastAnyMatchEntry
                    : activeComparison.lastMatchedEntry);

                if (!targetEntry) return null;

                const isCurrentViewMatch = Boolean(currentStepEntry);
                const buttonLabel = isCurrentViewMatch
                  ? `Ir a ${formatMoveLabel(activeGame.moves[stepIndex])} en el repertorio`
                  : hasPostDeviationTransposition
                    ? 'Ir a la transposición en el repertorio'
                    : 'Ir a esta posición en el repertorio';

                return (
                  <button
                    type="button"
                    onClick={() =>
                      onOpenRepertoirePosition(targetEntry.line, targetEntry.node)
                    }
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-[#C9A462] px-3 py-2 text-[12px] font-semibold text-[#111419] transition-colors hover:bg-[#D7B577]"
                  >
                    <ArrowUpRight className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span className="truncate">{buttonLabel}</span>
                  </button>
                );
              })()}

              {/* Chapter comments at the matched transposition or last in-book position */}
              {(() => {
                const commentsToShow =
                  activeComparison.lastAnyMatchPly > activeComparison.lastMatchedPly &&
                  activeComparison.lastAnyMatchComments.length > 0
                    ? activeComparison.lastAnyMatchComments
                    : activeComparison.lastMatchedComments;

                if (commentsToShow.length === 0) return null;

                return (
                  <div className="flex flex-col gap-1.5">
                    <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#9BA3B4]">
                      Comentarios del capítulo
                    </span>
                    {commentsToShow.slice(0, 4).map((c, idx) => (
                      <div
                        key={idx}
                        className="rounded-md border border-white/[0.08] bg-[#1A1E26] px-3 py-2 text-[12px] leading-relaxed text-[#D8DEE9]"
                      >
                        <p className="mb-1 text-[10.5px] font-medium text-[#C9A462]">
                          {c.sourceLabel} · {c.chapterLabel}
                          {c.pageLabel ? ` · ${c.pageLabel}` : ''}
                        </p>
                        <p className="whitespace-pre-wrap break-words">{c.text}</p>
                      </div>
                    ))}
                  </div>
                );
              })()}
            </div>
          )}
        </div>

        {/* Clickable Move List with Repertoire & Deviation highlighting */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <div className="flex min-w-0 items-center justify-between gap-2 border-b border-white/[0.06] px-3 py-2">
            <h2 className="text-[11.5px] font-semibold uppercase tracking-[0.07em] text-[#9BA3B4]">
              Jugadas
            </h2>
            <div className="flex shrink-0 items-center gap-2 text-[10px]">
              <span className="inline-flex items-center gap-1 text-[#8ED0AC]">
                <span className="h-2 w-2 rounded-full bg-[#5FB88A]" aria-hidden="true" />
                Libro
              </span>
              <span className="inline-flex items-center gap-1 text-[#A9C4EA]">
                <span className="h-2 w-2 rounded-full bg-[#7DA2D6]" aria-hidden="true" />
                Transp.
              </span>
              <span className="inline-flex items-center gap-1 text-[#F29AA1]">
                <span className="h-2 w-2 rounded-full bg-[#E06C75]" aria-hidden="true" />
                Desv.
              </span>
            </div>
          </div>

          <div className="study-scroll min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-2 py-2">
            {!activeGame || moveRows.length === 0 ? (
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
                      const isActive = m.plyIndex === stepIndex;
                      const isInBook = activeComparison?.inBookPlySet.has(m.plyIndex) ?? false;
                      const isTranspositionReentry =
                        !isInBook && (activeComparison?.anyMatchPlySet.has(m.plyIndex) ?? false);
                      const isDeviation =
                        activeComparison?.firstDeviation?.plyIndex === m.plyIndex;

                      return (
                        <button
                          key={m.plyIndex}
                          ref={isActive ? activeMoveRef : undefined}
                          type="button"
                          onClick={() => setStepIndex(m.plyIndex)}
                          className={`flex min-w-0 items-center justify-between rounded px-2 py-1 text-left transition-colors ${
                            isActive
                              ? 'bg-[#C9A462]/28 font-semibold text-[#F4EBD7] ring-1 ring-[#C9A462]/60'
                              : isDeviation
                                ? 'bg-[#E06C75]/16 text-[#F29AA1] hover:bg-[#E06C75]/24'
                                : isTranspositionReentry
                                  ? 'bg-[#7DA2D6]/14 text-[#A9C4EA] hover:bg-[#7DA2D6]/22'
                                  : isInBook
                                    ? 'bg-[#5FB88A]/10 text-[#9ED8B9] hover:bg-[#5FB88A]/18'
                                    : 'text-[#C8D0DF] hover:bg-white/[0.05]'
                          }`}
                        >
                          <span className="truncate">{m.san}</span>
                          {isDeviation && (
                            <span className="ml-1 shrink-0 rounded border border-[#E06C75]/45 bg-[#E06C75]/20 px-1 text-[9px] font-semibold text-[#F29AA1]">
                              Desv.
                            </span>
                          )}
                          {isTranspositionReentry && (
                            <span className="ml-1 shrink-0 rounded border border-[#7DA2D6]/45 bg-[#7DA2D6]/20 px-1 text-[9px] font-semibold text-[#A9C4EA]">
                              Transp.
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </aside>
    </main>
  );
}
