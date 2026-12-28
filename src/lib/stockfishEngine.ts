import { Chess } from 'chess.js';

export type DifficultyId = 'beginner' | 'club' | 'strong' | 'max';

export interface DifficultyPreset {
  id: DifficultyId;
  label: string;
  description: string;
  skillLevel: number;
  depth: number;
  movetimeMs: number;
}

export const DIFFICULTY_PRESETS: DifficultyPreset[] = [
  {
    id: 'beginner',
    label: 'Principiante',
    description: 'Nivel 1 · prof. 4',
    skillLevel: 1,
    depth: 4,
    movetimeMs: 250,
  },
  {
    id: 'club',
    label: 'Club',
    description: 'Nivel 6 · prof. 8',
    skillLevel: 6,
    depth: 8,
    movetimeMs: 500,
  },
  {
    id: 'strong',
    label: 'Fuerte',
    description: 'Nivel 13 · prof. 12',
    skillLevel: 13,
    depth: 12,
    movetimeMs: 800,
  },
  {
    id: 'max',
    label: 'Máximo',
    description: 'Nivel 20 · prof. 15',
    skillLevel: 20,
    depth: 15,
    movetimeMs: 1200,
  },
];

export const ANALYSIS_DEPTH = 10;
export const ANALYSIS_MOVETIME_MS = 380;
export const MATE_BASE_CP = 10000;

export type MistakeClassification = 'inaccuracy' | 'mistake' | 'blunder';

export interface EngineEvalResult {
  bestMove: string | null;
  /** Centipawn score from the side-to-move perspective */
  scoreCp: number | null;
  /** Mate in N moves from the side-to-move perspective (negative if getting mated) */
  scoreMate: number | null;
  pv: string[];
}

export interface PlayedMoveRecord {
  plyIndex: number; // 0-based index in game history
  moveNumber: number;
  turn: 'w' | 'b';
  san: string;
  uci: string;
  from: string;
  to: string;
  promotion?: string;
  fenBefore: string;
  fenAfter: string;
}

export interface AnalyzedMistake {
  id: string;
  plyIndex: number;
  moveNumber: number;
  turn: 'w' | 'b';
  fenBefore: string;
  playedSan: string;
  playedUci: string;
  playedFrom: string;
  playedTo: string;
  bestSan: string;
  bestUci: string;
  bestFrom: string;
  bestTo: string;
  classification: MistakeClassification;
  cpLoss: number;
  /** Eval from White's perspective before the move */
  evalBeforeWhiteCp: number;
  /** Eval from White's perspective after the move */
  evalAfterWhiteCp: number;
  evalBeforeLabel: string;
  evalAfterLabel: string;
}

export interface GameAnalysisSummary {
  mistakes: AnalyzedMistake[];
  inaccuraciesCount: number;
  mistakesCount: number;
  blundersCount: number;
  averageCpLoss: number;
  totalUserMoves: number;
  /** Final White-perspective cp eval for each ply (index 0 = start fen, index i+1 = after move i) */
  evalHistoryWhiteCp: number[];
}

const WORKER_SCRIPT_URL = '/stockfish/stockfish-19-lite-single.js';

export function sideEvalToWhiteCp(
  evalResult: Pick<EngineEvalResult, 'scoreCp' | 'scoreMate'>,
  turn: 'w' | 'b'
): number {
  let sideCp = 0;
  if (evalResult.scoreMate !== null) {
    const absMate = Math.min(99, Math.abs(evalResult.scoreMate));
    const magnitude = MATE_BASE_CP - absMate * 10;
    sideCp = evalResult.scoreMate >= 0 ? magnitude : -magnitude;
  } else if (evalResult.scoreCp !== null) {
    sideCp = evalResult.scoreCp;
  }
  return turn === 'w' ? sideCp : -sideCp;
}

export function formatWhiteEvalLabel(whiteCp: number): string {
  const abs = Math.abs(whiteCp);
  if (abs >= MATE_BASE_CP - 1000) {
    const pliesLeft = Math.max(1, Math.round((MATE_BASE_CP - abs) / 10));
    return whiteCp >= 0 ? `#${pliesLeft}` : `-#${pliesLeft}`;
  }
  const pawns = whiteCp / 100;
  const formatted = pawns.toFixed(2);
  return pawns >= 0 ? `+${formatted}` : formatted;
}

export function classifyCpLoss(cpLoss: number): MistakeClassification | null {
  if (cpLoss >= 200) return 'blunder';
  if (cpLoss >= 100) return 'mistake';
  if (cpLoss >= 50) return 'inaccuracy';
  return null;
}

export function uciToSan(
  fen: string,
  uci: string
): { san: string; from: string; to: string } | null {
  if (!uci || uci.length < 4 || uci === '(none)') return null;
  const from = uci.slice(0, 2);
  const to = uci.slice(2, 4);
  const promotion = uci.length > 4 ? (uci[4] as 'q' | 'r' | 'b' | 'n') : undefined;
  try {
    const chess = new Chess(fen);
    const move = chess.move({ from, to, promotion });
    if (!move) return null;
    return { san: move.san, from: move.from, to: move.to };
  } catch {
    return null;
  }
}

function getTerminalEval(fen: string): EngineEvalResult | null {
  try {
    const chess = new Chess(fen);
    if (chess.isCheckmate()) {
      return { bestMove: null, scoreCp: null, scoreMate: -1, pv: [] };
    }
    if (
      chess.isStalemate() ||
      chess.isDraw() ||
      chess.isThreefoldRepetition() ||
      chess.isInsufficientMaterial()
    ) {
      return { bestMove: null, scoreCp: 0, scoreMate: null, pv: [] };
    }
  } catch {
    return null;
  }
  return null;
}

function parseInfoScore(line: string): { scoreCp: number | null; scoreMate: number | null; pv: string[] } | null {
  if (!line.startsWith('info ')) return null;
  // Ignore upperbound/lowerbound aspiration-window lines when a real score exists
  if (/\b(upperbound|lowerbound)\b/.test(line)) return null;

  let scoreCp: number | null = null;
  let scoreMate: number | null = null;

  const mateMatch = line.match(/\bscore mate (-?\d+)/);
  if (mateMatch) {
    scoreMate = Number.parseInt(mateMatch[1], 10);
  } else {
    const cpMatch = line.match(/\bscore cp (-?\d+)/);
    if (cpMatch) {
      scoreCp = Number.parseInt(cpMatch[1], 10);
    }
  }

  if (scoreCp === null && scoreMate === null) return null;

  const pvMatch = line.match(/\bpv (.+)$/);
  const pv = pvMatch ? pvMatch[1].trim().split(/\s+/) : [];
  return { scoreCp, scoreMate, pv };
}

export class StockfishWorkerController {
  private worker: Worker | null = null;
  private readyPromise: Promise<void> | null = null;
  private listeners = new Set<(line: string) => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private currentSkillLevel: number | null = null;
  private disposed = false;

  async init(): Promise<void> {
    if (this.disposed) {
      throw new Error('El motor Stockfish fue cerrado.');
    }
    if (this.readyPromise) return this.readyPromise;

    this.readyPromise = new Promise<void>((resolve, reject) => {
      try {
        const worker = new Worker(WORKER_SCRIPT_URL);
        this.worker = worker;

        let uciOk = false;
        const onMessage = (event: MessageEvent) => {
          const text = typeof event.data === 'string' ? event.data : String(event.data ?? '');
          const lines = text.split(/\r?\n/);
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) continue;
            if (!uciOk && line === 'uciok') {
              uciOk = true;
              worker.postMessage('isready');
            } else if (uciOk && line === 'readyok') {
              this.currentSkillLevel = 20;
              resolve();
            }
            for (const listener of this.listeners) {
              listener(line);
            }
          }
        };

        const onError = (err: ErrorEvent) => {
          reject(new Error(err.message || 'No se pudo cargar Stockfish WASM en el navegador.'));
        };

        worker.addEventListener('message', onMessage);
        worker.addEventListener('error', onError, { once: true });
        worker.postMessage('uci');
      } catch (err) {
        reject(
          err instanceof Error
            ? err
            : new Error('El navegador no pudo iniciar el Web Worker de Stockfish.')
        );
      }
    });

    return this.readyPromise;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private waitForLine(
    predicate: (line: string) => boolean,
    timeoutMs: number,
    onLine?: (line: string) => void
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      if (this.disposed || !this.worker) {
        reject(new Error('Motor cerrado.'));
        return;
      }

      const timer = window.setTimeout(() => {
        this.listeners.delete(handler);
        reject(new Error('Tiempo de espera agotado al consultar Stockfish.'));
      }, timeoutMs);

      const handler = (line: string) => {
        if (onLine) onLine(line);
        if (predicate(line)) {
          window.clearTimeout(timer);
          this.listeners.delete(handler);
          resolve(line);
        }
      };

      this.listeners.add(handler);
    });
  }

  private async applySkillLevelLocked(level: number): Promise<void> {
    const clamped = Math.max(0, Math.min(20, Math.round(level)));
    if (!this.worker || this.currentSkillLevel === clamped) return;
    const waitReady = this.waitForLine((l) => l === 'readyok', 5000);
    this.worker.postMessage(`setoption name Skill Level value ${clamped}`);
    this.worker.postMessage('isready');
    await waitReady;
    this.currentSkillLevel = clamped;
  }

  stop(): void {
    if (this.worker && !this.disposed) {
      this.worker.postMessage('stop');
    }
  }

  async searchFen(
    fen: string,
    options: { skillLevel?: number; depth?: number; movetimeMs?: number } = {}
  ): Promise<EngineEvalResult> {
    const terminal = getTerminalEval(fen);
    if (terminal) return terminal;

    await this.init();

    return this.enqueue(async () => {
      if (this.disposed || !this.worker) {
        throw new Error('Motor Stockfish no disponible.');
      }
      const skillLevel = options.skillLevel ?? 20;
      const depth = options.depth ?? 10;
      const movetimeMs = options.movetimeMs ?? 500;

      await this.applySkillLevelLocked(skillLevel);

      let latestScoreCp: number | null = 0;
      let latestScoreMate: number | null = null;
      let latestPv: string[] = [];

      const bestMovePromise = this.waitForLine(
        (line) => line.startsWith('bestmove '),
        Math.max(10_000, movetimeMs + 8_000),
        (line) => {
          const parsed = parseInfoScore(line);
          if (parsed) {
            latestScoreCp = parsed.scoreCp;
            latestScoreMate = parsed.scoreMate;
            latestPv = parsed.pv;
          }
        }
      );

      this.worker.postMessage(`position fen ${fen}`);
      this.worker.postMessage(`go depth ${depth} movetime ${movetimeMs}`);

      const bestMoveLine = await bestMovePromise;
      const parts = bestMoveLine.split(/\s+/);
      const rawBest = parts[1] ?? null;
      const bestMove = rawBest && rawBest !== '(none)' ? rawBest : null;

      return {
        bestMove,
        scoreCp: latestScoreCp,
        scoreMate: latestScoreMate,
        pv: latestPv,
      };
    });
  }

  async resetGame(): Promise<void> {
    await this.init();
    return this.enqueue(async () => {
      if (this.disposed || !this.worker) return;
      this.worker.postMessage('stop');
      const waitReady = this.waitForLine((l) => l === 'readyok', 5000);
      this.worker.postMessage('ucinewgame');
      this.worker.postMessage('isready');
      await waitReady;
    });
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    if (this.worker) {
      try {
        this.worker.postMessage('quit');
      } catch {
        // Ignore
      }
      this.worker.terminate();
      this.worker = null;
    }
    this.readyPromise = null;
  }
}

export async function analyzeGameMoves(params: {
  engine: StockfishWorkerController;
  moves: PlayedMoveRecord[];
  userColor: 'w' | 'b';
  onProgress?: (completedPositions: number, totalPositions: number) => void;
  isCancelled?: () => boolean;
}): Promise<GameAnalysisSummary | null> {
  const { engine, moves, userColor, onProgress, isCancelled } = params;
  if (moves.length === 0) {
    return {
      mistakes: [],
      inaccuraciesCount: 0,
      mistakesCount: 0,
      blundersCount: 0,
      averageCpLoss: 0,
      totalUserMoves: 0,
      evalHistoryWhiteCp: [],
    };
  }

  const evalCache = new Map<string, EngineEvalResult>();
  const fensToEvaluate: Array<{ fen: string; turn: 'w' | 'b' }> = [
    { fen: moves[0].fenBefore, turn: moves[0].turn },
    ...moves.map((m) => {
      const nextTurn: 'w' | 'b' = m.turn === 'w' ? 'b' : 'w';
      return { fen: m.fenAfter, turn: nextTurn };
    }),
  ];

  const totalPositions = fensToEvaluate.length;
  onProgress?.(0, totalPositions);

  const evalHistoryWhiteCp: number[] = [];

  for (let i = 0; i < totalPositions; i++) {
    if (isCancelled?.()) return null;
    const { fen, turn } = fensToEvaluate[i];
    let result = evalCache.get(fen);
    if (!result) {
      result = await engine.searchFen(fen, {
        skillLevel: 20,
        depth: ANALYSIS_DEPTH,
        movetimeMs: ANALYSIS_MOVETIME_MS,
      });
      if (isCancelled?.()) return null;
      evalCache.set(fen, result);
    }
    evalHistoryWhiteCp.push(sideEvalToWhiteCp(result, turn));
    onProgress?.(i + 1, totalPositions);
  }

  const mistakes: AnalyzedMistake[] = [];
  let inaccuraciesCount = 0;
  let mistakesCount = 0;
  let blundersCount = 0;
  let totalCpLoss = 0;
  let totalUserMoves = 0;

  for (let i = 0; i < moves.length; i++) {
    const move = moves[i];
    if (move.turn !== userColor) continue;
    totalUserMoves++;

    const evalBeforeObj = evalCache.get(move.fenBefore);
    const evalBeforeWhiteCp = evalHistoryWhiteCp[i];
    const evalAfterWhiteCp = evalHistoryWhiteCp[i + 1];

    const bestUci = evalBeforeObj?.bestMove ?? '';
    const isBestMovePlayed =
      Boolean(bestUci) && bestUci.slice(0, 5) === move.uci.slice(0, 5);

    const beforePlayerCp = userColor === 'w' ? evalBeforeWhiteCp : -evalBeforeWhiteCp;
    const afterPlayerCp = userColor === 'w' ? evalAfterWhiteCp : -evalAfterWhiteCp;
    const cpLoss = isBestMovePlayed
      ? 0
      : Math.max(0, Math.round(beforePlayerCp - afterPlayerCp));

    totalCpLoss += cpLoss;

    const classification = classifyCpLoss(cpLoss);
    if (!classification || !bestUci) continue;

    const bestParsed = uciToSan(move.fenBefore, bestUci);
    if (!bestParsed) continue;

    if (classification === 'inaccuracy') inaccuraciesCount++;
    else if (classification === 'mistake') mistakesCount++;
    else if (classification === 'blunder') blundersCount++;

    mistakes.push({
      id: `m-${move.plyIndex}-${move.uci}`,
      plyIndex: move.plyIndex,
      moveNumber: move.moveNumber,
      turn: move.turn,
      fenBefore: move.fenBefore,
      playedSan: move.san,
      playedUci: move.uci,
      playedFrom: move.from,
      playedTo: move.to,
      bestSan: bestParsed.san,
      bestUci,
      bestFrom: bestParsed.from,
      bestTo: bestParsed.to,
      classification,
      cpLoss,
      evalBeforeWhiteCp,
      evalAfterWhiteCp,
      evalBeforeLabel: formatWhiteEvalLabel(evalBeforeWhiteCp),
      evalAfterLabel: formatWhiteEvalLabel(evalAfterWhiteCp),
    });
  }

  return {
    mistakes,
    inaccuraciesCount,
    mistakesCount,
    blundersCount,
    averageCpLoss: totalUserMoves > 0 ? Math.round(totalCpLoss / totalUserMoves) : 0,
    totalUserMoves,
    evalHistoryWhiteCp,
  };
}
