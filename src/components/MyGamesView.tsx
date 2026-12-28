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
import { STANDARD_STARTING_FEN } from '../lib/chessUtils';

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

type ColorFilter = 'all' | 'w' | 'b';
type ResultFilter = 'all' | '1-0' | '0-1' | '1/2-1/2';

function formatMoveLabel(move: MyGameMove): string {
  return `${move.moveNumber}${move.turn === 'b' ? '...' : '.'} ${move.san}`;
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

  // Filter / search state
  const [searchQuery, setSearchQuery] = useState('');
  const [colorFilter, setColorFilter] = useState<ColorFilter>('all');
  const [resultFilter, setResultFilter] = useState<ResultFilter>('all');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const activeMoveRef = useRef<HTMLButtonElement | null>(null);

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

  const filteredGames = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return games.filter((g) => {
      if (colorFilter !== 'all') {
        const c = effectiveColor(g);
        if (c !== colorFilter) return false;
      }
      if (resultFilter !== 'all' && g.result !== resultFilter) {
        return false;
      }
      if (q) {
        const hay = `${g.white} ${g.black} ${g.event} ${g.eco ?? ''} ${g.opening ?? ''} ${g.date}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [games, searchQuery, colorFilter, resultFilter, effectiveColor]);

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

      const { added, skipped } = await onImportGames(parsed.games);
      const parts: string[] = [`${added} ${added === 1 ? 'partida importada' : 'partidas importadas'}`];
      if (skipped > 0) {
        parts.push(`${skipped} duplicada${skipped === 1 ? '' : 's'} omitida${skipped === 1 ? '' : 's'}`);
      }
      if (parsed.errors.length > 0) {
        parts.push(`${parsed.errors.length} con error`);
      }

      setImportNotice({
        ok: true,
        message: `${parts.join(', ')}.`,
        errors: parsed.errors.length > 0 ? parsed.errors : undefined,
      });

      if (added > 0 && parsed.games[0]) {
        const newest = parsed.games[0];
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
    <main className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto bg-[#0F1115] lg:grid-cols-[310px_minmax(0,1fr)_350px] lg:overflow-hidden xl:grid-cols-[330px_minmax(0,1fr)_380px]">
      {/* Left Sidebar: My Games Library & Import */}
      <aside className="flex flex-col border-b border-white/[0.08] bg-[#15181E] lg:min-h-0 lg:border-r lg:border-b-0">
        <div className="flex flex-col gap-3 border-b border-white/[0.08] p-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h1 className="font-serif text-[20px] font-semibold tracking-tight text-[#ECEEF2]">
                Mis partidas
              </h1>
              <p className="text-[11.5px] text-[#8F98AB]">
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
            </div>

            <div className="flex items-center gap-1.5">
              <select
                value={colorFilter}
                onChange={(e) => setColorFilter(e.target.value as ColorFilter)}
                aria-label="Filtrar por color"
                className="flex-1 rounded-md border border-white/[0.08] bg-[#0F1115] px-2 py-1.5 text-[11.5px] text-[#C8D0DF] focus:border-[#C9A462]/60 focus:outline-none"
              >
                <option value="all">Color: Todas</option>
                <option value="w">Mis Blancas</option>
                <option value="b">Mis Negras</option>
              </select>
              <select
                value={resultFilter}
                onChange={(e) => setResultFilter(e.target.value as ResultFilter)}
                aria-label="Filtrar por resultado"
                className="flex-1 rounded-md border border-white/[0.08] bg-[#0F1115] px-2 py-1.5 text-[11.5px] text-[#C8D0DF] focus:border-[#C9A462]/60 focus:outline-none"
              >
                <option value="all">Resultado: Todos</option>
                <option value="1-0">1-0 (Blancas)</option>
                <option value="0-1">0-1 (Negras)</option>
                <option value="1/2-1/2">½-½ (Tablas)</option>
              </select>
            </div>
          </div>
        </div>

        {/* Games List */}
        <div className="study-scroll flex-1 overflow-y-auto p-2.5">
          {filteredGames.length === 0 ? (
            <p className="px-3 py-8 text-center text-[12.5px] text-[#7E8799]">
              {games.length === 0
                ? 'Aún no has guardado partidas. Pega un PGN o sube un archivo .pgn arriba.'
                : 'Ninguna partida coincide con los filtros actuales.'}
            </p>
          ) : (
            <div className="flex flex-col gap-1.5">
              {filteredGames.map((g) => {
                const isSelected = g.id === selectedGameId;
                const comp = comparisonsById.get(g.id);
                const c = effectiveColor(g);
                const matchedMoveLabel =
                  comp && comp.lastMatchedPly >= 0
                    ? `Libro: j. ${g.moves[comp.lastMatchedPly].moveNumber}`
                    : comp?.allInBook && g.moves.length > 0
                      ? 'Todo en libro'
                      : 'Sin coincidencia';

                return (
                  <div
                    key={g.id}
                    className={`group relative flex flex-col gap-1 rounded-md border p-2.5 transition-colors ${
                      isSelected
                        ? 'border-[#C9A462]/65 bg-[#C9A462]/12'
                        : 'border-white/[0.07] bg-[#1A1E26] hover:border-white/[0.18]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => handleSelectGame(g)}
                      className="flex w-full flex-col gap-1 text-left"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 text-[12.5px] leading-snug">
                          <div className="flex items-center gap-1.5 truncate">
                            <span
                              className="h-2.5 w-2.5 shrink-0 rounded-full border border-white/30 bg-[#F1EFEA]"
                              aria-hidden="true"
                            />
                            <span
                              className={`truncate ${
                                c === 'w' ? 'font-semibold text-[#F4EBD7]' : 'text-[#D8DEE9]'
                              }`}
                            >
                              {g.white}
                            </span>
                          </div>
                          <div className="mt-0.5 flex items-center gap-1.5 truncate">
                            <span
                              className="h-2.5 w-2.5 shrink-0 rounded-full border border-white/25 bg-[#22262E]"
                              aria-hidden="true"
                            />
                            <span
                              className={`truncate ${
                                c === 'b' ? 'font-semibold text-[#F4EBD7]' : 'text-[#D8DEE9]'
                              }`}
                            >
                              {g.black}
                            </span>
                          </div>
                        </div>
                        <span className="shrink-0 rounded border border-white/[0.1] bg-[#111419] px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-[#ECEEF2]">
                          {g.result}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-[#8F98AB]">
                        {g.eco && <span className="font-mono text-[#C9A462]">{g.eco}</span>}
                        {g.date && <span className="font-mono">{g.date}</span>}
                        <span
                          className={
                            comp && comp.lastMatchedPly >= 0
                              ? 'text-[#8ED0AC]'
                              : 'text-[#8F98AB]'
                          }
                        >
                          {matchedMoveLabel}
                        </span>
                      </div>
                      {g.opening && (
                        <p className="truncate text-[11px] text-[#9BA3B4]">{g.opening}</p>
                      )}
                    </button>

                    {/* Quick color assignment + Delete */}
                    <div className="mt-1 flex items-center justify-between gap-2 border-t border-white/[0.06] pt-1.5 text-[10.5px]">
                      <div className="flex items-center gap-1">
                        <span className="text-[#6E7788]">Yo:</span>
                        <button
                          type="button"
                          onClick={() =>
                            void onUpdateGameColor(g.id, g.userColor === 'w' ? null : 'w')
                          }
                          className={`rounded px-1.5 py-0.5 font-medium transition-colors ${
                            c === 'w'
                              ? 'bg-[#C9A462]/25 text-[#F4EBD7]'
                              : 'text-[#8F98AB] hover:bg-white/[0.06]'
                          }`}
                        >
                          Blancas
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void onUpdateGameColor(g.id, g.userColor === 'b' ? null : 'b')
                          }
                          className={`rounded px-1.5 py-0.5 font-medium transition-colors ${
                            c === 'b'
                              ? 'bg-[#C9A462]/25 text-[#F4EBD7]'
                              : 'text-[#8F98AB] hover:bg-white/[0.06]'
                          }`}
                        >
                          Negras
                        </button>
                      </div>

                      {confirmDeleteId === g.id ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              void onDeleteGame(g.id);
                              setConfirmDeleteId(null);
                            }}
                            className="rounded bg-[#E06C75]/20 px-1.5 py-0.5 font-medium text-[#F29AA1] hover:bg-[#E06C75]/30"
                          >
                            Borrar
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="rounded px-1 py-0.5 text-[#8F98AB] hover:text-[#ECEEF2]"
                          >
                            No
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(g.id)}
                          aria-label="Eliminar partida"
                          title="Eliminar partida"
                          className="rounded p-1 text-[#6E7788] transition-colors hover:bg-[#E06C75]/15 hover:text-[#F29AA1]"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </aside>

      {/* Center Column: Board Viewer */}
      <section className="flex min-h-0 flex-col items-center justify-center px-4 py-5 lg:overflow-y-auto lg:px-8">
        <div className="flex w-full max-w-[660px] flex-col gap-3">
          {/* Header status */}
          <div className="flex min-h-[28px] flex-wrap items-center justify-between gap-2 text-[12.5px]">
            {activeGame ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-[#ECEEF2]">
                  {activeGame.white} vs {activeGame.black}
                </span>
                <span className="text-[#4F5666]">·</span>
                <span className="font-mono text-[#C9A462]">{activeGame.result}</span>
                {activeGame.event && (
                  <>
                    <span className="text-[#4F5666]">·</span>
                    <span className="text-[12px] text-[#8F98AB]">{activeGame.event}</span>
                  </>
                )}
              </div>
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
          <div className="relative mx-auto aspect-square w-full max-w-[min(620px,calc(100vh-235px))] overflow-hidden rounded-[6px] border border-white/[0.12] bg-[#15181E] shadow-[0_24px_60px_-28px_rgba(0,0,0,0.9)]">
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
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={!activeGame || stepIndex < 0}
                onClick={() => setStepIndex(-1)}
                title="Inicio (Home)"
                aria-label="Ir al inicio"
                className="flex h-9 w-9 items-center justify-center rounded-md border border-white/[0.08] bg-[#161920] text-[#C8D0DF] transition-colors hover:bg-[#20242E] disabled:opacity-35"
              >
                <ChevronsLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                disabled={!activeGame || stepIndex < 0}
                onClick={() => setStepIndex((i) => Math.max(-1, i - 1))}
                title="Jugada anterior (←)"
                aria-label="Jugada anterior"
                className="flex h-9 w-11 items-center justify-center rounded-md border border-white/[0.08] bg-[#161920] text-[#C8D0DF] transition-colors hover:bg-[#20242E] disabled:opacity-35"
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
                className="flex h-9 w-11 items-center justify-center rounded-md border border-white/[0.08] bg-[#161920] text-[#C8D0DF] transition-colors hover:bg-[#20242E] disabled:opacity-35"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
              <button
                type="button"
                disabled={!activeGame || stepIndex >= (activeGame?.moves.length ?? 0) - 1}
                onClick={() => activeGame && setStepIndex(activeGame.moves.length - 1)}
                title="Final de la partida (End)"
                aria-label="Ir al final"
                className="flex h-9 w-9 items-center justify-center rounded-md border border-white/[0.08] bg-[#161920] text-[#C8D0DF] transition-colors hover:bg-[#20242E] disabled:opacity-35"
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
                className="flex h-9 w-9 items-center justify-center rounded-md border border-white/[0.08] bg-[#161920] text-[#9BA3B4] transition-colors hover:bg-[#20242E] hover:text-[#ECEEF2]"
              >
                <FlipVertical2 className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => void handleCopyFen()}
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
                href={lichessUrl}
                target="_blank"
                rel="noopener noreferrer"
                title="Abrir esta posición en el análisis de Lichess"
                className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-md border border-white/[0.08] bg-[#161920] px-2.5 text-[12px] font-medium text-[#9BA3B4] transition-colors hover:border-[#C9A462]/45 hover:bg-[#20242E] hover:text-[#ECEEF2]"
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">Abrir en Lichess</span>
              </a>
            </div>
          </div>
        </div>
      </section>

      {/* Right Panel: Repertoire Comparison Summary + Move List */}
      <aside className="flex min-h-0 flex-col border-t border-white/[0.08] bg-[#15181E] lg:border-t-0 lg:border-l">
        {/* Repertoire Comparison Summary */}
        <div className="study-scroll max-h-[54%] overflow-y-auto border-b border-white/[0.08] p-4">
          <div className="flex items-center gap-2 text-[#C9A462]">
            <BookOpen className="h-4 w-4 shrink-0" aria-hidden="true" />
            <h2 className="text-[12px] font-semibold uppercase tracking-[0.08em]">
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

              {/* Jump straight to Estudio at the matched chapter/variation */}
              {activeComparison.lastMatchedEntry && (
                <button
                  type="button"
                  onClick={() =>
                    onOpenRepertoirePosition(
                      activeComparison.lastMatchedEntry!.line,
                      activeComparison.lastMatchedEntry!.node
                    )
                  }
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-[#C9A462] px-3 py-2 text-[12.5px] font-semibold text-[#111419] transition-colors hover:bg-[#D7B577]"
                >
                  <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
                  Ir a esta posición en el repertorio
                </button>
              )}

              {/* Chapter comments at the last matched position */}
              {activeComparison.lastMatchedComments.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#9BA3B4]">
                    Comentarios del capítulo
                  </span>
                  {activeComparison.lastMatchedComments.slice(0, 4).map((c, idx) => (
                    <div
                      key={idx}
                      className="rounded-md border border-white/[0.08] bg-[#1A1E26] px-3 py-2 text-[12px] leading-relaxed text-[#D8DEE9]"
                    >
                      <p className="mb-1 text-[10.5px] font-medium text-[#C9A462]">
                        {c.sourceLabel} · {c.chapterLabel}
                        {c.pageLabel ? ` · ${c.pageLabel}` : ''}
                      </p>
                      <p className="whitespace-pre-wrap">{c.text}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Clickable Move List with Repertoire & Deviation highlighting */}
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-center justify-between border-b border-white/[0.06] px-4 py-2.5">
            <h2 className="text-[12px] font-semibold uppercase tracking-[0.08em] text-[#9BA3B4]">
              Jugadas
            </h2>
            <div className="flex items-center gap-2 text-[10.5px]">
              <span className="inline-flex items-center gap-1 text-[#8ED0AC]">
                <span className="h-2 w-2 rounded-full bg-[#5FB88A]" aria-hidden="true" />
                Libro
              </span>
              <span className="inline-flex items-center gap-1 text-[#F29AA1]">
                <span className="h-2 w-2 rounded-full bg-[#E06C75]" aria-hidden="true" />
                Desv.
              </span>
            </div>
          </div>

          <div className="study-scroll flex-1 overflow-y-auto px-2 py-2">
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
                      const isDeviation =
                        activeComparison?.firstDeviation?.plyIndex === m.plyIndex;

                      return (
                        <button
                          key={m.plyIndex}
                          ref={isActive ? activeMoveRef : undefined}
                          type="button"
                          onClick={() => setStepIndex(m.plyIndex)}
                          className={`flex items-center justify-between rounded px-2 py-1 text-left transition-colors ${
                            isActive
                              ? 'bg-[#C9A462]/28 font-semibold text-[#F4EBD7] ring-1 ring-[#C9A462]/60'
                              : isDeviation
                                ? 'bg-[#E06C75]/16 text-[#F29AA1] hover:bg-[#E06C75]/24'
                                : isInBook
                                  ? 'bg-[#5FB88A]/10 text-[#9ED8B9] hover:bg-[#5FB88A]/18'
                                  : 'text-[#C8D0DF] hover:bg-white/[0.05]'
                          }`}
                        >
                          <span>{m.san}</span>
                          {isDeviation && (
                            <span className="ml-1 rounded border border-[#E06C75]/45 bg-[#E06C75]/20 px-1 text-[9.5px] font-semibold text-[#F29AA1]">
                              Desv.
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
