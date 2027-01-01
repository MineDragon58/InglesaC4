import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess, type Square } from 'chess.js';
import { Chessboard, type PieceDropHandlerArgs, type SquareHandlerArgs } from 'react-chessboard';
import {
  AlertCircle,
  AlertTriangle,
  Ban,
  BarChart3,
  BookOpen,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Dumbbell,
  Eye,
  EyeOff,
  Lightbulb,
  Play,
  RotateCcw,
  Shuffle,
  SlidersHorizontal,
  Star,
  Target,
  X,
  Zap,
} from 'lucide-react';
import type {
  BoardThemeId,
  BookSource,
  ChapterRecord,
  ChapterWaveState,
  ImportedLine,
  LineStudyMeta,
  MasteryStatus,
  MyGameRecord,
  Sm2Grade,
  Sm2Record,
  TrainingProgressEntry,
  VariationNode,
} from '../types/database';
import { getLegalPromotion, getTurnFromFen, normalizeFen } from '../lib/chessUtils';
import type { DatabaseIndex } from '../lib/databaseIndex';
import { getNodeVariations } from '../lib/chapterTreeMerger';
import { findNodePathInLine } from '../lib/pgnParser';
import { buildSearchIndex } from '../lib/searchIndex';
import {
  DEFAULT_MAX_TRAINING_MOVES,
  DEFAULT_NEW_PER_DAY,
  DEFAULT_REVIEWS_PER_DAY,
  applySm2Grade,
  buildSm2PositionCards,
  buildWeakPointsList,
  computeAutomaticSm2Grade,
  createInitialSm2Record,
  formatDueShortBadge,
  formatNextReviewLabel,
  getLocalDateKey,
  getMovePly,
  makePositionSm2Key,
  type Sm2DailyUsage,
  type Sm2PositionCardItem,
  type WeakPointItem,
} from '../lib/sm2';
import {
  BOARD_THEMES,
  MASTERY_OPTIONS,
  buildCompactBreadcrumb,
  getMasteryMeta,
  rankLinesForReview,
} from '../lib/studyHelpers';

export interface TrainLaunchTarget {
  lineId: string;
  startNodeId: string | null;
  side?: 'w' | 'b';
}

interface TrainViewProps {
  sources: BookSource[];
  chapters: ChapterRecord[];
  lines: ImportedLine[];
  trainingProgress: Record<string, TrainingProgressEntry>;
  sm2Records: Record<string, Sm2Record>;
  chapterTrainingStates?: Record<string, ChapterWaveState>;
  myGames: MyGameRecord[];
  repertoireIndex: DatabaseIndex;
  lineMeta?: Record<string, LineStudyMeta>;
  boardTheme?: BoardThemeId;
  launchTarget: TrainLaunchTarget | null;
  onClearLaunchTarget: () => void;
  onUpdateLineStudyMeta?: (lineId: string, patch: Partial<LineStudyMeta>) => void;
  onUpdateChapterWaveState?: (chapterKey: string, state: ChapterWaveState) => void;
  onRecordProgress: (entry: {
    lineId: string;
    side: 'w' | 'b';
    accuracy: number;
    practicedAt: string;
  }) => void;
  onSaveSm2Record: (record: Sm2Record) => void;
  onOpenInStudy?: (line: ImportedLine, targetNode: VariationNode | null) => void;
  onGoToLibrary: () => void;
}

type TrainPracticeMode = 'normal' | 'sm2' | 'weak';
type TrainSm2SessionMode = 'full_line' | 'position';

type FeedbackKind = 'correct' | 'subvariation' | 'wrong' | 'hint' | 'revealed' | 'opponent' | 'start';

interface SessionFeedback {
  kind: FeedbackKind;
  title: string;
  detail?: string;
  comments?: string[];
}

interface PendingPromotion {
  from: string;
  to: string;
}

interface EvaluatedPositionEntry {
  normFen: string;
  grade: Sm2Grade;
  movePly: number;
  san: string;
  lineId: string;
  hadWrongAttempt: boolean;
  hadHint: boolean;
}

const MAX_BRANCHES_PER_LINE = 5000;
const TRAIN_MAX_MOVES_STORAGE_KEY = 'english_opening_train_max_moves_v1';
const TRAIN_DAILY_CAPS_STORAGE_KEY = 'english_opening_train_daily_caps_v1';
const TRAIN_DAILY_USAGE_STORAGE_KEY = 'english_opening_train_daily_usage_v1';
const TRAIN_SM2_SESSION_MODE_KEY = 'english_opening_train_sm2_session_mode_v1';
const TRAIN_HIDDEN_BRANCHES_STORAGE_KEY = 'english_opening_train_hidden_branches_v1';

const MAX_MOVES_OPTIONS: Array<{ value: number; shortLabel: string; label: string }> = [
  { value: 8, shortLabel: '8', label: '8 jugadas (16 plies)' },
  { value: 10, shortLabel: '10', label: '10 jugadas (20 plies)' },
  { value: 12, shortLabel: '12', label: '12 jugadas (24 plies)' },
  { value: 15, shortLabel: '15', label: '15 jugadas (30 plies)' },
  { value: 0, shortLabel: 'Completa', label: 'Completa (sin límite)' },
];

const ALLOWED_MAX_TRAINING_MOVES = new Set(MAX_MOVES_OPTIONS.map((opt) => opt.value));

const WAVE_STATE_OPTIONS: Array<{ id: ChapterWaveState; label: string; activeCls: string }> = [
  {
    id: 'active',
    label: 'Activo',
    activeCls: 'border-[#5FB88A]/50 bg-[#5FB88A]/18 text-[#A9DFC1]',
  },
  {
    id: 'maintenance',
    label: 'Manten.',
    activeCls: 'border-[#C9A462]/55 bg-[#C9A462]/18 text-[#F4EBD7]',
  },
  {
    id: 'paused',
    label: 'Pausa',
    activeCls: 'border-white/[0.22] bg-white/[0.1] text-[#C8D0DF]',
  },
];

function loadSavedMaxTrainingMoves(): number {
  try {
    const raw = window.localStorage.getItem(TRAIN_MAX_MOVES_STORAGE_KEY);
    if (raw === null) return DEFAULT_MAX_TRAINING_MOVES;
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && ALLOWED_MAX_TRAINING_MOVES.has(parsed)) return parsed;
  } catch {
    // ignore storage errors
  }
  return DEFAULT_MAX_TRAINING_MOVES;
}

function loadSavedDailyCaps(): { newPerDay: number; reviewsPerDay: number } {
  try {
    const raw = window.localStorage.getItem(TRAIN_DAILY_CAPS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { newPerDay?: unknown; reviewsPerDay?: unknown };
      const newPerDay =
        typeof parsed.newPerDay === 'number' && Number.isFinite(parsed.newPerDay)
          ? Math.max(0, Math.min(20, Math.round(parsed.newPerDay)))
          : DEFAULT_NEW_PER_DAY;
      const reviewsPerDay =
        typeof parsed.reviewsPerDay === 'number' && Number.isFinite(parsed.reviewsPerDay)
          ? Math.max(5, Math.min(100, Math.round(parsed.reviewsPerDay)))
          : DEFAULT_REVIEWS_PER_DAY;
      return { newPerDay, reviewsPerDay };
    }
  } catch {
    // ignore storage errors
  }
  return { newPerDay: DEFAULT_NEW_PER_DAY, reviewsPerDay: DEFAULT_REVIEWS_PER_DAY };
}

function loadTodayUsage(): Sm2DailyUsage {
  const today = getLocalDateKey();
  try {
    const raw = window.localStorage.getItem(TRAIN_DAILY_USAGE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Sm2DailyUsage>;
      if (parsed.date === today) {
        return {
          date: today,
          newDone: typeof parsed.newDone === 'number' ? Math.max(0, Math.floor(parsed.newDone)) : 0,
          reviewsDone:
            typeof parsed.reviewsDone === 'number' ? Math.max(0, Math.floor(parsed.reviewsDone)) : 0,
        };
      }
    }
  } catch {
    // ignore storage errors
  }
  return { date: today, newDone: 0, reviewsDone: 0 };
}

function loadSavedSm2SessionMode(): TrainSm2SessionMode {
  try {
    const raw = window.localStorage.getItem(TRAIN_SM2_SESSION_MODE_KEY);
    if (raw === 'position' || raw === 'full_line') return raw;
  } catch {
    // ignore storage errors
  }
  return 'full_line';
}

type HiddenBranchesByChapter = Record<string, string[]>;

function loadHiddenBranches(): HiddenBranchesByChapter {
  try {
    const raw = window.localStorage.getItem(TRAIN_HIDDEN_BRANCHES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: HiddenBranchesByChapter = {};
    for (const [chapterKey, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(value)) continue;
      const validIds = Array.from(
        new Set(value.filter((item): item is string => typeof item === 'string' && item.length > 0))
      );
      if (validIds.length > 0) {
        result[chapterKey] = validIds;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function saveHiddenBranches(data: HiddenBranchesByChapter): void {
  try {
    window.localStorage.setItem(TRAIN_HIDDEN_BRANCHES_STORAGE_KEY, JSON.stringify(data));
  } catch {
    // ignore storage errors
  }
}

function findNodePathByFenAfter(
  line: ImportedLine,
  targetNormFen: string
): VariationNode[] | null {
  const queue: Array<{ node: VariationNode; path: VariationNode[] }> = line.rootNodes.map(
    (node) => ({ node, path: [node] })
  );
  let cursor = 0;
  while (cursor < queue.length) {
    const { node, path } = queue[cursor++];
    if (normalizeFen(node.fullFenAfter) === targetNormFen) {
      return path;
    }
    for (const child of getNextChildren(node)) {
      queue.push({ node: child, path: [...path, child] });
    }
  }
  return null;
}

/**
 * Reconstructs the complete branch from move 1 (line start) passing through `startNode`
 * (the node immediately before the target SM-2 card's move) and continuing to the end of
 * the variation, capped at `maxPly` (default 30 plies = 15 full moves).
 */
export function buildFullLineBranchForCard(
  line: ImportedLine,
  startNode: VariationNode | null,
  maxPly: number | null,
  expectedSans?: string[]
): { branchNodes: VariationNode[]; targetMoveIndex: number } {
  let prefix: VariationNode[] = [];
  if (startNode) {
    const byId = findNodePathInLine(line, startNode.id);
    if (byId && byId.length > 0) {
      prefix = byId;
    } else if (startNode.fullFenAfter) {
      const byFen = findNodePathByFenAfter(line, normalizeFen(startNode.fullFenAfter));
      if (byFen && byFen.length > 0) {
        prefix = byFen;
      }
    }
  }

  const branchNodes: VariationNode[] = [...prefix];
  const targetMoveIndex = prefix.length;

  let nextCandidates: VariationNode[] =
    prefix.length > 0 ? getNextChildren(prefix[prefix.length - 1]) : line.rootNodes;

  // At the exact target move, prefer a child matching expectedSans if provided
  let curr: VariationNode | undefined;
  if (expectedSans && expectedSans.length > 0 && nextCandidates.length > 1) {
    curr = nextCandidates.find((c) => expectedSans.includes(c.san)) ?? nextCandidates[0];
  } else {
    curr = nextCandidates[0];
  }

  while (curr) {
    if (maxPly !== null && getMovePly(curr) > maxPly) break;
    branchNodes.push(curr);
    curr = curr.children[0];
  }

  return { branchNodes, targetMoveIndex };
}

interface VariationBranch {
  key: string;
  chapterKey: string;
  line: ImportedLine;
  nodes: VariationNode[];
  sourceKeys?: string[];
  mergedCount?: number;
}

function buildDeterministicBranchKey(lineId: string, path: VariationNode[]): string {
  // Deterministic ID based strictly on lineId + exact UCI move sequence (never array indices)
  return `${lineId}::${path.map((n) => n.uci).join(' ')}`;
}

function clipNodesToMaxPly(
  nodes: VariationNode[],
  maxPlies: number | null
): VariationNode[] {
  if (maxPlies === null) return nodes;
  return nodes.filter((n) => getMovePly(n) <= maxPlies);
}

function buildSanSequenceKey(nodes: VariationNode[]): string {
  return nodes
    .map((n) => `${n.moveNumber}${n.turn === 'w' ? '.' : '...'} ${n.san}`)
    .join(' ');
}

function buildDepthBranchKey(maxMoves: number, nodes: VariationNode[]): string {
  const prefix = maxMoves > 0 ? `d${maxMoves}` : 'full';
  return `${prefix}::${buildSanSequenceKey(nodes)}`;
}

function deduplicateBranchesByDepth(
  branches: VariationBranch[],
  maxMoves: number
): VariationBranch[] {
  const maxPlies = maxMoves > 0 ? maxMoves * 2 : null;
  const byKey = new Map<string, VariationBranch>();
  for (const branch of branches) {
    const clippedNodes = clipNodesToMaxPly(branch.nodes, maxPlies);
    if (clippedNodes.length === 0) continue;
    const dedupKey = buildDepthBranchKey(maxMoves, clippedNodes);
    const existing = byKey.get(dedupKey);
    if (existing) {
      existing.mergedCount = (existing.mergedCount ?? 1) + 1;
      if (!existing.sourceKeys) existing.sourceKeys = [];
      existing.sourceKeys.push(branch.key);
    } else {
      byKey.set(dedupKey, {
        key: dedupKey,
        chapterKey: branch.chapterKey,
        line: branch.line,
        nodes: clippedNodes,
        sourceKeys: [branch.key],
        mergedCount: 1,
      });
    }
  }
  return Array.from(byKey.values());
}

function formatBranchCompactPreview(nodes: VariationNode[], maxFullMoves = 6): string {
  if (nodes.length === 0) return 'Sin jugadas';
  const maxPlies = Math.min(nodes.length, maxFullMoves * 2);
  const parts: string[] = [];
  for (let i = 0; i < maxPlies; i++) {
    const n = nodes[i];
    if (n.turn === 'w') {
      parts.push(`${n.moveNumber}. ${n.san}`);
    } else if (i === 0) {
      parts.push(`${n.moveNumber}... ${n.san}`);
    } else {
      parts.push(n.san);
    }
  }
  if (nodes.length > maxPlies) {
    const last = nodes[nodes.length - 1];
    parts.push(`… ${formatMoveNumberPrefix(last)} (${Math.ceil(nodes.length / 2)} jug.)`);
  }
  return parts.join(' ');
}

function getNextChildren(node: VariationNode): VariationNode[] {
  const out: VariationNode[] = [];
  const seen = new Set<string>();
  const add = (candidate: VariationNode | undefined) => {
    if (!candidate || seen.has(candidate.id)) return;
    seen.add(candidate.id);
    out.push(candidate);
  };
  for (const child of node.children ?? []) {
    add(child);
  }
  for (const alt of getNodeVariations(node)) {
    add(alt);
  }
  return out;
}

/**
 * Collects root-to-leaf variation paths across a line's tree using BFS so
 * shallow sibling subvariations (e.g. ...a5) are never starved or truncated
 * behind a single deep mainline subtree.
 */
function collectVariationBranches(line: ImportedLine, chapterKey: string): VariationBranch[] {
  const branches: VariationBranch[] = [];
  const seenKeys = new Set<string>();
  const queue: Array<{ node: VariationNode; path: VariationNode[] }> = [];

  for (const root of line.rootNodes) {
    queue.push({ node: root, path: [] });
  }

  let cursor = 0;
  while (cursor < queue.length && branches.length < MAX_BRANCHES_PER_LINE) {
    const { node, path } = queue[cursor++];
    const nextPath = [...path, node];
    const children = getNextChildren(node);
    if (children.length === 0) {
      const key = buildDeterministicBranchKey(line.id, nextPath);
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        branches.push({ key, chapterKey, line, nodes: nextPath });
      }
    } else {
      for (const child of children) {
        queue.push({ node: child, path: nextPath });
      }
    }
  }

  return branches;
}

/**
 * Unbiased Fisher-Yates shuffle returning a new array copy.
 */
function shuffleFisherYates<T>(items: T[]): T[] {
  const arr = items.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Picks an unseen branch with equal weight at every fork (prioritizing sibling
 * moves that have been practiced the fewest times so far). This prevents a
 * branch with 30 deep sub-lines from drowning out a 1-line subvariation like a5.
 */
function pickBalancedBranch(
  candidates: VariationBranch[],
  moveCounts: Map<string, number>
): VariationBranch {
  if (candidates.length <= 1) return candidates[0];
  let pool = candidates;
  let ply = 0;

  while (pool.length > 1) {
    const byMove = new Map<string, VariationBranch[]>();
    for (const b of pool) {
      const node = b.nodes[ply];
      if (!node) continue;
      const moveKey = `${b.line.id}:${node.parentId ?? 'root'}:${node.uci}`;
      const bucket = byMove.get(moveKey);
      if (bucket) bucket.push(b);
      else byMove.set(moveKey, [b]);
    }

    if (byMove.size === 0) break;

    if (byMove.size === 1) {
      ply++;
      continue;
    }

    // Choose among distinct sibling moves with the lowest pick count so far
    let minCount = Infinity;
    for (const key of byMove.keys()) {
      const c = moveCounts.get(key) ?? 0;
      if (c < minCount) minCount = c;
    }
    const tiedKeys = Array.from(byMove.keys()).filter(
      (k) => (moveCounts.get(k) ?? 0) === minCount
    );
    const chosenKey = tiedKeys[Math.floor(Math.random() * tiedKeys.length)];
    pool = byMove.get(chosenKey) ?? pool;
    ply++;
  }

  return pool[Math.floor(Math.random() * pool.length)] ?? candidates[0];
}

/**
 * Finds the shallowest ply where branches in `pool` diverge (either by different
 * lineId or different move UCI) so we can identify root branch families reliably
 * even inside a single chapter sharing the same opening sequence.
 */
function findFirstDivergingPly(pool: VariationBranch[]): number {
  if (pool.length <= 1) return 0;
  const maxLen = pool.reduce((m, b) => Math.max(m, b.nodes.length), 0);
  for (let ply = 0; ply < maxLen; ply++) {
    const distinct = new Set<string>();
    for (const b of pool) {
      const node = b.nodes[ply];
      distinct.add(node ? `${b.line.id}:${node.uci}` : `${b.line.id}:END`);
      if (distinct.size >= 2) return ply;
    }
  }
  return 0;
}

function getBranchFamilyKey(branch: VariationBranch, forkPly: number): string {
  const prefix = branch.nodes
    .slice(0, forkPly + 1)
    .map((n) => n.uci)
    .join(' ');
  return `${branch.line.id}::${prefix}`;
}

function recordBranchMoveCounts(
  branch: VariationBranch,
  moveCounts: Map<string, number>
): void {
  for (const node of branch.nodes) {
    const moveKey = `${branch.line.id}:${node.parentId ?? 'root'}:${node.uci}`;
    moveCounts.set(moveKey, (moveCounts.get(moveKey) ?? 0) + 1);
  }
}

const PROMOTION_LABELS: Array<{ piece: 'q' | 'r' | 'b' | 'n'; label: string }> = [
  { piece: 'q', label: 'Dama' },
  { piece: 'r', label: 'Torre' },
  { piece: 'b', label: 'Alfil' },
  { piece: 'n', label: 'Caballo' },
];

function formatMoveNumberPrefix(node: VariationNode): string {
  return node.turn === 'w' ? `${node.moveNumber}. ${node.san}` : `${node.moveNumber}... ${node.san}`;
}

function getMainlineNodes(rootNodes: VariationNode[]): VariationNode[] {
  const list: VariationNode[] = [];
  let curr = rootNodes[0];
  while (curr) {
    list.push(curr);
    curr = curr.children[0];
  }
  return list;
}

function countRemainingMainlinePlies(nodes: VariationNode[]): number {
  let count = 0;
  let curr = nodes[0];
  while (curr) {
    count++;
    curr = curr.children[0];
  }
  return count;
}

function collectNodeComments(node: VariationNode): string[] {
  return [...(node.commentBefore ?? []), ...(node.commentAfter ?? [])]
    .map((c) => c.trim())
    .filter(Boolean);
}

function formatPracticeDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('es-ES', {
      day: '2-digit',
      month: 'short',
    });
  } catch {
    return '';
  }
}

export function TrainView({
  sources,
  chapters,
  lines,
  trainingProgress,
  sm2Records,
  chapterTrainingStates = {},
  myGames,
  repertoireIndex,
  lineMeta = {},
  boardTheme = 'slate',
  launchTarget,
  onClearLaunchTarget,
  onUpdateLineStudyMeta,
  onUpdateChapterWaveState,
  onRecordProgress,
  onSaveSm2Record,
  onOpenInStudy,
  onGoToLibrary,
}: TrainViewProps) {
  const themeConfig = BOARD_THEMES[boardTheme] ?? BOARD_THEMES.slate;
  const searchIndex = useMemo(
    () => buildSearchIndex(sources, chapters, lines),
    [sources, chapters, lines]
  );

  // Ordered volume selector (Marin Vol. 1/2/3 first)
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

  // Selection controls
  const [practiceMode, setPracticeMode] = useState<TrainPracticeMode>('normal');
  const [selectedVolumeId, setSelectedVolumeId] = useState<string>('all');
  const [selectedChapterKey, setSelectedChapterKey] = useState<string>('all');
  const [selectedLineIds, setSelectedLineIds] = useState<Set<string>>(() => new Set());
  const [playerSide, setPlayerSide] = useState<'w' | 'b'>('w');
  const [startPlyOffset, setStartPlyOffset] = useState<number>(0); // 0 = move 1
  const [maxTrainingMoves, setMaxTrainingMoves] = useState<number>(loadSavedMaxTrainingMoves);
  const [dailyCaps, setDailyCaps] = useState(loadSavedDailyCaps);
  const [dailyUsage, setDailyUsage] = useState<Sm2DailyUsage>(loadTodayUsage);
  const [mainTab, setMainTab] = useState<'train' | 'progress'>('train');
  const [sm2SubTab, setSm2SubTab] = useState<'queue' | 'critical' | 'suspended'>('queue');
  const [onlyDueReviews, setOnlyDueReviews] = useState<boolean>(false);
  const [sm2ShortCap, setSm2ShortCap] = useState<number | null>(null);
  const [sm2ShortCompletedCount, setSm2ShortCompletedCount] = useState<number>(0);
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(false);
  const [sm2ManageOpen, setSm2ManageOpen] = useState<boolean>(false);
  const [historySort, setHistorySort] = useState<'recent' | 'worst'>('recent');
  const [hiddenBranchesByChapter, setHiddenBranchesByChapter] =
    useState<HiddenBranchesByChapter>(loadHiddenBranches);
  const [hiddenModalOpen, setHiddenModalOpen] = useState<boolean>(false);
  const trainSessionMode: TrainSm2SessionMode = 'full_line';

  useEffect(() => {
    saveHiddenBranches(hiddenBranchesByChapter);
  }, [hiddenBranchesByChapter]);

  useEffect(() => {
    if (!hiddenModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setHiddenModalOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hiddenModalOpen]);

  useEffect(() => {
    try {
      window.localStorage.setItem(TRAIN_MAX_MOVES_STORAGE_KEY, String(maxTrainingMoves));
    } catch {
      // ignore storage errors
    }
  }, [maxTrainingMoves]);

  useEffect(() => {
    try {
      window.localStorage.setItem(TRAIN_DAILY_CAPS_STORAGE_KEY, JSON.stringify(dailyCaps));
    } catch {
      // ignore storage errors
    }
  }, [dailyCaps]);

  useEffect(() => {
    try {
      window.localStorage.setItem(TRAIN_DAILY_USAGE_STORAGE_KEY, JSON.stringify(dailyUsage));
    } catch {
      // ignore storage errors
    }
  }, [dailyUsage]);

  const maxTrainingPlies = maxTrainingMoves > 0 ? maxTrainingMoves * 2 : null;

  // Active session state
  const [mode, setMode] = useState<'select' | 'session'>('select');
  const [activePracticeKind, setActivePracticeKind] = useState<TrainPracticeMode>('normal');
  const [activeLine, setActiveLine] = useState<ImportedLine | null>(null);
  const [activeStartNodeId, setActiveStartNodeId] = useState<string | null>(null);
  const [activeBranchNodes, setActiveBranchNodes] = useState<VariationNode[] | null>(null);
  const [isRandomSession, setIsRandomSession] = useState<boolean>(false);
  const [randomRoundFinished, setRandomRoundFinished] = useState<boolean>(false);
  const [randomProgress, setRandomProgress] = useState<{ done: number; total: number }>({
    done: 0,
    total: 0,
  });
  const [playedNodes, setPlayedNodes] = useState<VariationNode[]>([]);
  const [currentFen, setCurrentFen] = useState<string>('');
  const [selectedSquare, setSelectedSquare] = useState<string | null>(null);
  const [hintStep, setHintStep] = useState<0 | 1 | 2>(0);
  const [hintSquares, setHintSquares] = useState<{ from: string; to?: string } | null>(null);
  const [flashSquare, setFlashSquare] = useState<{ sq: string; color: 'green' | 'amber' } | null>(null);
  const [pendingPromotion, setPendingPromotion] = useState<PendingPromotion | null>(null);
  const [feedback, setFeedback] = useState<SessionFeedback | null>(null);
  const [lastSm2Saved, setLastSm2Saved] = useState<Sm2Record | null>(null);
  const [lastSm2Grade, setLastSm2Grade] = useState<Sm2Grade | null>(null);
  const [weakQueueIndex, setWeakQueueIndex] = useState<number>(-1);
  const [activeWeakTarget, setActiveWeakTarget] = useState<WeakPointItem | null>(null);
  const [activeSm2Card, setActiveSm2Card] = useState<Sm2PositionCardItem | null>(null);
  const [activeSessionMode, setActiveSessionMode] = useState<TrainSm2SessionMode>('full_line');
  const [moveOutcomeByFen, setMoveOutcomeByFen] = useState<
    Record<string, 'pass' | 'hint' | 'fail'>
  >({});
  const [evaluatedSummary, setEvaluatedSummary] = useState<{
    total: number;
    passed: number;
    hinted: number;
    failed: number;
  } | null>(null);

  // Session counters
  const [correctCount, setCorrectCount] = useState<number>(0);
  const [mistakesCount, setMistakesCount] = useState<number>(0);
  const [assistedCount, setAssistedCount] = useState<number>(0);
  const [streak, setStreak] = useState<number>(0);
  const [isComplete, setIsComplete] = useState<boolean>(false);

  const flashTimerRef = useRef<number | null>(null);
  const autoOppTimerRef = useRef<number | null>(null);
  const recordedCompletionRef = useRef<boolean>(false);
  const hintAssistedPlyRef = useRef<string | null>(null);
  const preCompletionSm2BaseRef = useRef<Sm2Record | null>(null);
  const evaluatedPositionsRef = useRef<Map<string, EvaluatedPositionEntry>>(new Map());
  const seenRandomBranchKeysRef = useRef<Set<string>>(new Set());
  const randomCompletedKeysRef = useRef<Set<string>>(new Set());
  const randomMovePickCountsRef = useRef<Map<string, number>>(new Map());
  const lastRandomBranchKeyRef = useRef<string | null>(null);
  const lastRandomBranchRef = useRef<VariationBranch | null>(null);
  const activeRandomBranchRef = useRef<VariationBranch | null>(null);
  const randomDeckRef = useRef<VariationBranch[]>([]);
  const randomDeckCursorRef = useRef<number>(0);
  const sm2ShortSeenKeysRef = useRef<Set<string>>(new Set());

  const clearTimers = useCallback(() => {
    if (flashTimerRef.current !== null) {
      window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = null;
    }
    if (autoOppTimerRef.current !== null) {
      window.clearTimeout(autoOppTimerRef.current);
      autoOppTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => clearTimers();
  }, [clearTimers]);

  const availableChapters = useMemo(() => {
    if (selectedVolumeId === 'all') return searchIndex.allChapters;
    return searchIndex.chaptersByVolume.get(selectedVolumeId) ?? [];
  }, [searchIndex, selectedVolumeId]);

  const availableLines = useMemo(() => {
    return searchIndex.lines.filter((entry) => {
      if (selectedVolumeId !== 'all' && entry.volumeId !== selectedVolumeId) return false;
      if (selectedChapterKey !== 'all' && entry.chapterKey !== selectedChapterKey) return false;
      return entry.line.rootNodes.length > 0;
    });
  }, [searchIndex.lines, selectedVolumeId, selectedChapterKey]);

  // Prune any orphaned line IDs if the visible lines list changes (e.g. after deleting a line)
  useEffect(() => {
    setSelectedLineIds((prev) => {
      if (prev.size === 0) return prev;
      const validIds = new Set(availableLines.map((e) => e.line.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [availableLines]);

  // Empty selection = train ALL lines in the chosen volume/chapter (default behavior)
  const activePoolLines = useMemo(() => {
    if (selectedLineIds.size === 0) return availableLines;
    const subset = availableLines.filter((entry) => selectedLineIds.has(entry.line.id));
    return subset.length > 0 ? subset : availableLines;
  }, [availableLines, selectedLineIds]);

  const effectiveSelectedIds = useMemo(() => {
    if (selectedLineIds.size === 0) return undefined;
    const valid = new Set<string>();
    for (const entry of activePoolLines) {
      valid.add(entry.line.id);
    }
    return valid.size > 0 ? valid : undefined;
  }, [selectedLineIds, activePoolLines]);

  const sm2CardStats = useMemo(() => {
    const todayKey = getLocalDateKey();
    const activeNewDone = dailyUsage.date === todayKey ? dailyUsage.newDone : 0;
    const activeReviewsDone = dailyUsage.date === todayKey ? dailyUsage.reviewsDone : 0;
    const toInput = (entry: (typeof searchIndex.lines)[number]) => ({
      line: entry.line,
      volumeLabel: entry.volumeLabel,
      volumeAccent: entry.volumeAccent,
      chapterKey: entry.chapterKey,
      chapterLabel: entry.chapterLabel,
    });
    const allInputs = searchIndex.lines.map(toInput);
    return buildSm2PositionCards({
      poolEntries: allInputs,
      allEntries: allInputs,
      sm2Records,
      chapterStates: chapterTrainingStates,
      playerSide,
      maxPly: maxTrainingPlies,
      dailyNewLimit: onlyDueReviews ? 0 : dailyCaps.newPerDay,
      dailyReviewLimit: dailyCaps.reviewsPerDay,
      newDoneToday: activeNewDone,
      reviewsDoneToday: activeReviewsDone,
    });
  }, [
    searchIndex.lines,
    sm2Records,
    chapterTrainingStates,
    playerSide,
    maxTrainingPlies,
    onlyDueReviews,
    dailyCaps,
    dailyUsage,
  ]);

  const sm2DueCards = sm2CardStats.dueCards;

  // Map normalized FEN -> all lineIds/chapterLabels for attaching metadata on failures
  const positionRefsByFen = useMemo(() => {
    const map = new Map<string, { lineIds: string[]; chapterLabels: string[]; minPly: number }>();
    for (const c of sm2CardStats.allCards) {
      map.set(c.normalizedFen, {
        lineIds: c.lineIds,
        chapterLabels: c.chapterLabels,
        minPly: c.minPly,
      });
    }
    return map;
  }, [sm2CardStats.allCards]);

  // Count pending unique SM-2 cards per line for subtle badge inside line picker
  const dueCardsCountByLineId = useMemo(() => {
    const map = new Map<string, number>();
    for (const card of sm2DueCards) {
      for (const lid of card.lineIds) {
        map.set(lid, (map.get(lid) ?? 0) + 1);
      }
    }
    return map;
  }, [sm2DueCards]);

  const weakPoints = useMemo(() => {
    const rawWeak = buildWeakPointsList({
      lines,
      sm2Records,
      myGames,
      repertoireIndex,
      volumeFilterId: 'all',
      chapterFilterKey: 'all',
      lineIdsFilter: undefined,
      sideFilter: 'all',
      maxPly: null,
    });

    const parseFailMs = (item: WeakPointItem): number => {
      const raw = item.sm2?.lastFailedAt || item.sm2?.updatedAt || '';
      const ms = Date.parse(raw);
      return Number.isFinite(ms) ? ms : 0;
    };

    const byLineId = new Map<
      string,
      WeakPointItem & { maxSingleFail: number; latestFailedMs: number }
    >();
    for (const item of rawWeak) {
      if (item.failCount <= 0) continue;
      const lineId = item.line.id;
      const itemMs = parseFailMs(item);
      const existing = byLineId.get(lineId);
      if (!existing) {
        byLineId.set(lineId, {
          ...item,
          key: lineId,
          maxSingleFail: item.failCount,
          latestFailedMs: itemMs,
        });
      } else {
        existing.failCount += item.failCount;
        existing.gameDeviationCount += item.gameDeviationCount;
        existing.fromTraining = existing.fromTraining || item.fromTraining;
        existing.fromMyGames = existing.fromMyGames || item.fromMyGames;
        existing.chapterLabels = Array.from(
          new Set([...existing.chapterLabels, ...item.chapterLabels])
        );
        if (itemMs > existing.latestFailedMs) {
          existing.latestFailedMs = itemMs;
        }
        if (item.failCount > existing.maxSingleFail) {
          existing.maxSingleFail = item.failCount;
          existing.startNode = item.startNode;
          existing.moveHintLabel = item.moveHintLabel;
          existing.side = item.side;
        }
      }
    }

    return Array.from(byLineId.values())
      .filter((item) => item.failCount >= 4)
      .sort((a, b) => {
        if (b.latestFailedMs !== a.latestFailedMs) {
          return b.latestFailedMs - a.latestFailedMs;
        }
        const chCmp = a.chapterLabel.localeCompare(b.chapterLabel, 'es');
        if (chCmp !== 0) return chCmp;
        return a.line.title.localeCompare(b.line.title, 'es');
      });
  }, [lines, sm2Records, myGames, repertoireIndex]);

  const isSingleLineSelected = selectedLineIds.size === 1;
  const isRandomModeSelected = !isSingleLineSelected;

  const allPoolBranches = useMemo(() => {
    const out: VariationBranch[] = [];
    for (const entry of activePoolLines) {
      out.push(...collectVariationBranches(entry.line, entry.chapterKey));
    }
    return out;
  }, [activePoolLines]);

  const dedupedPoolBranches = useMemo(
    () => deduplicateBranchesByDepth(allPoolBranches, maxTrainingMoves),
    [allPoolBranches, maxTrainingMoves]
  );

  const hiddenEntriesForScope = useMemo(() => {
    const hiddenSetByChapter = new Map<string, Set<string>>();
    for (const [chKey, ids] of Object.entries(hiddenBranchesByChapter)) {
      if (ids.length > 0) hiddenSetByChapter.set(chKey, new Set(ids));
    }
    if (hiddenSetByChapter.size === 0) return [];

    const scopeChapters =
      selectedChapterKey !== 'all'
        ? new Set([selectedChapterKey])
        : new Set(availableChapters.map((ch) => ch.key));

    const branchMetaByKey = new Map<string, { branch: VariationBranch; chapterLabel: string }>();
    for (const entry of searchIndex.lines) {
      if (!scopeChapters.has(entry.chapterKey)) continue;
      const hiddenForCh = hiddenSetByChapter.get(entry.chapterKey);
      if (!hiddenForCh || hiddenForCh.size === 0) continue;
      const rawBranches = collectVariationBranches(entry.line, entry.chapterKey);
      for (const b of rawBranches) {
        if (hiddenForCh.has(b.key)) {
          branchMetaByKey.set(b.key, { branch: b, chapterLabel: entry.chapterLabel });
        }
      }
      for (const id of hiddenForCh) {
        if (branchMetaByKey.has(id)) continue;
        const match = /^(d(\d+)|full)::/.exec(id);
        if (!match) continue;
        const depthVal = match[1] === 'full' ? 0 : Number.parseInt(match[2], 10);
        if (!Number.isFinite(depthVal)) continue;
        for (const db of deduplicateBranchesByDepth(rawBranches, depthVal)) {
          if (db.key === id) {
            branchMetaByKey.set(id, { branch: db, chapterLabel: entry.chapterLabel });
            break;
          }
        }
      }
    }

    const items: Array<{
      key: string;
      chapterKey: string;
      chapterLabel: string;
      title: string;
      preview: string;
    }> = [];
    for (const chKey of scopeChapters) {
      const ids = hiddenBranchesByChapter[chKey];
      if (!ids || ids.length === 0) continue;
      for (const id of ids) {
        const meta = branchMetaByKey.get(id);
        const chapterLabel =
          meta?.chapterLabel ||
          availableChapters.find((ch) => ch.key === chKey)?.label ||
          'Capítulo';
        items.push({
          key: id,
          chapterKey: chKey,
          chapterLabel,
          title: meta ? meta.branch.line.title : 'Variante guardada',
          preview: meta
            ? formatBranchCompactPreview(meta.branch.nodes)
            : id.includes('::')
              ? id.split('::')[1]
              : id,
        });
      }
    }
    return items;
  }, [hiddenBranchesByChapter, selectedChapterKey, availableChapters, searchIndex.lines]);

  const hiddenCountForScope = hiddenEntriesForScope.length;

  const availableBranches = useMemo(() => {
    return dedupedPoolBranches.filter((b) => {
      const hiddenIds = hiddenBranchesByChapter[b.chapterKey];
      if (!hiddenIds || hiddenIds.length === 0) return true;
      if (hiddenIds.includes(b.key)) return false;
      if (
        b.sourceKeys &&
        b.sourceKeys.length > 0 &&
        b.sourceKeys.every((sk) => hiddenIds.includes(sk))
      ) {
        return false;
      }
      return true;
    });
  }, [dedupedPoolBranches, hiddenBranchesByChapter]);

  const selectedIdsSignature = useMemo(
    () => Array.from(selectedLineIds).sort().join(','),
    [selectedLineIds]
  );

  const poolFilterKey = useMemo(
    () => `${selectedVolumeId}::${selectedChapterKey}::${selectedIdsSignature}::d${maxTrainingMoves}`,
    [selectedVolumeId, selectedChapterKey, selectedIdsSignature, maxTrainingMoves]
  );

  // Reset seen random branches, Fisher-Yates deck, and fork counters when scope or depth changes
  useEffect(() => {
    seenRandomBranchKeysRef.current.clear();
    randomCompletedKeysRef.current.clear();
    randomMovePickCountsRef.current.clear();
    lastRandomBranchKeyRef.current = null;
    lastRandomBranchRef.current = null;
    randomDeckRef.current = [];
    randomDeckCursorRef.current = 0;
    setRandomRoundFinished(false);
    setRandomProgress({ done: 0, total: availableBranches.length });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [poolFilterKey]);

  // Keep random deck and progress synced live when variants are hidden or reactivated
  useEffect(() => {
    const validByKey = new Map(availableBranches.map((b) => [b.key, b]));
    if (randomDeckRef.current.length > 0) {
      const nextDeck: VariationBranch[] = [];
      const present = new Set<string>();
      for (const card of randomDeckRef.current) {
        const fresh = validByKey.get(card.key);
        if (fresh) {
          nextDeck.push(fresh);
          present.add(fresh.key);
        }
      }
      for (const fresh of availableBranches) {
        if (!present.has(fresh.key) && !randomCompletedKeysRef.current.has(fresh.key)) {
          nextDeck.push(fresh);
          present.add(fresh.key);
        }
      }
      randomDeckRef.current = nextDeck;
      if (randomDeckCursorRef.current >= nextDeck.length) {
        randomDeckCursorRef.current = Math.max(0, nextDeck.length - 1);
      }
    }

    const total = randomDeckRef.current.length > 0 ? randomDeckRef.current.length : availableBranches.length;
    let validCompleted = 0;
    for (const k of randomCompletedKeysRef.current) {
      if (validByKey.has(k)) validCompleted++;
    }
    const done =
      mode === 'session' && isRandomSession && total > 0
        ? Math.min(total, randomRoundFinished ? total : validCompleted + (isComplete ? 0 : 1))
        : validCompleted;
    setRandomProgress({ done, total });
  }, [availableBranches, mode, isRandomSession, randomRoundFinished, isComplete]);

  const chosenLineEntry = useMemo(() => {
    if (!isSingleLineSelected) return null;
    const onlyId = Array.from(selectedLineIds)[0];
    return availableLines.find((e) => e.line.id === onlyId) ?? null;
  }, [availableLines, selectedLineIds, isSingleLineSelected]);

  const toggleLineSelection = useCallback((lineId: string) => {
    setSelectedLineIds((prev) => {
      const next = new Set(prev);
      if (next.has(lineId)) {
        next.delete(lineId);
      } else {
        next.add(lineId);
      }
      return next;
    });
    setStartPlyOffset(0);
  }, []);

  const selectAllAvailableLines = useCallback(() => {
    setSelectedLineIds(new Set(availableLines.map((e) => e.line.id)));
    setStartPlyOffset(0);
  }, [availableLines]);

  const under90LineIds = useMemo(() => {
    return availableLines
      .filter((entry) => {
        const p = trainingProgress[`${entry.line.id}:${playerSide}`];
        return !p || p.bestAccuracy < 90;
      })
      .map((entry) => entry.line.id);
  }, [availableLines, trainingProgress, playerSide]);

  const selectUnder90Lines = useCallback(() => {
    setSelectedLineIds(new Set(under90LineIds));
    setStartPlyOffset(0);
  }, [under90LineIds]);

  const clearLineSelection = useCallback(() => {
    setSelectedLineIds(new Set());
    setStartPlyOffset(0);
  }, []);

  const startOptions = useMemo(() => {
    if (!chosenLineEntry) return [];
    const mainline = getMainlineNodes(chosenLineEntry.line.rootNodes);
    const opts: Array<{ plyOffset: number; label: string }> = [
      { plyOffset: 0, label: 'Desde la jugada 1 (inicio)' },
    ];
    for (let i = 1; i < mainline.length; i++) {
      const prev = mainline[i - 1];
      opts.push({
        plyOffset: i,
        label: `Después de ${formatMoveNumberPrefix(prev)}`,
      });
    }
    return opts;
  }, [chosenLineEntry]);

  const startSession = useCallback(
    (
      line: ImportedLine,
      side: 'w' | 'b',
      startNodeId: string | null,
      plyOffset = 0,
      branchOpts?: {
        branchNodes?: VariationNode[] | null;
        fromRandom?: boolean;
        practiceKind?: TrainPracticeMode;
        weakItem?: WeakPointItem | null;
        weakIdx?: number;
        sm2Card?: Sm2PositionCardItem | null;
        sessionMode?: TrainSm2SessionMode;
      }
    ) => {
      clearTimers();
      recordedCompletionRef.current = false;
      hintAssistedPlyRef.current = null;
      preCompletionSm2BaseRef.current = null;
      evaluatedPositionsRef.current.clear();
      setMoveOutcomeByFen({});
      setEvaluatedSummary(null);
      setLastSm2Saved(null);
      setLastSm2Grade(null);

      const effectivePracticeKind = branchOpts?.practiceKind ?? 'normal';
      const effectiveSessionMode: TrainSm2SessionMode =
        branchOpts?.sessionMode ?? trainSessionMode;
      const isCardSession =
        (effectivePracticeKind === 'sm2' && Boolean(branchOpts?.sm2Card)) ||
        (effectivePracticeKind === 'weak' && Boolean(branchOpts?.weakItem));
      const isFullLineCard = isCardSession && effectiveSessionMode === 'full_line';

      let initialNodes: VariationNode[] = [];
      let fen = line.startingFen;
      let targetBranch = branchOpts?.branchNodes ?? null;

      if (targetBranch && maxTrainingPlies !== null) {
        targetBranch = clipNodesToMaxPly(targetBranch, maxTrainingPlies);
      }

      if (isFullLineCard && !targetBranch) {
        const cardStartNode =
          branchOpts?.sm2Card?.startNode ?? branchOpts?.weakItem?.startNode ?? null;
        const reconstructed = buildFullLineBranchForCard(
          line,
          cardStartNode,
          maxTrainingPlies,
          branchOpts?.sm2Card?.expectedSans
        );
        targetBranch = reconstructed.branchNodes;
      }

      if (!isFullLineCard && startNodeId) {
        const pathToNode = findNodePathInLine(line, startNodeId);
        if (pathToNode && pathToNode.length > 0) {
          initialNodes = pathToNode;
          fen = pathToNode[pathToNode.length - 1].fullFenAfter;
        }
      } else if (!isFullLineCard && plyOffset > 0) {
        const sourceList = targetBranch ?? getMainlineNodes(line.rootNodes);
        const sliced = sourceList.slice(0, Math.min(plyOffset, sourceList.length));
        if (sliced.length > 0) {
          initialNodes = sliced;
          fen = sliced[sliced.length - 1].fullFenAfter;
        }
      }

      // Direct tabiya guarantee ONLY for single-position mode
      if (!isFullLineCard) {
        if (
          branchOpts?.sm2Card &&
          initialNodes.length === 0 &&
          branchOpts.sm2Card.startNode !== null
        ) {
          const norm = branchOpts.sm2Card.normalizedFen;
          fen = norm.split(' ').length === 4 ? `${norm} 0 1` : norm;
        } else if (
          branchOpts?.weakItem &&
          initialNodes.length === 0 &&
          branchOpts.weakItem.startNode !== null
        ) {
          const norm = branchOpts.weakItem.normalizedFen;
          fen = norm.split(' ').length === 4 ? `${norm} 0 1` : norm;
        }
      }

      const nextExpected =
        targetBranch
          ? targetBranch[initialNodes.length]
            ? [targetBranch[initialNodes.length]]
            : []
          : (initialNodes.length === 0
              ? line.rootNodes
              : getNextChildren(initialNodes[initialNodes.length - 1])
            ).filter((n) => maxTrainingPlies === null || getMovePly(n) <= maxTrainingPlies);

      setActivePracticeKind(effectivePracticeKind);
      setActiveSessionMode(effectiveSessionMode);
      setActiveWeakTarget(branchOpts?.weakItem ?? null);
      setActiveSm2Card(branchOpts?.sm2Card ?? null);
      setWeakQueueIndex(branchOpts?.weakIdx ?? -1);
      setActiveLine(line);
      setActiveStartNodeId(isFullLineCard ? null : startNodeId);
      setActiveBranchNodes(targetBranch);
      setIsRandomSession(Boolean(branchOpts?.fromRandom));
      setPlayerSide(side);
      setPlayedNodes(initialNodes);
      setCurrentFen(fen);
      setSelectedSquare(null);
      setHintStep(0);
      setHintSquares(null);
      setFlashSquare(null);
      setPendingPromotion(null);
      setCorrectCount(0);
      setMistakesCount(0);
      setAssistedCount(0);
      setStreak(0);
      setIsComplete(nextExpected.length === 0);
      setMode('session');

      const rootComments =
        initialNodes.length === 0
          ? (line.rootComments ?? []).map((c) => c.trim()).filter(Boolean)
          : collectNodeComments(initialNodes[initialNodes.length - 1]);

      if (nextExpected.length === 0) {
        setFeedback({
          kind: 'start',
          title: 'Has empezado al final de la línea.',
          detail: 'Pulsa «Repetir línea» desde el inicio para entrenarla completa.',
          comments: rootComments,
        });
      } else {
        const weakHint = branchOpts?.weakItem?.playedWrongSan
          ? ` (En tu partida jugaste ${branchOpts.weakItem.playedWrongSan}.)`
          : '';
        const targetMoveNum = branchOpts?.sm2Card
          ? Math.ceil(branchOpts.sm2Card.minPly / 2)
          : null;
        setFeedback({
          kind: 'start',
          title:
            getTurnFromFen(fen) === side
              ? isFullLineCard && targetMoveNum
                ? `Línea completa desde el inicio (objetivo en jug. ${targetMoveNum}). Tu turno (${side === 'w' ? 'Blancas' : 'Negras'}).`
                : `Tu turno (${side === 'w' ? 'Blancas' : 'Negras'}). Realiza la siguiente jugada del repertorio.${weakHint}`
              : isFullLineCard
                ? 'El rival abrirá la línea automáticamente…'
                : 'Pulsa «Siguiente jugada» para ver el movimiento del rival.',
          comments: rootComments,
        });
      }
    },
    [clearTimers, trainSessionMode, maxTrainingPlies]
  );

  const launchSm2Card = useCallback(
    (card: Sm2PositionCardItem, overrideMode?: TrainSm2SessionMode) => {
      const nextMode = overrideMode ?? trainSessionMode;
      startSession(
        card.line,
        card.side,
        nextMode === 'position' ? (card.startNode?.id ?? null) : null,
        0,
        {
          practiceKind: 'sm2',
          sm2Card: card,
          sessionMode: nextMode,
        }
      );
    },
    [startSession, trainSessionMode]
  );

  const launchWeakItem = useCallback(
    (item: WeakPointItem, idx: number, overrideMode?: TrainSm2SessionMode) => {
      const nextMode = overrideMode ?? trainSessionMode;
      startSession(
        item.line,
        item.side,
        nextMode === 'position' ? (item.startNode?.id ?? null) : null,
        0,
        {
          practiceKind: 'weak',
          weakItem: item,
          weakIdx: idx,
          sessionMode: nextMode,
        }
      );
    },
    [startSession, trainSessionMode]
  );

  const startRandomSession = useCallback(
    (side: 'w' | 'b', poolOverride?: VariationBranch[], avoidFirstKey?: string | null) => {
      const targetPool = poolOverride ?? availableBranches;
      if (targetPool.length === 0) {
        randomDeckRef.current = [];
        randomDeckCursorRef.current = 0;
        randomCompletedKeysRef.current.clear();
        seenRandomBranchKeysRef.current.clear();
        activeRandomBranchRef.current = null;
        setRandomRoundFinished(false);
        setRandomProgress({ done: 0, total: 0 });
        setMode('select');
        setIsComplete(false);
        return;
      }

      const deck = shuffleFisherYates(targetPool);
      if (avoidFirstKey && deck.length > 1 && deck[0].key === avoidFirstKey) {
        const swapIdx = 1 + Math.floor(Math.random() * (deck.length - 1));
        [deck[0], deck[swapIdx]] = [deck[swapIdx], deck[0]];
      }

      randomDeckRef.current = deck;
      randomDeckCursorRef.current = 0;
      randomCompletedKeysRef.current.clear();
      seenRandomBranchKeysRef.current = new Set([deck[0].key]);
      lastRandomBranchKeyRef.current = deck[0].key;
      lastRandomBranchRef.current = deck[0];
      activeRandomBranchRef.current = deck[0];
      setRandomRoundFinished(false);
      setRandomProgress({ done: 1, total: deck.length });

      startSession(deck[0].line, side, null, 0, {
        branchNodes: deck[0].nodes,
        fromRandom: true,
      });
    },
    [availableBranches, startSession]
  );

  const advanceRandomRound = useCallback(
    (side: 'w' | 'b', markCurrentDone = true) => {
      const current = activeRandomBranchRef.current;
      const validByKey = new Map(availableBranches.map((b) => [b.key, b]));

      const deck: VariationBranch[] = [];
      const seenInDeck = new Set<string>();
      for (const card of randomDeckRef.current) {
        const fresh = validByKey.get(card.key);
        if (fresh && !seenInDeck.has(fresh.key)) {
          deck.push(fresh);
          seenInDeck.add(fresh.key);
        }
      }
      for (const fresh of availableBranches) {
        if (!seenInDeck.has(fresh.key) && !randomCompletedKeysRef.current.has(fresh.key)) {
          deck.push(fresh);
          seenInDeck.add(fresh.key);
        }
      }
      randomDeckRef.current = deck;

      if (deck.length === 0) {
        activeRandomBranchRef.current = null;
        setRandomRoundFinished(false);
        setRandomProgress({ done: 0, total: 0 });
        setMode('select');
        setIsComplete(false);
        return;
      }

      if (markCurrentDone && current) {
        randomCompletedKeysRef.current.add(current.key);
      }

      const startCursor = Math.min(Math.max(0, randomDeckCursorRef.current), deck.length - 1);
      let nextIdx = -1;
      for (let step = 1; step <= deck.length; step++) {
        const idx = (startCursor + step) % deck.length;
        const candidate = deck[idx];
        if (randomCompletedKeysRef.current.has(candidate.key)) continue;
        if (!markCurrentDone && current && candidate.key === current.key && deck.length > 1) {
          continue;
        }
        nextIdx = idx;
        break;
      }

      if (nextIdx === -1) {
        // Fallback when skipping on the last remaining uncompleted card
        if (!markCurrentDone && current && !randomCompletedKeysRef.current.has(current.key)) {
          return;
        }
        setRandomRoundFinished(true);
        setRandomProgress({ done: deck.length, total: deck.length });
        setIsComplete(true);
        return;
      }

      const nextCard = deck[nextIdx];
      randomDeckCursorRef.current = nextIdx;
      activeRandomBranchRef.current = nextCard;
      lastRandomBranchKeyRef.current = nextCard.key;
      lastRandomBranchRef.current = nextCard;
      seenRandomBranchKeysRef.current.add(nextCard.key);

      let completedInDeck = 0;
      for (const card of deck) {
        if (randomCompletedKeysRef.current.has(card.key)) completedInDeck++;
      }
      setRandomRoundFinished(false);
      setRandomProgress({
        done: Math.min(deck.length, completedInDeck + 1),
        total: deck.length,
      });

      startSession(nextCard.line, side, null, 0, {
        branchNodes: nextCard.nodes,
        fromRandom: true,
      });
    },
    [availableBranches, startSession]
  );

  // Mark card as completed in the current round immediately upon finishing it
  useEffect(() => {
    if (mode !== 'session' || !isRandomSession || !isComplete) return;
    const current = activeRandomBranchRef.current;
    if (current) {
      randomCompletedKeysRef.current.add(current.key);
    }
    const validKeys = new Set(availableBranches.map((b) => b.key));
    const deckKeys =
      randomDeckRef.current.length > 0
        ? randomDeckRef.current.map((b) => b.key).filter((k) => validKeys.has(k))
        : availableBranches.map((b) => b.key);
    const total = deckKeys.length;
    if (total === 0) return;
    let completedCount = 0;
    for (const k of deckKeys) {
      if (randomCompletedKeysRef.current.has(k)) completedCount++;
    }
    setRandomProgress({ done: Math.min(total, completedCount), total });
    if (completedCount >= total) {
      setRandomRoundFinished(true);
    }
  }, [mode, isRandomSession, isComplete, availableBranches]);

  const handleMarkBranchCompleted = useCallback(() => {
    const branch = activeRandomBranchRef.current;
    if (!branch) return;

    const branchKey = branch.key;
    const chapterKey = branch.chapterKey;
    const remainingPool = availableBranches.filter((b) => b.key !== branchKey);

    setHiddenBranchesByChapter((prev) => {
      const existing = prev[chapterKey] ?? [];
      if (existing.includes(branchKey)) return prev;
      return {
        ...prev,
        [chapterKey]: [...existing, branchKey],
      };
    });

    seenRandomBranchKeysRef.current.delete(branchKey);
    randomCompletedKeysRef.current.delete(branchKey);
    randomDeckRef.current = randomDeckRef.current.filter((b) => b.key !== branchKey);

    if (remainingPool.length === 0) {
      activeRandomBranchRef.current = null;
      lastRandomBranchKeyRef.current = null;
      lastRandomBranchRef.current = null;
      setRandomRoundFinished(false);
      setRandomProgress({ done: 0, total: 0 });
      setMode('select');
      setIsComplete(false);
      return;
    }

    const nextInDeck = randomDeckRef.current.find(
      (b) => !randomCompletedKeysRef.current.has(b.key)
    );
    if (!nextInDeck) {
      setRandomRoundFinished(true);
      setRandomProgress({
        done: remainingPool.length,
        total: remainingPool.length,
      });
      setIsComplete(true);
      return;
    }

    const nextIdx = randomDeckRef.current.findIndex((b) => b.key === nextInDeck.key);
    randomDeckCursorRef.current = nextIdx >= 0 ? nextIdx : 0;
    activeRandomBranchRef.current = nextInDeck;
    lastRandomBranchKeyRef.current = nextInDeck.key;
    lastRandomBranchRef.current = nextInDeck;
    seenRandomBranchKeysRef.current.add(nextInDeck.key);
    const total = randomDeckRef.current.length;
    const completedCount = randomDeckRef.current.filter((b) =>
      randomCompletedKeysRef.current.has(b.key)
    ).length;
    setRandomRoundFinished(false);
    setRandomProgress({ done: Math.min(total, completedCount + 1), total });
    startSession(nextInDeck.line, playerSide, null, 0, {
      branchNodes: nextInDeck.nodes,
      fromRandom: true,
    });
  }, [availableBranches, playerSide, startSession]);

  const handleReactivateHiddenBranch = useCallback((chapterKey: string, branchKey: string) => {
    setHiddenBranchesByChapter((prev) => {
      const existing = prev[chapterKey];
      if (!existing) return prev;
      const filtered = existing.filter((id) => id !== branchKey);
      if (filtered.length === existing.length) return prev;
      if (filtered.length === 0) {
        const next = { ...prev };
        delete next[chapterKey];
        return next;
      }
      return {
        ...prev,
        [chapterKey]: filtered,
      };
    });
  }, []);

  const handleReactivateAllHiddenInScope = useCallback(() => {
    const scopeChapters =
      selectedChapterKey !== 'all'
        ? [selectedChapterKey]
        : availableChapters.map((ch) => ch.key);
    if (scopeChapters.length === 0) return;
    setHiddenBranchesByChapter((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const chKey of scopeChapters) {
        if (next[chKey] && next[chKey].length > 0) {
          delete next[chKey];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setHiddenModalOpen(false);
  }, [selectedChapterKey, availableChapters]);

  const startSm2Queue = useCallback(
    (cards: Sm2PositionCardItem[], shortCap: number | null) => {
      if (cards.length === 0) return;
      const seen = new Set<string>([cards[0].key]);
      sm2ShortSeenKeysRef.current = seen;
      setSm2ShortCap(shortCap);
      setSm2ShortCompletedCount(1);
      launchSm2Card(cards[0]);
    },
    [launchSm2Card]
  );

  const handleLaunchChapterSm2 = useCallback(
    (chapterKey: string) => {
      const chDueCards = sm2DueCards.filter(
        (c) => c.chapterKey === chapterKey || c.chapterKeys.includes(chapterKey)
      );
      if (chDueCards.length > 0) {
        startSm2Queue(chDueCards, null);
        return;
      }
      const fallbackCard = sm2CardStats.allCards.find(
        (c) =>
          !c.isSuspended &&
          (c.chapterKey === chapterKey || c.chapterKeys.includes(chapterKey))
      );
      if (fallbackCard) {
        startSm2Queue([fallbackCard], null);
        return;
      }
      setPracticeMode('sm2');
      setMainTab('train');
    },
    [sm2DueCards, sm2CardStats.allCards, startSm2Queue]
  );

  // Handle direct launch from SearchView / HomeView ("Entrenar" button)
  useEffect(() => {
    if (!launchTarget) return;
    const found = lines.find((l) => l.id === launchTarget.lineId);
    if (found) {
      setSelectedLineIds(new Set([found.id]));
      activeRandomBranchRef.current = null;
      startSession(found, launchTarget.side ?? playerSide, launchTarget.startNodeId, 0);
    }
    onClearLaunchTarget();
  }, [launchTarget, lines, playerSide, startSession, onClearLaunchTarget]);

  const currentNode = playedNodes.length > 0 ? playedNodes[playedNodes.length - 1] : null;
  const expectedNextNodes = useMemo(() => {
    if (!activeLine) return [];
    return currentNode ? getNextChildren(currentNode) : activeLine.rootNodes;
  }, [activeLine, currentNode]);

  const targetNextNode = useMemo(() => {
    if (activeBranchNodes) {
      const node = activeBranchNodes[playedNodes.length] ?? null;
      if (node && maxTrainingPlies !== null && getMovePly(node) > maxTrainingPlies) {
        return null;
      }
      return node;
    }
    const candidate = expectedNextNodes[0] ?? null;
    if (candidate && maxTrainingPlies !== null && getMovePly(candidate) > maxTrainingPlies) {
      return null;
    }
    return candidate;
  }, [activeBranchNodes, playedNodes.length, expectedNextNodes, maxTrainingPlies]);

  const currentTurn = currentFen ? getTurnFromFen(currentFen) : 'w';

  const triggerFlash = useCallback((sq: string, color: 'green' | 'amber') => {
    if (flashTimerRef.current !== null) {
      window.clearTimeout(flashTimerRef.current);
    }
    setFlashSquare({ sq, color });
    flashTimerRef.current = window.setTimeout(() => {
      setFlashSquare(null);
      flashTimerRef.current = null;
    }, 650);
  }, []);

  const isWaitingForOpponent =
    mode === 'session' &&
    Boolean(activeLine) &&
    !isComplete &&
    Boolean(targetNextNode) &&
    currentTurn !== playerSide;

  // Complete session automatically if no moves remain in the current branch
  useEffect(() => {
    if (mode !== 'session' || !activeLine || isComplete) return;
    if (!targetNextNode) {
      setIsComplete(true);
    }
  }, [mode, activeLine, isComplete, targetNextNode]);

  const activeTargetCardFen =
    activePracticeKind === 'sm2' && activeSm2Card
      ? activeSm2Card.normalizedFen
      : activePracticeKind === 'weak' && activeWeakTarget
        ? activeWeakTarget.normalizedFen
        : null;

  const isCardSession = Boolean(activeTargetCardFen);
  const isFullLineCardSession = isCardSession && activeSessionMode === 'full_line';
  const isSinglePositionCardMode = isCardSession && activeSessionMode === 'position';
  const isAutoOpponentMode = isFullLineCardSession;

  // Advance the opponent's move (manually via button/Space, or automatically in full-line card mode)
  const handlePlayOpponentMove = useCallback(
    (forcedOppMove?: VariationNode) => {
      if (!isWaitingForOpponent) return;
      if (autoOppTimerRef.current !== null) {
        window.clearTimeout(autoOppTimerRef.current);
        autoOppTimerRef.current = null;
      }
      const oppMove = forcedOppMove ?? targetNextNode;
      if (!oppMove) return;

      const followedTargetBranch = Boolean(
        activeBranchNodes && targetNextNode && oppMove.id === targetNextNode.id
      );
      if (activeBranchNodes && !followedTargetBranch) {
        setActiveBranchNodes(null);
      }

      const nextPlayedLen = playedNodes.length + 1;
      setPlayedNodes((prev) => [...prev, oppMove]);
      setCurrentFen(oppMove.fullFenAfter);
      setHintStep(0);
      setHintSquares(null);
      hintAssistedPlyRef.current = null;
      setSelectedSquare(null);
      const rawOppChildren = getNextChildren(oppMove);
      const hasNextMove =
        followedTargetBranch && activeBranchNodes
          ? nextPlayedLen < activeBranchNodes.length &&
            (maxTrainingPlies === null || getMovePly(activeBranchNodes[nextPlayedLen]) <= maxTrainingPlies)
          : rawOppChildren.some(
              (c) => maxTrainingPlies === null || getMovePly(c) <= maxTrainingPlies
            );
      const oppComments = collectNodeComments(oppMove);

      if (!hasNextMove) {
        const stoppedByDepth =
          maxTrainingPlies !== null &&
          rawOppChildren.some((c) => getMovePly(c) > maxTrainingPlies);
        setIsComplete(true);
        setFeedback({
          kind: 'opponent',
          title: stoppedByDepth
            ? `El rival jugó ${formatMoveNumberPrefix(oppMove)} — límite de ${maxTrainingMoves} jugadas.`
            : `El rival jugó ${formatMoveNumberPrefix(oppMove)} — fin de la variante.`,
          comments: oppComments,
        });
      } else {
        setFeedback({
          kind: 'opponent',
          title: `Rival: ${formatMoveNumberPrefix(oppMove)}. Tu turno (${playerSide === 'w' ? 'Blancas' : 'Negras'}).`,
          comments: oppComments,
        });
      }
    },
    [
      isWaitingForOpponent,
      targetNextNode,
      playedNodes.length,
      activeBranchNodes,
      playerSide,
      maxTrainingPlies,
      maxTrainingMoves,
    ]
  );

  // Automatic theoretical opponent response during full-line SM-2 / weak-point drills
  useEffect(() => {
    if (!isAutoOpponentMode || !isWaitingForOpponent) return;
    if (autoOppTimerRef.current !== null) {
      window.clearTimeout(autoOppTimerRef.current);
    }
    const delayMs = playedNodes.length === 0 ? 320 : 420;
    autoOppTimerRef.current = window.setTimeout(() => {
      autoOppTimerRef.current = null;
      handlePlayOpponentMove();
    }, delayMs);
    return () => {
      if (autoOppTimerRef.current !== null) {
        window.clearTimeout(autoOppTimerRef.current);
        autoOppTimerRef.current = null;
      }
    };
  }, [isAutoOpponentMode, isWaitingForOpponent, playedNodes.length, handlePlayOpponentMove]);

  // Compute accuracy and save progress + SM-2 record(s) once upon completion
  const totalScoredActions = correctCount + mistakesCount + assistedCount;
  const accuracyPct =
    totalScoredActions > 0 ? Math.round((correctCount / totalScoredActions) * 100) : 100;

  useEffect(() => {
    if (mode !== 'session' || !isComplete || !activeLine) return;
    if (recordedCompletionRef.current) return;
    if (totalScoredActions === 0) return;

    recordedCompletionRef.current = true;
    onRecordProgress({
      lineId: activeLine.id,
      side: playerSide,
      accuracy: accuracyPct,
      practicedAt: new Date().toISOString(),
    });

    const targetCardFen = activeTargetCardFen;
    if (!targetCardFen) return;

    const buildMergedBase = (
      sm2Key: string,
      sharedMeta?: { lineIds?: string[]; chapterLabels?: string[]; minPly?: number }
    ): Sm2Record => {
      const refFromMap = positionRefsByFen.get(sm2Key);
      const fallbackChapter =
        searchIndex.lines.find((e) => e.line.id === activeLine.id)?.chapterLabel ||
        activeLine.provenance.chapter ||
        activeLine.title;
      const lineIds = Array.from(
        new Set(
          [
            ...(sharedMeta?.lineIds ?? []),
            ...(refFromMap?.lineIds ?? []),
            activeLine.id,
          ].filter(Boolean)
        )
      );
      const chapterLabels = Array.from(
        new Set(
          [
            ...(sharedMeta?.chapterLabels ?? []),
            ...(refFromMap?.chapterLabels ?? []),
            fallbackChapter,
          ].filter(Boolean)
        )
      );
      const minPlyVal = sharedMeta?.minPly ?? refFromMap?.minPly;

      const existing =
        sm2Records[sm2Key] ??
        createInitialSm2Record({
          key: sm2Key,
          kind: 'position',
          lineId: activeLine.id,
          lineIds,
          chapterLabels,
          normalizedFen: sm2Key,
          side: playerSide,
          minPly: minPlyVal,
        });
      return {
        ...existing,
        key: sm2Key,
        normalizedFen: sm2Key,
        lineIds: Array.from(
          new Set([...(existing.lineIds ?? []), existing.lineId, ...lineIds].filter(Boolean))
        ),
        chapterLabels: Array.from(
          new Set([...(existing.chapterLabels ?? []), ...chapterLabels].filter(Boolean))
        ),
        ...(minPlyVal !== undefined
          ? {
              minPly:
                existing.minPly !== undefined
                  ? Math.min(existing.minPly, minPlyVal)
                  : minPlyVal,
            }
          : {}),
      };
    };

    const targetSharedMeta =
      activePracticeKind === 'sm2' && activeSm2Card
        ? {
            lineIds: activeSm2Card.lineIds,
            chapterLabels: activeSm2Card.chapterLabels,
            minPly: activeSm2Card.minPly,
          }
        : activePracticeKind === 'weak' && activeWeakTarget
          ? {
              lineIds: activeWeakTarget.lineIds,
              chapterLabels: activeWeakTarget.chapterLabels,
              minPly: positionRefsByFen.get(makePositionSm2Key(targetCardFen))?.minPly,
            }
          : undefined;

    if (isFullLineCardSession && evaluatedPositionsRef.current.size > 0) {
      // Full-line mode: update SM-2 progress for every player-turn position evaluated in this run
      let passed = 0;
      let hinted = 0;
      let failed = 0;
      let targetUpdated: Sm2Record | null = null;
      let targetGrade: Sm2Grade | null = null;
      const targetKey = makePositionSm2Key(targetCardFen);

      for (const entry of evaluatedPositionsRef.current.values()) {
        if (entry.grade === 'again') failed++;
        else if (entry.grade === 'hard') hinted++;
        else passed++;

        const isTarget = entry.normFen === targetKey;
        const baseWithRefs = buildMergedBase(
          entry.normFen,
          isTarget ? targetSharedMeta : { minPly: entry.movePly }
        );
        const updated = applySm2Grade(baseWithRefs, entry.grade);
        onSaveSm2Record(updated);

        if (isTarget) {
          preCompletionSm2BaseRef.current = baseWithRefs;
          targetUpdated = updated;
          targetGrade = entry.grade;
        }
      }

      if (!targetUpdated) {
        const autoGrade = computeAutomaticSm2Grade(mistakesCount, assistedCount);
        const targetBase = buildMergedBase(targetKey, targetSharedMeta);
        preCompletionSm2BaseRef.current = targetBase;
        targetUpdated = applySm2Grade(targetBase, autoGrade);
        targetGrade = autoGrade;
        onSaveSm2Record(targetUpdated);
      }

      setLastSm2Saved(targetUpdated);
      setLastSm2Grade(targetGrade);
      setEvaluatedSummary({
        total: evaluatedPositionsRef.current.size,
        passed,
        hinted,
        failed,
      });
    } else {
      // Single-position mode: update only the target card record
      const autoGrade = computeAutomaticSm2Grade(mistakesCount, assistedCount);
      const sm2Key = makePositionSm2Key(targetCardFen);
      const baseWithRefs = buildMergedBase(sm2Key, targetSharedMeta);
      preCompletionSm2BaseRef.current = baseWithRefs;
      const updated = applySm2Grade(baseWithRefs, autoGrade);
      setLastSm2Saved(updated);
      setLastSm2Grade(autoGrade);
      onSaveSm2Record(updated);
    }

    // Track daily anti-avalanche cap usage once per SM-2 card reviewed
    if (activePracticeKind === 'sm2' && activeSm2Card) {
      const todayKey = getLocalDateKey();
      const wasNew = activeSm2Card.isNew;
      setDailyUsage((prev) => {
        const baseUsage =
          prev.date === todayKey ? prev : { date: todayKey, newDone: 0, reviewsDone: 0 };
        return {
          date: todayKey,
          newDone: baseUsage.newDone + (wasNew ? 1 : 0),
          reviewsDone: baseUsage.reviewsDone + (wasNew ? 0 : 1),
        };
      });
    }
  }, [
    mode,
    isComplete,
    activeLine,
    playerSide,
    accuracyPct,
    totalScoredActions,
    mistakesCount,
    assistedCount,
    activePracticeKind,
    activeSm2Card,
    activeWeakTarget,
    activeTargetCardFen,
    isFullLineCardSession,
    positionRefsByFen,
    searchIndex.lines,
    sm2Records,
    onRecordProgress,
    onSaveSm2Record,
  ]);

  const handleManualSm2Grade = useCallback(
    (grade: Sm2Grade) => {
      if (!activeLine) return;
      const targetCardFen =
        activePracticeKind === 'sm2' && activeSm2Card
          ? activeSm2Card.normalizedFen
          : activePracticeKind === 'weak' && activeWeakTarget
            ? activeWeakTarget.normalizedFen
            : null;
      if (!targetCardFen) return;

      const sm2Key = makePositionSm2Key(targetCardFen);
      const base =
        preCompletionSm2BaseRef.current ??
        sm2Records[sm2Key] ??
        createInitialSm2Record({
          key: sm2Key,
          kind: 'position',
          lineId: activeLine.id,
          lineIds: activeSm2Card?.lineIds ?? activeWeakTarget?.lineIds,
          chapterLabels: activeSm2Card?.chapterLabels ?? activeWeakTarget?.chapterLabels,
          normalizedFen: sm2Key,
          side: playerSide,
          minPly: activeSm2Card?.minPly ?? positionRefsByFen.get(sm2Key)?.minPly,
        });
      const updated = applySm2Grade(base, grade);
      setLastSm2Saved(updated);
      setLastSm2Grade(grade);
      onSaveSm2Record(updated);
    },
    [
      activeLine,
      activePracticeKind,
      activeSm2Card,
      activeWeakTarget,
      positionRefsByFen,
      playerSide,
      sm2Records,
      onSaveSm2Record,
    ]
  );

  const progressStats = useMemo(() => {
    if (activeBranchNodes && activeBranchNodes.length > 0) {
      const total = activeBranchNodes.length;
      const pct = Math.min(100, Math.round((playedNodes.length / total) * 100));
      return { current: playedNodes.length, total, pct };
    }
    const remaining = countRemainingMainlinePlies(expectedNextNodes);
    const total = playedNodes.length + remaining;
    const pct = total > 0 ? Math.min(100, Math.round((playedNodes.length / total) * 100)) : 100;
    return { current: playedNodes.length, total, pct };
  }, [activeBranchNodes, playedNodes.length, expectedNextNodes]);

  const attemptUserMove = useCallback(
    (from: string, to: string, promotion?: string): boolean => {
      if (mode !== 'session' || !activeLine || isComplete) return false;
      if (currentTurn !== playerSide) return false;
      if (expectedNextNodes.length === 0) return false;

      let legalMove;
      try {
        const chess = new Chess(currentFen);
        legalMove = chess.move({
          from,
          to,
          promotion: promotion as 'q' | 'r' | 'b' | 'n' | undefined,
        });
      } catch {
        return false;
      }
      if (!legalMove) return false;

      const uci = `${legalMove.from}${legalMove.to}${legalMove.promotion ?? ''}`;
      const matchIdx = expectedNextNodes.findIndex((n) => n.uci === uci);

      if (matchIdx === -1) {
        setMistakesCount((c) => c + 1);
        setStreak(0);
        setSelectedSquare(null);
        triggerFlash(from, 'amber');
        setFeedback({
          kind: 'wrong',
          title: 'No es la jugada del repertorio',
          detail: `${legalMove.san} no figura en esta línea de Marin. Inténtalo de nuevo o usa «Pista».`,
        });
        // In full-line card mode, record the failure for batch SM-2 update upon completion.
        // In other modes, persist position-level failure immediately as before.
        const normFen = normalizeFen(currentFen);
        const refMove = expectedNextNodes[0];
        const movePly = refMove ? getMovePly(refMove) : playedNodes.length + 1;
        if (maxTrainingPlies === null || movePly <= maxTrainingPlies) {
          const posKey = makePositionSm2Key(normFen);
          if (isFullLineCardSession) {
            const prevEval = evaluatedPositionsRef.current.get(posKey);
            evaluatedPositionsRef.current.set(posKey, {
              normFen: posKey,
              grade: 'again',
              movePly,
              san: refMove?.san ?? '',
              lineId: activeLine.id,
              hadWrongAttempt: true,
              hadHint: prevEval?.hadHint ?? false,
            });
            setMoveOutcomeByFen((prev) => ({ ...prev, [posKey]: 'fail' }));
          } else {
            const sharedRef = positionRefsByFen.get(posKey);
            const fallbackChapter =
              searchIndex.lines.find((e) => e.line.id === activeLine.id)?.chapterLabel ||
              activeLine.provenance.chapter ||
              activeLine.title;
            const existingPos =
              sm2Records[posKey] ??
              createInitialSm2Record({
                key: posKey,
                kind: 'position',
                lineId: activeLine.id,
                lineIds: sharedRef?.lineIds ?? [activeLine.id],
                chapterLabels: sharedRef?.chapterLabels ?? [fallbackChapter],
                normalizedFen: posKey,
                side: playerSide,
                minPly: sharedRef?.minPly ?? movePly,
              });
            const mergedPos: Sm2Record = {
              ...existingPos,
              key: posKey,
              normalizedFen: posKey,
              lineIds: Array.from(
                new Set(
                  [
                    ...(existingPos.lineIds ?? []),
                    existingPos.lineId,
                    ...(sharedRef?.lineIds ?? []),
                    activeLine.id,
                  ].filter(Boolean)
                )
              ),
              chapterLabels: Array.from(
                new Set(
                  [
                    ...(existingPos.chapterLabels ?? []),
                    ...(sharedRef?.chapterLabels ?? []),
                    fallbackChapter,
                  ].filter(Boolean)
                )
              ),
              minPly:
                existingPos.minPly !== undefined
                  ? Math.min(existingPos.minPly, sharedRef?.minPly ?? movePly)
                  : (sharedRef?.minPly ?? movePly),
            };
            onSaveSm2Record(applySm2Grade(mergedPos, 'again'));
          }
        }
        return false;
      }

      const matchedNode = expectedNextNodes[matchIdx];
      const matchesTargetBranch = Boolean(
        activeBranchNodes &&
          targetNextNode &&
          matchedNode.id === targetNextNode.id
      );
      const isMainline = activeBranchNodes ? matchesTargetBranch : matchIdx === 0;
      const moveComments = collectNodeComments(matchedNode);
      const wasHintAssisted = hintAssistedPlyRef.current === currentFen;

      // Record per-move evaluation for full-line card mode (first try without error/hint = 'good')
      if (isFullLineCardSession) {
        const movePly = getMovePly(matchedNode);
        if (maxTrainingPlies === null || movePly <= maxTrainingPlies) {
          const posKey = makePositionSm2Key(normalizeFen(currentFen));
          const prevEval = evaluatedPositionsRef.current.get(posKey);
          const hadWrong = Boolean(prevEval?.hadWrongAttempt);
          const hadHint = Boolean(prevEval?.hadHint) || wasHintAssisted;
          const nextGrade: Sm2Grade = hadWrong ? 'again' : hadHint ? 'hard' : 'good';
          evaluatedPositionsRef.current.set(posKey, {
            normFen: posKey,
            grade: nextGrade,
            movePly,
            san: matchedNode.san,
            lineId: activeLine.id,
            hadWrongAttempt: hadWrong,
            hadHint,
          });
          setMoveOutcomeByFen((prev) => ({
            ...prev,
            [posKey]: hadWrong ? 'fail' : hadHint ? 'hint' : 'pass',
          }));
        }
      }

      const nextPlayedLen = playedNodes.length + 1;
      setPlayedNodes((prev) => [...prev, matchedNode]);
      setCurrentFen(matchedNode.fullFenAfter);
      setSelectedSquare(null);
      setHintStep(0);
      setHintSquares(null);
      hintAssistedPlyRef.current = null;
      if (!wasHintAssisted) {
        setCorrectCount((c) => c + 1);
        setStreak((s) => s + 1);
      } else {
        setStreak(0);
      }
      triggerFlash(matchedNode.to, 'green');

      // If the player picked a different valid repertoire branch, follow that branch naturally
      if (activeBranchNodes && !matchesTargetBranch) {
        setActiveBranchNodes(null);
      }

      const rawPlayerChildren = getNextChildren(matchedNode);
      const hasMore =
        !isSinglePositionCardMode &&
        (activeBranchNodes && matchesTargetBranch
          ? nextPlayedLen < activeBranchNodes.length &&
            (maxTrainingPlies === null || getMovePly(activeBranchNodes[nextPlayedLen]) <= maxTrainingPlies)
          : rawPlayerChildren.some(
              (c) => maxTrainingPlies === null || getMovePly(c) <= maxTrainingPlies
            ));
      const stoppedByDepth =
        !isSinglePositionCardMode &&
        maxTrainingPlies !== null &&
        rawPlayerChildren.some((c) => getMovePly(c) > maxTrainingPlies);
      setFeedback({
        kind: isMainline ? 'correct' : 'subvariation',
        title: isMainline
          ? `¡Correcto! ${formatMoveNumberPrefix(matchedNode)}${isSinglePositionCardMode ? '' : activeBranchNodes ? ' (variante activa)' : ' (línea principal)'}`
          : `¡Válida! ${formatMoveNumberPrefix(matchedNode)} (subvariante del repertorio)`,
        detail: hasMore
          ? undefined
          : isSinglePositionCardMode
            ? 'Tarjeta resuelta y programada en SM-2.'
            : isFullLineCardSession
              ? 'Línea completada. Actualizando SM-2 de las posiciones evaluadas.'
              : stoppedByDepth
                ? `Profundidad máxima (${maxTrainingMoves} jug.) alcanzada.`
                : 'Has completado esta variante.',
        comments: moveComments,
      });

      if (!hasMore) {
        setIsComplete(true);
      }
      return true;
    },
    [
      mode,
      activeLine,
      isComplete,
      currentTurn,
      playerSide,
      expectedNextNodes,
      currentFen,
      triggerFlash,
      activeBranchNodes,
      targetNextNode,
      playedNodes.length,
      maxTrainingPlies,
      maxTrainingMoves,
      positionRefsByFen,
      searchIndex.lines,
      isFullLineCardSession,
      isSinglePositionCardMode,
      sm2Records,
      onSaveSm2Record,
    ]
  );

  const handlePieceDrop = ({ sourceSquare, targetSquare }: PieceDropHandlerArgs): boolean => {
    if (!targetSquare || sourceSquare === targetSquare) return false;
    if (mode !== 'session' || isComplete || currentTurn !== playerSide) {
      return false;
    }
    const promo = getLegalPromotion(currentFen, sourceSquare, targetSquare);
    if (promo) {
      setPendingPromotion({ from: sourceSquare, to: targetSquare });
      return false;
    }
    return attemptUserMove(sourceSquare, targetSquare);
  };

  const handleSquareClick = ({ square }: SquareHandlerArgs) => {
    if (mode !== 'session' || isComplete || currentTurn !== playerSide) {
      return;
    }
    if (selectedSquare) {
      if (selectedSquare === square) {
        setSelectedSquare(null);
        return;
      }
      const promo = getLegalPromotion(currentFen, selectedSquare, square);
      if (promo) {
        setPendingPromotion({ from: selectedSquare, to: square });
        return;
      }
      if (attemptUserMove(selectedSquare, square)) return;
    }

    try {
      const chess = new Chess(currentFen);
      const piece = chess.get(square as Square);
      if (piece && piece.color === playerSide) {
        setSelectedSquare(square);
      } else {
        setSelectedSquare(null);
      }
    } catch {
      setSelectedSquare(null);
    }
  };

  const handleHint = useCallback(() => {
    if (!targetNextNode || currentTurn !== playerSide || isComplete) return;
    const target = targetNextNode;

    // Step 1: Highlight ONLY the origin square (do NOT reveal destination, legal dots, or move text)
    if (hintStep === 0) {
      setSelectedSquare(null);
      setHintSquares({ from: target.from });
      setHintStep(1);
      setFeedback({
        kind: 'hint',
        title: 'Pista 1/2: observa la casilla de origen marcada',
        detail: 'Pulsa «Pista» o Espacio de nuevo para revelar el destino y la jugada.',
      });
      return;
    }

    // Step 2: Reveal destination square & solution move, and mark as hint-assisted for SM-2
    setSelectedSquare(null);
    setHintSquares({ from: target.from, to: target.to });
    setHintStep(2);
    if (hintAssistedPlyRef.current !== currentFen) {
      hintAssistedPlyRef.current = currentFen;
      setAssistedCount((c) => c + 1);
      setStreak(0);
    }
    if (isFullLineCardSession && activeLine) {
      const movePly = getMovePly(target);
      if (maxTrainingPlies === null || movePly <= maxTrainingPlies) {
        const posKey = makePositionSm2Key(normalizeFen(currentFen));
        const prevEval = evaluatedPositionsRef.current.get(posKey);
        const hadWrong = Boolean(prevEval?.hadWrongAttempt);
        evaluatedPositionsRef.current.set(posKey, {
          normFen: posKey,
          grade: hadWrong ? 'again' : 'hard',
          movePly,
          san: target.san,
          lineId: activeLine.id,
          hadWrongAttempt: hadWrong,
          hadHint: true,
        });
        setMoveOutcomeByFen((prev) => ({
          ...prev,
          [posKey]: hadWrong ? 'fail' : 'hint',
        }));
      }
    }
    setFeedback({
      kind: 'hint',
      title: `Pista 2/2: ${formatMoveNumberPrefix(target)}`,
      detail: 'Jugada marcada como asistida por pista para el cálculo SM-2.',
    });
  }, [
    targetNextNode,
    currentTurn,
    playerSide,
    isComplete,
    hintStep,
    currentFen,
    isFullLineCardSession,
    activeLine,
    maxTrainingPlies,
  ]);

  // Keyboard shortcuts:
  // - Waiting for opponent: ArrowRight, Enter or Space advances to next move
  // - Player turn: Space shows a hint
  // - Completed random session: ArrowRight or Enter launches next random variation
  useEffect(() => {
    if (mode !== 'session') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat) return;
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
      if (isComplete) {
        if (
          isRandomSession &&
          !randomRoundFinished &&
          availableBranches.length > 0 &&
          (e.key === 'ArrowRight' || e.key === 'Enter')
        ) {
          e.preventDefault();
          advanceRandomRound(playerSide, true);
        }
        return;
      }
      if (
        isWaitingForOpponent &&
        (e.key === 'ArrowRight' || e.key === 'Enter' || e.code === 'Space' || e.key === ' ')
      ) {
        e.preventDefault();
        handlePlayOpponentMove();
        return;
      }
      if (e.code === 'Space' || e.key === ' ') {
        e.preventDefault();
        handleHint();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    mode,
    isComplete,
    isRandomSession,
    randomRoundFinished,
    availableBranches.length,
    advanceRandomRound,
    playerSide,
    isWaitingForOpponent,
    handlePlayOpponentMove,
    handleHint,
  ]);

  const handleRevealSolution = () => {
    if (!targetNextNode || currentTurn !== playerSide || isComplete || !activeLine) return;
    const target = targetNextNode;
    const moveComments = collectNodeComments(target);
    const nextPlayedLen = playedNodes.length + 1;
    if (isFullLineCardSession) {
      const movePly = getMovePly(target);
      if (maxTrainingPlies === null || movePly <= maxTrainingPlies) {
        const posKey = makePositionSm2Key(normalizeFen(currentFen));
        const prevEval = evaluatedPositionsRef.current.get(posKey);
        const hadWrong = Boolean(prevEval?.hadWrongAttempt);
        evaluatedPositionsRef.current.set(posKey, {
          normFen: posKey,
          grade: hadWrong ? 'again' : 'hard',
          movePly,
          san: target.san,
          lineId: activeLine.id,
          hadWrongAttempt: hadWrong,
          hadHint: true,
        });
        setMoveOutcomeByFen((prev) => ({
          ...prev,
          [posKey]: hadWrong ? 'fail' : 'hint',
        }));
      }
    }
    setPlayedNodes((prev) => [...prev, target]);
    setCurrentFen(target.fullFenAfter);
    setSelectedSquare(null);
    setHintStep(0);
    setHintSquares(null);
    if (hintAssistedPlyRef.current !== currentFen) {
      setAssistedCount((c) => c + 1);
    }
    hintAssistedPlyRef.current = null;
    setStreak(0);
    triggerFlash(target.to, 'green');

    const rawRevealChildren = getNextChildren(target);
    const hasMore =
      !isSinglePositionCardMode &&
      (activeBranchNodes
        ? nextPlayedLen < activeBranchNodes.length &&
          (maxTrainingPlies === null || getMovePly(activeBranchNodes[nextPlayedLen]) <= maxTrainingPlies)
        : rawRevealChildren.some(
            (c) => maxTrainingPlies === null || getMovePly(c) <= maxTrainingPlies
          ));
    const stoppedByDepth =
      !isSinglePositionCardMode &&
      maxTrainingPlies !== null &&
      rawRevealChildren.some((c) => getMovePly(c) > maxTrainingPlies);
    setFeedback({
      kind: 'revealed',
      title: `Solución: ${formatMoveNumberPrefix(target)} (contada como ayudada)`,
      detail: hasMore
        ? undefined
        : stoppedByDepth
          ? `Profundidad máxima (${maxTrainingMoves} jug.) alcanzada.`
          : 'Fin de la variante.',
      comments: moveComments,
    });
    if (!hasMore) {
      setIsComplete(true);
    }
  };

  const handleRepeatLine = () => {
    if (!activeLine) return;
    if (activePracticeKind === 'sm2' && activeSm2Card) {
      launchSm2Card(activeSm2Card, activeSessionMode);
      return;
    }
    if (activePracticeKind === 'weak' && activeWeakTarget) {
      launchWeakItem(activeWeakTarget, weakQueueIndex, activeSessionMode);
      return;
    }
    if (isRandomSession && activeRandomBranchRef.current) {
      randomCompletedKeysRef.current.delete(activeRandomBranchRef.current.key);
      setRandomRoundFinished(false);
    }
    const retryBranchNodes = isRandomSession
      ? (activeRandomBranchRef.current?.nodes ?? activeBranchNodes)
      : activeBranchNodes;
    startSession(
      activeLine,
      playerSide,
      activeStartNodeId,
      activeStartNodeId ? 0 : startPlyOffset,
      {
        branchNodes: retryBranchNodes,
        fromRandom: isRandomSession,
        practiceKind: activePracticeKind,
        sessionMode: activeSessionMode,
      }
    );
  };

  const handleBackToSelector = () => {
    clearTimers();
    setMode('select');
    setIsComplete(false);
  };

  const handleSetCardSuspended = useCallback(
    (card: { key: string; normalizedFen: string; side: 'w' | 'b'; lineId: string; lineIds?: string[]; chapterLabels?: string[]; minPly?: number }, suspended: boolean) => {
      const key = makePositionSm2Key(card.normalizedFen);
      const existing =
        sm2Records[key] ??
        createInitialSm2Record({
          key,
          kind: 'position',
          lineId: card.lineId,
          lineIds: card.lineIds,
          chapterLabels: card.chapterLabels,
          normalizedFen: key,
          side: card.side,
          minPly: card.minPly,
        });
      onSaveSm2Record({
        ...existing,
        key,
        normalizedFen: key,
        suspended,
        updatedAt: new Date().toISOString(),
      });
    },
    [sm2Records, onSaveSm2Record]
  );

  const handleClearCriticalFlag = useCallback(
    (card: Sm2PositionCardItem) => {
      const key = makePositionSm2Key(card.normalizedFen);
      const existing = sm2Records[key];
      if (!existing) return;
      onSaveSm2Record({
        ...existing,
        isCritical: false,
        consecutiveLapses: 0,
        nextReview: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    },
    [sm2Records, onSaveSm2Record]
  );

  const handleSuspendCurrentPosition = useCallback(() => {
    if (!activeLine) return;
    const targetFen =
      activePracticeKind === 'sm2' && activeSm2Card
        ? activeSm2Card.normalizedFen
        : activePracticeKind === 'weak' && activeWeakTarget
          ? activeWeakTarget.normalizedFen
          : currentFen;
    if (!targetFen) return;
    const normFen = normalizeFen(targetFen);
    const sharedRef = positionRefsByFen.get(normFen);
    handleSetCardSuspended(
      {
        key: normFen,
        normalizedFen: normFen,
        side: playerSide,
        lineId: activeLine.id,
        lineIds: activeSm2Card?.lineIds ?? activeWeakTarget?.lineIds ?? sharedRef?.lineIds,
        chapterLabels:
          activeSm2Card?.chapterLabels ?? activeWeakTarget?.chapterLabels ?? sharedRef?.chapterLabels,
        minPly: activeSm2Card?.minPly ?? sharedRef?.minPly,
      },
      true
    );

    if (activePracticeKind === 'sm2') {
      const next = sm2DueCards.find((c) => c.key !== normFen);
      if (next) {
        launchSm2Card(next);
      } else {
        setMode('select');
        setIsComplete(false);
      }
      return;
    }

    setFeedback({
      kind: 'hint',
      title: 'Posición suspendida',
      detail: 'No se volverá a preguntar en SM-2. Puedes reactivarla en la pestaña «Suspendidas».',
    });
  }, [
    activeLine,
    activePracticeKind,
    activeSm2Card,
    activeWeakTarget,
    currentFen,
    positionRefsByFen,
    playerSide,
    handleSetCardSuspended,
    sm2DueCards,
    launchSm2Card,
  ]);

  const legalMovesFromSelected = useMemo(() => {
    if (!selectedSquare || mode !== 'session' || currentTurn !== playerSide || isComplete) {
      return [];
    }
    try {
      const chess = new Chess(currentFen);
      return chess.moves({ square: selectedSquare as Square, verbose: true });
    } catch {
      return [];
    }
  }, [currentFen, selectedSquare, mode, currentTurn, playerSide, isComplete]);

  const squareStyles = useMemo(() => {
    const styles: Record<string, React.CSSProperties> = {};
    if (currentNode) {
      styles[currentNode.from] = { backgroundColor: 'rgba(201, 164, 98, 0.25)' };
      styles[currentNode.to] = { backgroundColor: 'rgba(201, 164, 98, 0.36)' };
    }
    if (hintSquares?.from) {
      styles[hintSquares.from] = {
        backgroundColor: 'rgba(201, 164, 98, 0.52)',
        boxShadow: 'inset 0 0 0 2px #E8D2A7',
      };
    }
    if (hintSquares?.to) {
      styles[hintSquares.to] = {
        backgroundColor: 'rgba(95, 184, 138, 0.44)',
        boxShadow: 'inset 0 0 0 2px #8ED0AC',
      };
    }
    if (selectedSquare && selectedSquare !== hintSquares?.from && selectedSquare !== hintSquares?.to) {
      styles[selectedSquare] = { backgroundColor: 'rgba(95, 184, 138, 0.38)' };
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
    if (flashSquare) {
      styles[flashSquare.sq] = {
        backgroundColor:
          flashSquare.color === 'green'
            ? 'rgba(95, 184, 138, 0.58)'
            : 'rgba(217, 140, 95, 0.56)',
      };
    }
    return styles;
  }, [currentNode, hintSquares, selectedSquare, legalMovesFromSelected, flashSquare]);

  // Only show PAST moves — never leak future PGN moves!
  const playedMoveTokens = useMemo(() => {
    const targetNorm = activeTargetCardFen ? makePositionSm2Key(activeTargetCardFen) : null;
    return playedNodes.map((n, idx) => {
      const prefix =
        n.turn === 'w' ? `${n.moveNumber}. ` : idx === 0 ? `${n.moveNumber}... ` : '';
      const beforeNorm = n.fenBefore ? normalizeFen(n.fenBefore) : null;
      const isTargetMove = Boolean(targetNorm && beforeNorm === targetNorm);
      const outcome = beforeNorm ? moveOutcomeByFen[beforeNorm] : undefined;
      return {
        id: n.id,
        label: `${prefix}${n.san}`,
        isPlayerMove: n.turn === playerSide,
        isTargetMove,
        outcome,
      };
    });
  }, [playedNodes, activeTargetCardFen, moveOutcomeByFen, playerSide]);

  const targetMoveAlreadyPlayed = useMemo(
    () => playedMoveTokens.some((t) => t.isTargetMove),
    [playedMoveTokens]
  );

  const isCurrentlyAtTargetPosition = useMemo(() => {
    if (!activeTargetCardFen || !currentFen || isComplete) return false;
    return (
      currentTurn === playerSide &&
      normalizeFen(currentFen) === makePositionSm2Key(activeTargetCardFen)
    );
  }, [activeTargetCardFen, currentFen, isComplete, currentTurn, playerSide]);

  const activeTargetMoveNumber = useMemo(() => {
    if (activePracticeKind === 'sm2' && activeSm2Card) {
      return Math.ceil(activeSm2Card.minPly / 2);
    }
    if (activePracticeKind === 'weak' && activeWeakTarget?.startNode) {
      return activeWeakTarget.startNode.turn === 'b'
        ? activeWeakTarget.startNode.moveNumber + 1
        : activeWeakTarget.startNode.moveNumber;
    }
    if (activePracticeKind === 'weak' && activeWeakTarget) {
      return 1;
    }
    return null;
  }, [activePracticeKind, activeSm2Card, activeWeakTarget]);

  const activeLineMeta = useMemo(() => {
    if (!activeLine) return null;
    return searchIndex.lines.find((e) => e.line.id === activeLine.id) ?? null;
  }, [searchIndex.lines, activeLine]);

  // Empty library state
  if (lines.length === 0) {
    return (
      <div className="study-scroll min-h-0 flex-1 overflow-y-auto px-5 py-10 lg:px-10">
        <div className="mx-auto max-w-xl rounded-lg border border-white/[0.08] bg-[#15181E] p-10 text-center">
          <Dumbbell className="mx-auto h-7 w-7 text-[#C9A462]" aria-hidden="true" />
          <h1 className="mt-3 font-serif text-[22px] font-semibold text-[#ECEEF2]">
            Aún no hay variantes para entrenar
          </h1>
          <p className="mt-1.5 text-[13px] text-[#8F98AB]">
            Importa e incorpora capítulos en la Biblioteca de Marin para memorizar sus líneas y subvariantes sobre el tablero.
          </p>
          <button
            type="button"
            onClick={onGoToLibrary}
            className="mt-5 inline-flex items-center gap-2 rounded-md bg-[#C9A462] px-4 py-2 text-[12.5px] font-semibold text-[#111317] hover:bg-[#D8B779]"
          >
            Ir a la Biblioteca de Marin
          </button>
        </div>
      </div>
    );
  }

  // Selector mode
  if (mode === 'select' || !activeLine) {
    const selectedProgress = chosenLineEntry
      ? trainingProgress[`${chosenLineEntry.line.id}:${playerSide}`]
      : undefined;
    const todayPick = rankLinesForReview(lines, trainingProgress, lineMeta)[0] ?? null;

    return (
      <div className="study-scroll min-h-0 flex-1 overflow-y-auto px-5 py-8 lg:px-10">
        <div className="mx-auto max-w-[980px] space-y-6">
          <div className="flex flex-wrap items-end justify-between gap-4 border-b border-white/[0.08] pb-4">
            <div>
              <h1 className="font-serif text-[28px] font-semibold tracking-tight text-[#ECEEF2]">
                Entrenar repertorio
              </h1>
              <p className="mt-1 text-[13.5px] text-[#8F98AB]">
                Elige una variante de Marin, tu bando y el punto de inicio. Durante la sesión puedes pulsar <kbd className="rounded border border-white/[0.16] bg-[#161920] px-1.5 py-0.5 font-mono text-[11px] text-[#D4D9E4]">Espacio</kbd> para pedir una pista.
              </p>
            </div>

            {todayPick && (
              <button
                type="button"
                onClick={() => startSession(todayPick.line, todayPick.side, null, 0)}
                className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-md bg-[#C9A462] px-4 py-2.5 text-[13px] font-semibold text-[#111317] transition-colors hover:bg-[#D8B779] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A462]/80"
              >
                <CalendarClock className="h-4 w-4" aria-hidden="true" />
                <span>Repasar hoy</span>
              </button>
            )}
          </div>

          {/* Primary tabs: Entrenar | Progreso e historial */}
          <div
            role="tablist"
            aria-label="Vistas del módulo de entrenamiento"
            className="flex w-full items-center gap-1 border-b border-white/[0.08]"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mainTab === 'train'}
              onClick={() => setMainTab('train')}
              className={`relative inline-flex items-center gap-2 whitespace-nowrap px-4 py-2.5 text-[13.5px] font-semibold transition-colors ${
                mainTab === 'train'
                  ? 'text-[#F4EBD7]'
                  : 'text-[#8F98AB] hover:text-[#ECEEF2]'
              }`}
            >
              <Dumbbell className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>Entrenar</span>
              {mainTab === 'train' && (
                <span
                  aria-hidden="true"
                  className="absolute inset-x-0 bottom-0 h-[2px] bg-[#C9A462]"
                />
              )}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={mainTab === 'progress'}
              onClick={() => setMainTab('progress')}
              className={`relative inline-flex items-center gap-2 whitespace-nowrap px-4 py-2.5 text-[13.5px] font-semibold transition-colors ${
                mainTab === 'progress'
                  ? 'text-[#F4EBD7]'
                  : 'text-[#8F98AB] hover:text-[#ECEEF2]'
              }`}
            >
              <BarChart3 className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>Progreso e historial</span>
              {Object.keys(trainingProgress).length > 0 && (
                <span className="rounded bg-white/[0.07] px-1.5 py-0.5 font-mono text-[10.5px] tabular-nums text-[#9BA3B4]">
                  {Object.keys(trainingProgress).length}
                </span>
              )}
              {mainTab === 'progress' && (
                <span
                  aria-hidden="true"
                  className="absolute inset-x-0 bottom-0 h-[2px] bg-[#C9A462]"
                />
              )}
            </button>
          </div>

          {mainTab === 'train' && (
          <>
          {/* Training Mode Selector: Repaso normal | Repetición espaciada (SM-2) | Puntos débiles */}
          <div
            role="tablist"
            aria-label="Modo de entrenamiento"
            className="grid grid-cols-1 gap-2 sm:grid-cols-3"
          >
            <button
              type="button"
              role="tab"
              aria-selected={practiceMode === 'normal'}
              onClick={() => setPracticeMode('normal')}
              className={`flex items-center justify-between gap-2 rounded-lg border px-4 py-3 text-left transition-colors ${
                practiceMode === 'normal'
                  ? 'border-[#C9A462]/60 bg-[#C9A462]/14 text-[#F4EBD7]'
                  : 'border-white/[0.08] bg-[#15181E] text-[#9BA3B4] hover:border-white/[0.16] hover:text-[#ECEEF2]'
              }`}
            >
              <span className="inline-flex items-center gap-2 text-[13px] font-semibold">
                <Dumbbell className="h-4 w-4 shrink-0" aria-hidden="true" />
                Repaso normal
              </span>
              <span className="font-mono text-[11px] tabular-nums opacity-80">
                {activePoolLines.length}
              </span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={practiceMode === 'sm2'}
              onClick={() => setPracticeMode('sm2')}
              className={`flex items-center justify-between gap-2 rounded-lg border px-4 py-3 text-left transition-colors ${
                practiceMode === 'sm2'
                  ? 'border-[#C9A462]/60 bg-[#C9A462]/14 text-[#F4EBD7]'
                  : 'border-white/[0.08] bg-[#15181E] text-[#9BA3B4] hover:border-white/[0.16] hover:text-[#ECEEF2]'
              }`}
            >
              <span className="inline-flex items-center gap-2 text-[13px] font-semibold">
                <CalendarClock className="h-4 w-4 shrink-0" aria-hidden="true" />
                Repetición espaciada (SM-2)
              </span>
              <span
                className={`rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${
                  sm2DueCards.length > 0
                    ? 'bg-[#C9A462]/25 text-[#F4EBD7]'
                    : 'bg-white/[0.06] text-[#8F98AB]'
                }`}
              >
                {sm2DueCards.length}
              </span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={practiceMode === 'weak'}
              onClick={() => setPracticeMode('weak')}
              className={`flex items-center justify-between gap-2 rounded-lg border px-4 py-3 text-left transition-colors ${
                practiceMode === 'weak'
                  ? 'border-[#D98C5F]/60 bg-[#D98C5F]/14 text-[#F0B896]'
                  : 'border-white/[0.08] bg-[#15181E] text-[#9BA3B4] hover:border-white/[0.16] hover:text-[#ECEEF2]'
              }`}
            >
              <span className="inline-flex items-center gap-2 text-[13px] font-semibold">
                <Target className="h-4 w-4 shrink-0" aria-hidden="true" />
                Puntos débiles
              </span>
              <span
                className={`rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${
                  weakPoints.length > 0
                    ? 'bg-[#D98C5F]/25 text-[#F0B896]'
                    : 'bg-white/[0.06] text-[#8F98AB]'
                }`}
              >
                {weakPoints.length}
              </span>
            </button>
          </div>

          <section className="space-y-4 rounded-lg border border-white/[0.08] bg-[#15181E] p-5 lg:p-6">
            {/* Always-visible top action bar with pool/line summary and primary Start CTA */}
            {practiceMode === 'normal' && isRandomModeSelected && availableBranches.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.07] pb-4">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-[#9BA3B4]">
                  <Shuffle className="h-3.5 w-3.5 text-[#C9A462]" aria-hidden="true" />
                  <span className="font-medium text-[#ECEEF2]">
                    {selectedLineIds.size > 1
                      ? `${selectedLineIds.size} líneas seleccionadas`
                      : 'Modo aleatorio'}
                  </span>
                  <span className="text-[#4F5666]" aria-hidden="true">·</span>
                  <span>
                    {availableBranches.length}{' '}
                    {availableBranches.length === 1
                      ? 'variante única'
                      : 'variantes únicas'}
                    {allPoolBranches.length > dedupedPoolBranches.length && (
                      <span className="text-[#6E7789]">
                        {' '}
                        (de {allPoolBranches.length} subramas)
                      </span>
                    )}
                  </span>
                  <span className="text-[#4F5666]" aria-hidden="true">·</span>
                  <span>
                    {maxTrainingMoves > 0 ? `Hasta jug. ${maxTrainingMoves}` : 'Línea completa'}
                  </span>
                  <span className="text-[#4F5666]" aria-hidden="true">·</span>
                  <span>Ronda sin repetir</span>
                </div>

                <button
                  type="button"
                  onClick={() => startRandomSession(playerSide)}
                  className="inline-flex shrink-0 items-center gap-2 rounded-md bg-[#C9A462] px-4 py-2 text-[13px] font-semibold text-[#111317] transition-colors hover:bg-[#D8B779]"
                >
                  <Shuffle className="h-4 w-4" aria-hidden="true" />
                  {selectedLineIds.size > 1
                    ? `Entrenar selección (${selectedLineIds.size})`
                    : 'Comenzar aleatorio'}
                </button>
              </div>
            )}

            {practiceMode === 'normal' &&
              isRandomModeSelected &&
              availableBranches.length === 0 &&
              allPoolBranches.length > 0 &&
              hiddenCountForScope > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.07] pb-4 text-[12px] text-[#9BA3B4]">
                  <span className="inline-flex items-center gap-2">
                    <EyeOff className="h-3.5 w-3.5 text-[#C9A462]" aria-hidden="true" />
                    Todas las variantes de este capítulo están marcadas como completadas ({hiddenCountForScope}).
                  </span>
                  <button
                    type="button"
                    onClick={() => setHiddenModalOpen(true)}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[#C9A462]/45 bg-[#C9A462]/12 px-3 py-1.5 text-[12px] font-medium text-[#F4EBD7] transition-colors hover:bg-[#C9A462]/20"
                  >
                    Ver / Reactivar
                  </button>
                </div>
              )}

            {practiceMode === 'normal' && !isRandomModeSelected && chosenLineEntry && (
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.07] pb-4">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-[#9BA3B4]">
                  <span
                    className="font-semibold"
                    style={{ color: chosenLineEntry.volumeAccent }}
                  >
                    {chosenLineEntry.volumeLabel}
                  </span>
                  <span className="text-[#4F5666]" aria-hidden="true">·</span>
                  <span>{chosenLineEntry.line.stats.totalMoves} jugadas</span>
                  <span className="text-[#4F5666]" aria-hidden="true">·</span>
                  <span className={getMasteryMeta(lineMeta[chosenLineEntry.line.id]?.mastery).textClass}>
                    {getMasteryMeta(lineMeta[chosenLineEntry.line.id]?.mastery).label}
                  </span>
                  {lineMeta[chosenLineEntry.line.id]?.favorite && (
                    <Star
                      className="h-3.5 w-3.5 fill-[#C9A462] text-[#C9A462]"
                      aria-label="Favorita"
                    />
                  )}
                  {selectedProgress && (
                    <>
                      <span className="text-[#4F5666]" aria-hidden="true">·</span>
                      <span className="text-[#8ED0AC]">
                        Mejor: {selectedProgress.bestAccuracy}%
                      </span>
                      <span className="text-[#4F5666]" aria-hidden="true">·</span>
                      <span>
                        Último repaso: {formatPracticeDate(selectedProgress.lastPracticedAt)}
                      </span>
                    </>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {availableBranches.length > 1 && (
                    <button
                      type="button"
                      onClick={() => startRandomSession(playerSide)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.14] bg-[#161920] px-3 py-2 text-[12.5px] font-medium text-[#ECEEF2] transition-colors hover:border-[#C9A462]/50 hover:text-[#F4EBD7]"
                    >
                      <Shuffle className="h-3.5 w-3.5 text-[#C9A462]" aria-hidden="true" />
                      Rotar ramas ({availableBranches.length})
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      startSession(chosenLineEntry.line, playerSide, null, startPlyOffset)
                    }
                    className="inline-flex shrink-0 items-center gap-2 rounded-md bg-[#C9A462] px-4 py-2 text-[13px] font-semibold text-[#111317] transition-colors hover:bg-[#D8B779]"
                  >
                    <Play className="h-4 w-4" aria-hidden="true" />
                    Comenzar entrenamiento
                  </button>
                </div>
              </div>
            )}

            {practiceMode === 'sm2' && (
              <div className="flex flex-col items-center justify-center rounded-lg border border-white/[0.08] bg-[#111419] px-5 py-8 text-center">
                {sm2DueCards.length === 0 ? (
                  <div className="space-y-1.5">
                    <p className="font-serif text-[26px] font-semibold tracking-tight text-[#9ED8B9]">
                      {sm2CardStats.totalDueReviewsBeforeCap > 0 ||
                      sm2CardStats.totalNewEligibleBeforeCap > 0
                        ? '¡Meta diaria completada!'
                        : '¡Todo al día hoy!'}
                    </p>
                    <p className="text-[13px] text-[#8F98AB]">
                      {sm2CardStats.totalDueReviewsBeforeCap > 0 ||
                      sm2CardStats.totalNewEligibleBeforeCap > 0
                        ? 'El resto queda guardado para mañana sin penalización.'
                        : 'No quedan tarjetas pendientes en tus capítulos activos.'}
                    </p>
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    <p className="font-serif text-[32px] font-semibold leading-tight tracking-tight text-[#ECEEF2] sm:text-[36px]">
                      <span className="font-mono tabular-nums text-[#E8C98A]">
                        {sm2DueCards.length}
                      </span>{' '}
                      {sm2DueCards.length === 1 ? 'tarjeta para hoy' : 'tarjetas para hoy'}
                    </p>
                    <p className="text-[13.5px] text-[#8F98AB]">
                      {sm2CardStats.dueReviewCards.length}{' '}
                      {sm2CardStats.dueReviewCards.length === 1 ? 'repaso' : 'repasos'}
                      {!onlyDueReviews && (
                        <>
                          {' '}· {sm2CardStats.dueNewCards.length}{' '}
                          {sm2CardStats.dueNewCards.length === 1 ? 'nueva' : 'nuevas'}
                        </>
                      )}
                    </p>
                  </div>
                )}

                {sm2DueCards.length > 0 && (
                  <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
                    <button
                      type="button"
                      onClick={() => startSm2Queue(sm2DueCards, null)}
                      className="inline-flex shrink-0 items-center gap-2 rounded-md bg-[#C9A462] px-5 py-2.5 text-[13.5px] font-semibold text-[#111317] transition-colors hover:bg-[#D8B779]"
                    >
                      <CalendarClock className="h-4 w-4" aria-hidden="true" />
                      Empezar repaso SM-2
                    </button>
                    {sm2DueCards.length > 1 && (
                      <button
                        type="button"
                        onClick={() => startSm2Queue(sm2DueCards, Math.min(10, sm2DueCards.length))}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[#C9A462]/45 bg-[#C9A462]/12 px-4 py-2.5 text-[13px] font-semibold text-[#F4EBD7] transition-colors hover:bg-[#C9A462]/22"
                      >
                        <Zap className="h-3.5 w-3.5 text-[#E8C98A]" aria-hidden="true" />
                        Sesión corta ({Math.min(10, sm2DueCards.length)})
                      </button>
                    )}
                  </div>
                )}

                <div className="mt-5">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={onlyDueReviews}
                    onClick={() => setOnlyDueReviews((v) => !v)}
                    className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-[11.5px] font-medium transition-colors ${
                      onlyDueReviews
                        ? 'border-[#C9A462]/55 bg-[#C9A462]/16 text-[#F4EBD7]'
                        : 'border-white/[0.1] bg-[#0F1115] text-[#9BA3B4] hover:border-white/[0.2] hover:text-[#ECEEF2]'
                    }`}
                  >
                    <span
                      className={`inline-flex h-3.5 w-6 items-center rounded-full p-0.5 transition-colors ${
                        onlyDueReviews ? 'justify-end bg-[#C9A462]' : 'justify-start bg-white/[0.16]'
                      }`}
                      aria-hidden="true"
                    >
                      <span className="h-2.5 w-2.5 rounded-full bg-[#111317]" />
                    </span>
                    <span className="whitespace-nowrap">Solo repasos vencidos (sin nuevas)</span>
                  </button>
                </div>
              </div>
            )}

            {practiceMode === 'normal' && (
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="train-volume"
                  className="mb-1 block text-[11.5px] text-[#8F98AB]"
                >
                  Volumen
                </label>
                <select
                  id="train-volume"
                  value={selectedVolumeId}
                  onChange={(e) => {
                    setSelectedVolumeId(e.target.value);
                    setSelectedChapterKey('all');
                    setSelectedLineIds(new Set());
                    setStartPlyOffset(0);
                  }}
                  className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2.5 py-2 text-[13px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                >
                  <option value="all">Todos los volúmenes</option>
                  {volumeOptions.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label
                    htmlFor="train-chapter"
                    className="block text-[11.5px] text-[#8F98AB]"
                  >
                    Capítulo
                  </label>
                  {hiddenCountForScope > 0 && (
                    <button
                      type="button"
                      onClick={() => setHiddenModalOpen(true)}
                      className="inline-flex items-center gap-1 rounded border border-white/[0.12] bg-[#161920] px-1.5 py-0.5 text-[10.5px] font-medium text-[#C8D0DF] transition-colors hover:border-[#C9A462]/50 hover:text-[#F4EBD7]"
                    >
                      <EyeOff className="h-3 w-3 text-[#C9A462]" aria-hidden="true" />
                      <span>Ocultas ({hiddenCountForScope})</span>
                    </button>
                  )}
                </div>
                <select
                  id="train-chapter"
                  value={selectedChapterKey}
                  onChange={(e) => {
                    setSelectedChapterKey(e.target.value);
                    setSelectedLineIds(new Set());
                    setStartPlyOffset(0);
                  }}
                  className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2.5 py-2 text-[13px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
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

              <div className="sm:col-span-2">
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[11.5px] text-[#8F98AB]">
                      Variantes / Líneas ({availableLines.length})
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 font-mono text-[10.5px] font-medium tabular-nums ${
                        selectedLineIds.size > 0
                          ? 'bg-[#C9A462]/20 text-[#F4EBD7]'
                          : 'bg-white/[0.06] text-[#8F98AB]'
                      }`}
                    >
                      {selectedLineIds.size === 0
                        ? `Todas (${availableLines.length})`
                        : selectedLineIds.size === 1
                          ? '1 línea seleccionada'
                          : `${selectedLineIds.size} líneas seleccionadas`}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                    <button
                      type="button"
                      onClick={selectAllAvailableLines}
                      disabled={
                        availableLines.length === 0 ||
                        selectedLineIds.size === availableLines.length
                      }
                      className="rounded px-1.5 py-0.5 text-[#C9A462] transition-colors hover:bg-[#C9A462]/12 hover:text-[#F4EBD7] disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      Seleccionar todas
                    </button>
                    <span className="text-[#454D5C]" aria-hidden="true">·</span>
                    <button
                      type="button"
                      onClick={selectUnder90Lines}
                      disabled={under90LineIds.length === 0}
                      title="Marcar todas las variantes con menos del 90% de acierto o sin porcentaje registrado"
                      className="rounded px-1.5 py-0.5 text-[#D8B779] transition-colors hover:bg-[#C9A462]/12 hover:text-[#F4EBD7] disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      Solo &lt; 90%
                    </button>
                    <span className="text-[#454D5C]" aria-hidden="true">·</span>
                    <button
                      type="button"
                      onClick={clearLineSelection}
                      disabled={selectedLineIds.size === 0}
                      className="rounded px-1.5 py-0.5 text-[#9BA3B4] transition-colors hover:bg-white/[0.06] hover:text-[#ECEEF2] disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      Limpiar selección
                    </button>
                  </div>
                </div>

                <div
                  role="group"
                  aria-label="Selección múltiple de variantes y líneas"
                  className="study-scroll max-h-[210px] divide-y divide-white/[0.05] overflow-y-auto rounded-md border border-white/[0.1] bg-[#0F1115]"
                >
                  {availableLines.length === 0 ? (
                    <div className="px-3 py-4 text-center text-[12px] text-[#7C8699]">
                      No hay líneas en el volumen / capítulo seleccionado.
                    </div>
                  ) : (
                    availableLines.map((entry) => {
                      const isChecked = selectedLineIds.has(entry.line.id);
                      const p = trainingProgress[`${entry.line.id}:${playerSide}`];
                      const dueCountForLine = dueCardsCountByLineId.get(entry.line.id) ?? 0;
                      return (
                        <button
                          key={entry.line.id}
                          type="button"
                          role="checkbox"
                          aria-checked={isChecked}
                          onClick={() => toggleLineSelection(entry.line.id)}
                          className={`flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12.5px] transition-colors ${
                            isChecked
                              ? 'bg-[#C9A462]/12 text-[#F4EBD7]'
                              : 'text-[#C8D0DF] hover:bg-white/[0.04]'
                          }`}
                        >
                          <span
                            aria-hidden="true"
                            className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] border transition-colors ${
                              isChecked
                                ? 'border-[#C9A462] bg-[#C9A462] text-[#111317]'
                                : 'border-white/[0.22] bg-[#161920]'
                            }`}
                          >
                            {isChecked && <Check className="h-3 w-3 stroke-[3]" />}
                          </span>

                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                              <span
                                className="shrink-0 text-[11px] font-semibold"
                                style={{ color: entry.volumeAccent }}
                              >
                                {entry.volumeLabel}
                              </span>
                              <span className="text-[#4F5666]" aria-hidden="true">·</span>
                              <span className="truncate font-medium">
                                {entry.chapterLabel} — {entry.eventLabel}
                              </span>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-2 font-mono text-[10.5px] tabular-nums text-[#7C8699]">
                            <span>{entry.line.stats.totalMoves} jug.</span>
                            {p && (
                              <span className="text-[#8ED0AC]">{p.bestAccuracy}%</span>
                            )}
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>

                {selectedLineIds.size === 0 && availableLines.length > 0 && (
                  <p className="mt-1.5 text-[11.5px] text-[#7C8699]">
                    Sin selección específica se entrenan todas las líneas del capítulo / volumen actual.
                  </p>
                )}
              </div>

              <div>
                <span className="mb-1.5 block text-[11.5px] text-[#8F98AB]">
                  Bando que practico
                </span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setPlayerSide('w')}
                    className={`flex-1 rounded border px-3 py-2 text-[12.5px] font-medium transition-colors ${
                      playerSide === 'w'
                        ? 'border-[#C9A462]/60 bg-[#C9A462]/15 text-[#F4EBD7]'
                        : 'border-white/[0.1] bg-[#0F1115] text-[#9BA3B4] hover:text-[#ECEEF2]'
                    }`}
                  >
                    Jugar con Blancas
                  </button>
                  <button
                    type="button"
                    onClick={() => setPlayerSide('b')}
                    className={`flex-1 rounded border px-3 py-2 text-[12.5px] font-medium transition-colors ${
                      playerSide === 'b'
                        ? 'border-[#C9A462]/60 bg-[#C9A462]/15 text-[#F4EBD7]'
                        : 'border-white/[0.1] bg-[#0F1115] text-[#9BA3B4] hover:text-[#ECEEF2]'
                    }`}
                  >
                    Jugar con Negras
                  </button>
                </div>
              </div>

              <div>
                <span className="mb-1.5 block text-[11.5px] text-[#8F98AB]">
                  Profundidad máxima
                </span>
                <div
                  role="radiogroup"
                  aria-label="Profundidad máxima de entrenamiento"
                  className="flex gap-1"
                >
                  {MAX_MOVES_OPTIONS.map((opt) => {
                    const active = maxTrainingMoves === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        onClick={() => setMaxTrainingMoves(opt.value)}
                        title={opt.label}
                        className={`flex-1 whitespace-nowrap rounded border px-2 py-2 text-[12px] font-medium transition-colors max-md:min-h-[38px] max-md:px-1.5 ${
                          active
                            ? 'border-[#C9A462]/60 bg-[#C9A462]/15 text-[#F4EBD7]'
                            : 'border-white/[0.1] bg-[#0F1115] text-[#9BA3B4] hover:border-white/[0.2] hover:text-[#ECEEF2]'
                        }`}
                      >
                        {opt.shortLabel}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Collapsible Ajustes avanzados (closed by default) */}
              <div className="sm:col-span-2 overflow-hidden rounded-md border border-white/[0.08] bg-[#101319]">
                <button
                  type="button"
                  onClick={() => setAdvancedOpen((v) => !v)}
                  aria-expanded={advancedOpen}
                  className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-white/[0.03]"
                >
                  <span className="inline-flex items-center gap-2 text-[12px] font-medium text-[#D4D9E4]">
                    <SlidersHorizontal className="h-3.5 w-3.5 text-[#8F98AB]" aria-hidden="true" />
                    <span>Ajustes avanzados</span>
                  </span>
                  <span className="flex min-w-0 items-center gap-2 text-[11px] text-[#7C8699]">
                    <span className="hidden truncate font-mono tabular-nums sm:inline">
                      {isRandomModeSelected
                        ? 'Desde la jugada 1'
                        : startOptions.find((o) => o.plyOffset === startPlyOffset)?.label ?? 'Desde la jugada 1'}
                    </span>
                    <ChevronDown
                      className={`h-3.5 w-3.5 shrink-0 transition-transform ${
                        advancedOpen ? 'rotate-180 text-[#C9A462]' : ''
                      }`}
                      aria-hidden="true"
                    />
                  </span>
                </button>

                {advancedOpen && (
                  <div className="space-y-3 border-t border-white/[0.07] px-3.5 py-3">
                    <div>
                      <label
                        htmlFor="train-start-move"
                        className="mb-1 block text-[11.5px] text-[#8F98AB]"
                      >
                        Punto de inicio
                      </label>
                      <select
                        id="train-start-move"
                        value={isRandomModeSelected ? 0 : startPlyOffset}
                        disabled={isRandomModeSelected}
                        onChange={(e) => setStartPlyOffset(Number.parseInt(e.target.value, 10) || 0)}
                        className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2.5 py-1.5 text-[12.5px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none disabled:cursor-not-allowed disabled:opacity-55"
                      >
                        {isRandomModeSelected ? (
                          <option value={0}>
                            {selectedLineIds.size > 1
                              ? `Desde la jugada 1 (${selectedLineIds.size} líneas seleccionadas)`
                              : 'Desde la jugada 1 (variante aleatoria)'}
                          </option>
                        ) : (
                          startOptions.map((opt) => (
                            <option key={opt.plyOffset} value={opt.plyOffset}>
                              {opt.label}
                            </option>
                          ))
                        )}
                      </select>
                    </div>
                  </div>
                )}
              </div>
            </div>
            )}

            {/* SM-2 Collapsible Management & Settings Drawer */}
            {practiceMode === 'sm2' && (
              <div className="overflow-hidden rounded-lg border border-white/[0.08] bg-[#101319]">
                <button
                  type="button"
                  onClick={() => setSm2ManageOpen((v) => !v)}
                  aria-expanded={sm2ManageOpen}
                  className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-white/[0.03]"
                >
                  <span className="inline-flex items-center gap-2 text-[12.5px] font-medium text-[#D4D9E4]">
                    <SlidersHorizontal className="h-3.5 w-3.5 text-[#8F98AB]" aria-hidden="true" />
                    <span>Gestionar capítulos y ajustes</span>
                  </span>
                  <span className="flex min-w-0 items-center gap-2 text-[11px] text-[#7C8699]">
                    <span className="hidden truncate font-mono tabular-nums sm:inline">
                      {playerSide === 'w' ? 'Blancas' : 'Negras'} · {dailyCaps.newPerDay} nuevas/día · {dailyCaps.reviewsPerDay} repasos/día
                    </span>
                    <ChevronDown
                      className={`h-4 w-4 shrink-0 transition-transform ${
                        sm2ManageOpen ? 'rotate-180 text-[#C9A462]' : ''
                      }`}
                      aria-hidden="true"
                    />
                  </span>
                </button>

                {sm2ManageOpen && (
                  <div className="space-y-5 border-t border-white/[0.07] p-4">
                    {/* Settings: Bando, Nuevas/día, Repasos/día, Profundidad máxima */}
                    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                      <div>
                        <span className="mb-1 block text-[11.5px] text-[#8F98AB]">
                          Bando
                        </span>
                        <div className="flex gap-1.5">
                          <button
                            type="button"
                            onClick={() => setPlayerSide('w')}
                            className={`flex-1 rounded border px-2.5 py-1.5 text-[12px] font-medium transition-colors ${
                              playerSide === 'w'
                                ? 'border-[#C9A462]/60 bg-[#C9A462]/15 text-[#F4EBD7]'
                                : 'border-white/[0.1] bg-[#0F1115] text-[#9BA3B4] hover:text-[#ECEEF2]'
                            }`}
                          >
                            Blancas
                          </button>
                          <button
                            type="button"
                            onClick={() => setPlayerSide('b')}
                            className={`flex-1 rounded border px-2.5 py-1.5 text-[12px] font-medium transition-colors ${
                              playerSide === 'b'
                                ? 'border-[#C9A462]/60 bg-[#C9A462]/15 text-[#F4EBD7]'
                                : 'border-white/[0.1] bg-[#0F1115] text-[#9BA3B4] hover:text-[#ECEEF2]'
                            }`}
                          >
                            Negras
                          </button>
                        </div>
                      </div>

                      <div>
                        <label
                          htmlFor="train-new-per-day"
                          className="mb-1 flex items-center justify-between text-[11.5px] text-[#8F98AB]"
                        >
                          <span>Nuevas por día</span>
                          <span className="font-mono text-[#ECEEF2] tabular-nums">
                            {dailyUsage.date === getLocalDateKey() ? dailyUsage.newDone : 0}/{dailyCaps.newPerDay}
                          </span>
                        </label>
                        <input
                          id="train-new-per-day"
                          type="number"
                          min={0}
                          max={20}
                          value={dailyCaps.newPerDay}
                          onChange={(e) => {
                            const val = Math.max(0, Math.min(20, Number.parseInt(e.target.value, 10) || 0));
                            setDailyCaps((prev) => ({ ...prev, newPerDay: val }));
                          }}
                          className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2.5 py-1.5 font-mono text-[12.5px] text-[#ECEEF2] tabular-nums focus:border-[#C9A462]/60 focus:outline-none"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="train-reviews-per-day"
                          className="mb-1 flex items-center justify-between text-[11.5px] text-[#8F98AB]"
                        >
                          <span>Repasos por día</span>
                          <span className="font-mono text-[#ECEEF2] tabular-nums">
                            {dailyUsage.date === getLocalDateKey() ? dailyUsage.reviewsDone : 0}/{dailyCaps.reviewsPerDay}
                          </span>
                        </label>
                        <input
                          id="train-reviews-per-day"
                          type="number"
                          min={5}
                          max={100}
                          value={dailyCaps.reviewsPerDay}
                          onChange={(e) => {
                            const val = Math.max(5, Math.min(100, Number.parseInt(e.target.value, 10) || 5));
                            setDailyCaps((prev) => ({ ...prev, reviewsPerDay: val }));
                          }}
                          className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2.5 py-1.5 font-mono text-[12.5px] text-[#ECEEF2] tabular-nums focus:border-[#C9A462]/60 focus:outline-none"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="train-max-depth"
                          className="mb-1 block text-[11.5px] text-[#8F98AB]"
                        >
                          Profundidad máxima
                        </label>
                        <select
                          id="train-max-depth"
                          value={maxTrainingMoves}
                          onChange={(e) => setMaxTrainingMoves(Number.parseInt(e.target.value, 10))}
                          className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2.5 py-1.5 text-[12.5px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                        >
                          {MAX_MOVES_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    {/* Compact Chapter Mastery & Wave Controls Table */}
                    {sm2CardStats.chapterProgress.length > 0 && (
                      <div className="space-y-2 border-t border-white/[0.06] pt-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h3 className="text-[12.5px] font-semibold text-[#ECEEF2]">
                            Dominio por capítulo (SM-2)
                          </h3>
                          <span className="text-[11px] text-[#7C8699]">
                            Activa o pausa capítulos; pulsa un nombre para repasar una tarjeta suya
                          </span>
                        </div>

                        <div className="overflow-x-auto rounded-lg border border-white/[0.08] bg-[#15181E]">
                          <table className="w-full min-w-[600px] border-collapse text-left text-[12px]">
                            <thead>
                              <tr className="border-b border-white/[0.07] bg-[#101319] text-[10.5px] font-medium uppercase tracking-wider text-[#7C8699]">
                                <th className="py-2 pl-3.5 pr-3">Capítulo</th>
                                <th className="w-[140px] px-2 py-2">Progreso</th>
                                <th className="w-[54px] px-2 py-2 text-right">Domin.</th>
                                <th className="w-[78px] px-2 py-2 text-right">Estado</th>
                                {onUpdateChapterWaveState && (
                                  <th className="w-[196px] py-2 pl-2 pr-3.5 text-right">Oleada</th>
                                )}
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-white/[0.06]">
                              {sm2CardStats.chapterProgress.map((ch) => {
                                const chTotal =
                                  ch.unseenCount + ch.learningCount + ch.consolidatedCount;
                                const chConsolidatedPct =
                                  chTotal > 0 ? Math.round((ch.consolidatedCount / chTotal) * 100) : 0;
                                const chLearningPct =
                                  chTotal > 0 ? Math.round((ch.learningCount / chTotal) * 100) : 0;
                                return (
                                  <tr
                                    key={ch.chapterKey}
                                    className="transition-colors hover:bg-white/[0.02]"
                                  >
                                    <td className="max-w-[260px] py-2 pl-3.5 pr-3">
                                      <button
                                        type="button"
                                        onClick={() => handleLaunchChapterSm2(ch.chapterKey)}
                                        className="block w-full truncate text-left transition-colors hover:text-[#F4EBD7]"
                                        title={`${ch.volumeLabel} · ${ch.chapterLabel}`}
                                      >
                                        <span
                                          className="font-semibold"
                                          style={{ color: ch.volumeAccent }}
                                        >
                                          {ch.volumeLabel}
                                        </span>
                                        <span className="mx-1.5 text-[#4F5666]" aria-hidden="true">
                                          ·
                                        </span>
                                        <span className="text-[#ECEEF2]">{ch.chapterLabel}</span>
                                      </button>
                                    </td>

                                    <td className="px-2 py-2">
                                      <div
                                        className="flex h-1.5 w-full overflow-hidden rounded-full bg-white/[0.06]"
                                        title={`Consolidada (≥14d): ${ch.consolidatedCount} · Aprendiendo (<14d): ${ch.learningCount} · Por ver: ${ch.unseenCount}`}
                                      >
                                        {chConsolidatedPct > 0 && (
                                          <div
                                            className="h-full bg-[#5FB88A] transition-all"
                                            style={{ width: `${chConsolidatedPct}%` }}
                                          />
                                        )}
                                        {chLearningPct > 0 && (
                                          <div
                                            className="h-full bg-[#C9A462]/80 transition-all"
                                            style={{
                                              width: `${Math.min(
                                                chLearningPct,
                                                100 - chConsolidatedPct
                                              )}%`,
                                            }}
                                          />
                                        )}
                                      </div>
                                    </td>

                                    <td className="whitespace-nowrap px-2 py-2 text-right font-mono text-[11.5px] font-semibold tabular-nums text-[#8ED0AC]">
                                      {chConsolidatedPct}%
                                    </td>

                                    <td className="whitespace-nowrap px-2 py-2 text-right font-mono text-[10.5px] tabular-nums">
                                      {ch.dueReviewsCount > 0 ? (
                                        <span className="text-[#F0B896]">{ch.dueReviewsCount} venc.</span>
                                      ) : (
                                        <span className="text-[#7C8699]">Al día</span>
                                      )}
                                    </td>

                                    {onUpdateChapterWaveState && (
                                      <td className="whitespace-nowrap py-1.5 pl-2 pr-3.5 text-right">
                                        <div
                                          role="group"
                                          aria-label={`Estado de ${ch.chapterLabel}`}
                                          className="inline-flex items-center gap-0.5 rounded border border-white/[0.08] bg-[#0B0D11] p-0.5"
                                        >
                                          {WAVE_STATE_OPTIONS.map((opt) => (
                                            <button
                                              key={opt.id}
                                              type="button"
                                              onClick={() =>
                                                onUpdateChapterWaveState(ch.chapterKey, opt.id)
                                              }
                                              className={`rounded-[3px] border px-1.5 py-0.5 text-[10.5px] font-medium leading-tight transition-colors ${
                                                ch.waveState === opt.id
                                                  ? opt.activeCls
                                                  : 'border-transparent text-[#7C8699] hover:text-[#D4D9E4]'
                                              }`}
                                            >
                                              {opt.label}
                                            </button>
                                          ))}
                                        </div>
                                      </td>
                                    )}
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}

                    {/* Discreet sub-tabs: Cola de hoy | Críticas | Suspendidas */}
                    <div className="space-y-3 border-t border-white/[0.06] pt-4">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setSm2SubTab('queue')}
                          className={`rounded px-2.5 py-1 text-[12px] font-medium transition-colors ${
                            sm2SubTab === 'queue'
                              ? 'bg-[#C9A462]/18 text-[#F4EBD7]'
                              : 'text-[#8F98AB] hover:text-[#ECEEF2]'
                          }`}
                        >
                          Cola de hoy ({sm2DueCards.length})
                        </button>
                        <button
                          type="button"
                          onClick={() => setSm2SubTab('critical')}
                          className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-[12px] font-medium transition-colors ${
                            sm2SubTab === 'critical'
                              ? 'bg-[#D98C5F]/22 text-[#F3B997]'
                              : 'text-[#8F98AB] hover:text-[#ECEEF2]'
                          }`}
                        >
                          <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                          Críticas ({sm2CardStats.criticalCards.length})
                        </button>
                        <button
                          type="button"
                          onClick={() => setSm2SubTab('suspended')}
                          className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-[12px] font-medium transition-colors ${
                            sm2SubTab === 'suspended'
                              ? 'bg-white/[0.12] text-[#ECEEF2]'
                              : 'text-[#8F98AB] hover:text-[#ECEEF2]'
                          }`}
                        >
                          <Ban className="h-3.5 w-3.5" aria-hidden="true" />
                          Suspendidas ({sm2CardStats.suspendedCards.length})
                        </button>
                      </div>

                      {sm2SubTab === 'queue' && (
                        sm2DueCards.length === 0 ? (
                          <div className="rounded-md border border-white/[0.06] bg-[#111419] px-4 py-4 text-center text-[12px] text-[#7C8699]">
                            No hay tarjetas pendientes en la cola de hoy.
                          </div>
                        ) : (
                          <div className="divide-y divide-white/[0.06] overflow-hidden rounded-md border border-white/[0.08] bg-[#111419]">
                            {sm2DueCards.slice(0, 25).map((card) => {
                              const fullMoveNum = Math.ceil(card.minPly / 2);
                              const dueLabel = formatDueShortBadge(card.sm2);
                              return (
                                <div
                                  key={card.key}
                                  className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-[12.5px]"
                                >
                                  <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span
                                        className="font-semibold"
                                        style={{ color: card.volumeAccent }}
                                      >
                                        {card.volumeLabel}
                                      </span>
                                      <span className="text-[#4F5666]" aria-hidden="true">·</span>
                                      <span
                                        className="truncate text-[#ECEEF2]"
                                        title={card.chapterLabels.join(' · ')}
                                      >
                                        {card.chapterLabel}
                                      </span>
                                    </div>
                                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-[#8F98AB]">
                                      <span>Jug. {fullMoveNum}</span>
                                      <span>·</span>
                                      <span
                                        className={
                                          card.isNew
                                            ? 'text-[#A8C4EA]'
                                            : 'font-medium text-[#D8B779]'
                                        }
                                      >
                                        {dueLabel}
                                      </span>
                                    </div>
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() => launchSm2Card(card)}
                                    className="shrink-0 rounded border border-[#C9A462]/40 bg-[#C9A462]/12 px-2.5 py-1 text-[11.5px] font-medium text-[#F4EBD7] hover:bg-[#C9A462]/22"
                                  >
                                    Repasar
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        )
                      )}

                      {sm2SubTab === 'critical' && (
                        sm2CardStats.criticalCards.length === 0 ? (
                          <div className="rounded-md border border-white/[0.06] bg-[#111419] px-4 py-4 text-center text-[12px] text-[#7C8699]">
                            No hay tarjetas críticas detectadas.
                          </div>
                        ) : (
                          <div className="divide-y divide-white/[0.06] overflow-hidden rounded-md border border-[#D98C5F]/30 bg-[#111419]">
                            {sm2CardStats.criticalCards.map((card) => (
                              <div
                                key={card.key}
                                className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-[12.5px]"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="rounded bg-[#D98C5F]/20 px-1.5 py-0.5 text-[10.5px] font-semibold text-[#F3B997]">
                                      Crítica
                                    </span>
                                    <span className="truncate text-[#ECEEF2]">{card.chapterLabel}</span>
                                  </div>
                                  <p className="mt-0.5 text-[11px] text-[#8F98AB]">
                                    Jug. {Math.ceil(card.minPly / 2)}
                                  </p>
                                </div>
                                <div className="flex flex-wrap items-center gap-1.5">
                                  {onOpenInStudy && (
                                    <button
                                      type="button"
                                      onClick={() => onOpenInStudy(card.line, card.startNode)}
                                      className="inline-flex items-center gap-1 rounded border border-white/[0.14] bg-[#161920] px-2.5 py-1 text-[11.5px] text-[#ECEEF2] hover:border-[#C9A462]/50"
                                    >
                                      <BookOpen className="h-3 w-3" aria-hidden="true" />
                                      Estudio
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => launchSm2Card(card)}
                                    className="rounded border border-[#D98C5F]/45 bg-[#D98C5F]/15 px-2.5 py-1 text-[11.5px] font-medium text-[#F3B997] hover:bg-[#D98C5F]/25"
                                  >
                                    Repasar
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleClearCriticalFlag(card)}
                                    className="rounded border border-white/[0.1] px-2 py-1 text-[11px] text-[#8F98AB] hover:text-[#ECEEF2]"
                                  >
                                    Devolver a cola
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        )
                      )}

                      {sm2SubTab === 'suspended' && (
                        sm2CardStats.suspendedCards.length === 0 ? (
                          <div className="rounded-md border border-white/[0.06] bg-[#111419] px-4 py-4 text-center text-[12px] text-[#7C8699]">
                            No tienes posiciones suspendidas.
                          </div>
                        ) : (
                          <div className="divide-y divide-white/[0.06] overflow-hidden rounded-md border border-white/[0.08] bg-[#111419]">
                            {sm2CardStats.suspendedCards.map((card) => (
                              <div
                                key={card.key}
                                className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-[12.5px]"
                              >
                                <div className="min-w-0 flex-1">
                                  <span className="truncate text-[#ECEEF2]">{card.chapterLabel}</span>
                                  <p className="mt-0.5 text-[11px] text-[#8F98AB]">
                                    Jug. {Math.ceil(card.minPly / 2)}
                                  </p>
                                </div>
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleSetCardSuspended(
                                      {
                                        key: card.key,
                                        normalizedFen: card.normalizedFen,
                                        side: card.side,
                                        lineId: card.line.id,
                                        lineIds: card.lineIds,
                                        chapterLabels: card.chapterLabels,
                                        minPly: card.minPly,
                                      },
                                      false
                                    )
                                  }
                                  className="rounded border border-[#5FB88A]/40 bg-[#5FB88A]/12 px-2.5 py-1 text-[11.5px] font-medium text-[#A9DFC1] hover:bg-[#5FB88A]/22"
                                >
                                  Reactivar
                                </button>
                              </div>
                            ))}
                          </div>
                        )
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Weak Points Panel: global automatic list of lines with > 4 accumulated fails */}
            {practiceMode === 'weak' && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.07] pb-4">
                  <div className="space-y-0.5">
                    <p className="text-[13.5px] font-semibold text-[#ECEEF2]">
                      {weakPoints.length === 0
                        ? 'Sin puntos débiles críticos'
                        : `${weakPoints.length} ${weakPoints.length === 1 ? 'línea para reforzar' : 'líneas para reforzar'}`}
                    </p>
                    <p className="text-[12px] text-[#8F98AB]">
                      Líneas con 4 o más errores, ordenadas por fallo más reciente.
                    </p>
                  </div>
                  {weakPoints.length > 0 && (
                    <button
                      type="button"
                      onClick={() => launchWeakItem(weakPoints[0], 0)}
                      className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-md bg-[#D98C5F] px-4 py-2 text-[13px] font-semibold text-[#111317] transition-colors hover:bg-[#E5A077]"
                    >
                      <Target className="h-4 w-4" aria-hidden="true" />
                      Comenzar sesión ({weakPoints.length})
                    </button>
                  )}
                </div>

                {weakPoints.length === 0 ? (
                  <div className="rounded-md border border-[#5FB88A]/25 bg-[#5FB88A]/[0.06] px-4 py-6 text-center">
                    <p className="text-[13px] font-medium text-[#9ED8B9]">
                      ¡Buen trabajo! No tienes líneas con 4 o más errores.
                    </p>
                  </div>
                ) : (
                  <div className="divide-y divide-white/[0.06] overflow-hidden rounded-md border border-white/[0.08] bg-[#111419]">
                    {weakPoints.map((item, idx) => {
                      const displayTitle = item.line.title?.trim() || item.chapterLabel;
                      return (
                        <div
                          key={item.key}
                          className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-[12.5px] transition-colors hover:bg-white/[0.02]"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <span
                              className="block text-[11px] font-semibold leading-tight"
                              style={{ color: item.volumeAccent }}
                            >
                              {item.volumeLabel}
                            </span>
                            <p
                              className="truncate text-[13px] font-medium text-[#ECEEF2]"
                              title={displayTitle}
                            >
                              {displayTitle}
                            </p>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {onOpenInStudy && (
                              <button
                                type="button"
                                onClick={() => onOpenInStudy(item.line, item.startNode)}
                                className="inline-flex items-center gap-1 whitespace-nowrap rounded border border-white/[0.12] bg-[#161920] px-2.5 py-1 text-[11.5px] font-medium text-[#C6CDD9] transition-colors hover:border-[#C9A462]/50 hover:text-[#F4EBD7]"
                              >
                                <BookOpen className="h-3 w-3 shrink-0" aria-hidden="true" />
                                Ver en Estudio
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => launchWeakItem(item, idx)}
                              className="inline-flex items-center gap-1 whitespace-nowrap rounded border border-[#D98C5F]/45 bg-[#D98C5F]/14 px-2.5 py-1 text-[11.5px] font-medium text-[#F0B896] transition-colors hover:bg-[#D98C5F]/24"
                            >
                              <Target className="h-3 w-3 shrink-0" aria-hidden="true" />
                              Repasar línea
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </section>
          </>
          )}

          {/* Tab 2: Progreso e historial */}
          {mainTab === 'progress' && (() => {
            const todayKey = getLocalDateKey();
            const newDoneToday = dailyUsage.date === todayKey ? dailyUsage.newDone : 0;
            const reviewsDoneToday = dailyUsage.date === todayKey ? dailyUsage.reviewsDone : 0;
            const totalDoneToday = newDoneToday + reviewsDoneToday;
            const progressEntries = Object.values(trainingProgress);
            const avgAccuracy =
              progressEntries.length > 0
                ? Math.round(
                    progressEntries.reduce(
                      (sum, entry) =>
                        sum +
                        (typeof entry.lastAccuracy === 'number' && Number.isFinite(entry.lastAccuracy)
                          ? entry.lastAccuracy
                          : entry.bestAccuracy),
                      0
                    ) / progressEntries.length
                  )
                : null;
            const totalActiveSm2 = sm2CardStats.chapterProgress.reduce(
              (sum, ch) => sum + ch.unseenCount + ch.learningCount + ch.consolidatedCount,
              0
            );
            const totalConsolidatedSm2 = sm2CardStats.chapterProgress.reduce(
              (sum, ch) => sum + ch.consolidatedCount,
              0
            );
            const consolidatedPct =
              totalActiveSm2 > 0 ? Math.round((totalConsolidatedSm2 / totalActiveSm2) * 100) : 0;

            return (
              <div className="space-y-6">
                {/* Compact training summary metrics */}
                <section
                  aria-label="Resumen de métricas de entrenamiento"
                  className="grid grid-cols-2 gap-3 sm:grid-cols-4"
                >
                  <div className="rounded-lg border border-white/[0.08] bg-[#15181E] p-3.5">
                    <span className="block text-[11px] font-medium text-[#8F98AB]">
                      Repasos hoy
                    </span>
                    <span className="mt-1 block font-mono text-[22px] font-semibold tabular-nums text-[#ECEEF2]">
                      {totalDoneToday}
                    </span>
                    <span className="mt-0.5 block font-mono text-[10.5px] tabular-nums text-[#7C8699]">
                      {reviewsDoneToday} repasos · {newDoneToday} nuevas
                    </span>
                  </div>

                  <div className="rounded-lg border border-white/[0.08] bg-[#15181E] p-3.5">
                    <span className="block text-[11px] font-medium text-[#8F98AB]">
                      Pendientes SM-2
                    </span>
                    <span className="mt-1 block font-mono text-[22px] font-semibold tabular-nums text-[#E8C98A]">
                      {sm2DueCards.length}
                    </span>
                    <span className="mt-0.5 block font-mono text-[10.5px] tabular-nums text-[#7C8699]">
                      {sm2CardStats.dueReviewCards.length} venc. · {sm2CardStats.dueNewCards.length} nuevas
                    </span>
                  </div>

                  <div className="rounded-lg border border-white/[0.08] bg-[#15181E] p-3.5">
                    <span className="block text-[11px] font-medium text-[#8F98AB]">
                      Precisión media
                    </span>
                    <span className="mt-1 block font-mono text-[22px] font-semibold tabular-nums text-[#9ED8B9]">
                      {avgAccuracy !== null ? `${avgAccuracy}%` : '—'}
                    </span>
                    <span className="mt-0.5 block font-mono text-[10.5px] tabular-nums text-[#7C8699]">
                      {progressEntries.length}{' '}
                      {progressEntries.length === 1 ? 'línea repasada' : 'líneas repasadas'}
                    </span>
                  </div>

                  <div className="rounded-lg border border-white/[0.08] bg-[#15181E] p-3.5">
                    <span className="block text-[11px] font-medium text-[#8F98AB]">
                      Dominadas (≥14d)
                    </span>
                    <span className="mt-1 block font-mono text-[22px] font-semibold tabular-nums text-[#8ED0AC]">
                      {consolidatedPct}%
                    </span>
                    <span className="mt-0.5 block font-mono text-[10.5px] tabular-nums text-[#7C8699]">
                      {totalConsolidatedSm2} / {totalActiveSm2} posiciones
                    </span>
                  </div>
                </section>

                {/* Full Historial de repaso */}
                <section className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="font-serif text-[18px] font-semibold text-[#ECEEF2]">
                      Historial de repaso
                    </h2>
                    {progressEntries.length > 0 && (
                      <div
                        role="group"
                        aria-label="Ordenar historial de repaso"
                        className="inline-flex items-center gap-0.5 rounded-md border border-white/[0.08] bg-[#15181E] p-0.5 text-[11.5px]"
                      >
                        <button
                          type="button"
                          onClick={() => setHistorySort('recent')}
                          aria-pressed={historySort === 'recent'}
                          className={`rounded-[4px] px-2.5 py-1 font-medium transition-colors ${
                            historySort === 'recent'
                              ? 'bg-[#C9A462]/20 text-[#F4EBD7]'
                              : 'text-[#8F98AB] hover:text-[#ECEEF2]'
                          }`}
                        >
                          Más reciente
                        </button>
                        <button
                          type="button"
                          onClick={() => setHistorySort('worst')}
                          aria-pressed={historySort === 'worst'}
                          className={`rounded-[4px] px-2.5 py-1 font-medium transition-colors ${
                            historySort === 'worst'
                              ? 'bg-[#D98C5F]/20 text-[#F0B896]'
                              : 'text-[#8F98AB] hover:text-[#ECEEF2]'
                          }`}
                        >
                          Peor resultado
                        </button>
                      </div>
                    )}
                  </div>

                  {progressEntries.length === 0 ? (
                    <div className="rounded-lg border border-white/[0.08] bg-[#15181E] px-6 py-10 text-center">
                      <p className="font-serif text-[16px] text-[#ECEEF2]">
                        Aún no hay sesiones registradas
                      </p>
                      <p className="mt-1 text-[12.5px] text-[#8F98AB]">
                        Completa tu primera variante en la pestaña «Entrenar» para ver aquí tus resultados y evolución.
                      </p>
                    </div>
                  ) : (
                    <div className="divide-y divide-white/[0.06] overflow-hidden rounded-lg border border-white/[0.08] bg-[#15181E]">
                      {progressEntries
                        .sort((a, b) => {
                          if (historySort === 'worst') {
                            const scoreA =
                              typeof a.lastAccuracy === 'number' && Number.isFinite(a.lastAccuracy)
                                ? a.lastAccuracy
                                : a.bestAccuracy;
                            const scoreB =
                              typeof b.lastAccuracy === 'number' && Number.isFinite(b.lastAccuracy)
                                ? b.lastAccuracy
                                : b.bestAccuracy;
                            if (scoreA !== scoreB) return scoreA - scoreB;
                          }
                          return b.lastPracticedAt.localeCompare(a.lastPracticedAt);
                        })
                        .slice(0, 20)
                        .map((entry) => {
                          const meta = searchIndex.lines.find((l) => l.line.id === entry.lineId);
                          if (!meta) return null;
                          const hasLastAccuracy =
                            typeof entry.lastAccuracy === 'number' &&
                            Number.isFinite(entry.lastAccuracy);
                          return (
                            <div
                              key={`${entry.lineId}:${entry.side}`}
                              className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-[12.5px]"
                            >
                              <div className="min-w-0">
                                <span
                                  className="font-semibold"
                                  style={{ color: meta.volumeAccent }}
                                >
                                  {meta.volumeLabel}
                                </span>
                                <span className="mx-1.5 text-[#4F5666]" aria-hidden="true">·</span>
                                <span className="text-[#ECEEF2]">{meta.eventLabel}</span>
                                <span className="ml-2 text-[11.5px] text-[#7C8699]">
                                  ({entry.side === 'w' ? 'Blancas' : 'Negras'})
                                </span>
                              </div>
                              <div className="flex flex-wrap items-center gap-3.5 text-[12px]">
                                <span className="font-mono tabular-nums text-[#8ED0AC]">
                                  Mejor: {entry.bestAccuracy}%
                                </span>
                                {hasLastAccuracy && (
                                  <span
                                    className={`font-mono tabular-nums ${
                                      entry.lastAccuracy < 90 ? 'text-[#E3C17F]' : 'text-[#B8C0CF]'
                                    }`}
                                  >
                                    Última: {entry.lastAccuracy}%
                                  </span>
                                )}
                                <span className="text-[#8F98AB]">
                                  {formatPracticeDate(entry.lastPracticedAt)}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => startSession(meta.line, entry.side, null, 0)}
                                  className="rounded border border-white/[0.12] bg-[#1D212A] px-2.5 py-1 text-[11.5px] text-[#ECEEF2] hover:border-[#C9A462]/50"
                                >
                                  Repasar
                                </button>
                              </div>
                            </div>
                          );
                        })}
                    </div>
                  )}
                </section>
              </div>
            );
          })()}
        </div>

        {hiddenModalOpen && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-[2px]"
            onClick={() => setHiddenModalOpen(false)}
          >
            <div
              className="mobile-modal-fit flex max-h-[80vh] w-full max-w-lg flex-col overflow-hidden rounded-lg border border-white/[0.12] bg-[#15181E] shadow-[0_28px_70px_-20px_rgba(0,0,0,0.95)]"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between gap-3 border-b border-white/[0.08] px-4 py-3">
                <div className="min-w-0">
                  <h3 className="truncate text-[13.5px] font-semibold text-[#ECEEF2]">
                    Variantes ocultas ({hiddenCountForScope})
                  </h3>
                  <p className="truncate text-[11.5px] text-[#8F98AB]">
                    {selectedChapterKey !== 'all'
                      ? availableChapters.find((ch) => ch.key === selectedChapterKey)?.label ||
                        'Capítulo seleccionado'
                      : 'Capítulos visibles del volumen'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setHiddenModalOpen(false)}
                  aria-label="Cerrar"
                  className="rounded p-1 text-[#8F98AB] transition-colors hover:bg-white/[0.08] hover:text-[#ECEEF2]"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto px-4 py-2">
                {hiddenEntriesForScope.length === 0 ? (
                  <p className="py-6 text-center text-[12.5px] text-[#8F98AB]">
                    No hay variantes ocultas en este ámbito.
                  </p>
                ) : (
                  <ul className="divide-y divide-white/[0.06]">
                    {hiddenEntriesForScope.map((item) => (
                      <li
                        key={`${item.chapterKey}::${item.key}`}
                        className="flex items-center justify-between gap-3 py-2.5"
                      >
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-[12.5px] font-medium text-[#ECEEF2]">
                            {item.title}
                          </p>
                          <p className="truncate font-mono text-[11px] text-[#9BA3B4]">
                            {item.preview}
                          </p>
                          {selectedChapterKey === 'all' && (
                            <p className="truncate text-[10.5px] text-[#6E7789]">
                              {item.chapterLabel}
                            </p>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            handleReactivateHiddenBranch(item.chapterKey, item.key);
                            if (hiddenEntriesForScope.length <= 1) {
                              setHiddenModalOpen(false);
                            }
                          }}
                          className="shrink-0 rounded border border-[#C9A462]/40 bg-[#C9A462]/10 px-2.5 py-1 text-[11.5px] font-medium text-[#E8D2A7] transition-colors hover:border-[#C9A462]/70 hover:bg-[#C9A462]/20 hover:text-[#F4EBD7]"
                        >
                          Reactivar
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="flex items-center justify-between gap-2 border-t border-white/[0.08] px-4 py-3">
                <button
                  type="button"
                  disabled={hiddenEntriesForScope.length === 0}
                  onClick={handleReactivateAllHiddenInScope}
                  className="rounded border border-[#5FB88A]/40 bg-[#5FB88A]/10 px-3 py-1.5 text-[12px] font-medium text-[#A9DFC1] transition-colors hover:border-[#5FB88A]/65 hover:bg-[#5FB88A]/18 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Reactivar todas
                </button>
                <button
                  type="button"
                  onClick={() => setHiddenModalOpen(false)}
                  className="rounded border border-white/[0.12] bg-[#161920] px-3 py-1.5 text-[12px] text-[#C8D0DF] transition-colors hover:border-white/[0.24] hover:text-[#ECEEF2]"
                >
                  Cerrar
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  // Active Training Session mode — Tablero Protagonista (62% board / 38% panel)
  const activeSource = sources.find((s) => s.id === activeLine.sourceId);
  const activeStudyMeta = lineMeta[activeLine.id];
  const activeMastery: MasteryStatus = activeStudyMeta?.mastery ?? 'unseen';
  const activeFavorite = Boolean(activeStudyMeta?.favorite);
  const activeBreadcrumbs = buildCompactBreadcrumb(
    activeSource?.shortLabel ?? activeLineMeta?.volumeLabel ?? '',
    activeLineMeta?.chapterLabel ?? activeLine.provenance.chapter,
    activeLineMeta?.eventLabel ?? activeLine.title,
    currentNode ? formatMoveNumberPrefix(currentNode) : null
  );

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto max-md:flex max-md:flex-col max-md:overflow-x-hidden lg:grid-cols-[minmax(0,1.62fr)_minmax(340px,1fr)] lg:overflow-hidden">
      {/* Left: Protagonist Interactive Training Board (no future moves exposed) */}
      <section className="flex flex-col items-center justify-center gap-3 px-4 py-5 max-md:w-full max-md:shrink-0 max-md:justify-start max-md:gap-2 max-md:px-2 max-md:py-2 lg:px-8">
        <div className="flex w-full max-w-[660px] flex-wrap items-center justify-between gap-2 text-[12.5px] max-md:gap-1 max-md:text-[11.5px]">
          <span className="flex items-center gap-2 text-[#9BA3B4]">
            <span>
              Practicas:{' '}
              <strong className="text-[#ECEEF2]">
                {playerSide === 'w' ? 'Blancas' : 'Negras'}
              </strong>
            </span>
            {isCardSession && (
              <>
                <span className="text-[#4F5666]" aria-hidden="true">·</span>
                <span className="inline-flex items-center gap-1 font-mono text-[11.5px] text-[#C9A462]">
                  {isFullLineCardSession ? (
                    <>
                      Línea completa
                      {activeTargetMoveNumber ? ` · Obj. jug. ${activeTargetMoveNumber}` : ''}
                    </>
                  ) : (
                    <>
                      Tabiya
                      {activeTargetMoveNumber ? ` · Jug. ${activeTargetMoveNumber}` : ''}
                    </>
                  )}
                </span>
                {isCurrentlyAtTargetPosition && (
                  <span className="inline-flex items-center gap-1 rounded border border-[#C9A462]/55 bg-[#C9A462]/18 px-1.5 py-0.5 text-[10.5px] font-semibold text-[#F4EBD7]">
                    <Target className="h-3 w-3" aria-hidden="true" />
                    Posición objetivo
                  </span>
                )}
              </>
            )}
            {!isCardSession && maxTrainingMoves > 0 && (
              <>
                <span className="text-[#4F5666]" aria-hidden="true">·</span>
                <span className="font-mono text-[11px] tabular-nums text-[#8F98AB]">
                  Máx. {maxTrainingMoves} jug.
                </span>
              </>
            )}
            {isRandomSession && randomProgress.total > 0 && (
              <>
                <span className="text-[#4F5666]" aria-hidden="true">·</span>
                <span className="inline-flex items-center gap-1 text-[#D8B779]">
                  <Shuffle className="h-3 w-3" aria-hidden="true" />
                  <span className="font-mono text-[11.5px] tabular-nums">
                    {randomProgress.done} / {randomProgress.total}
                  </span>
                </span>
              </>
            )}
          </span>
          <span className="text-[12px] text-[#7C8699] max-md:hidden">
            {isWaitingForOpponent ? (
              isAutoOpponentMode ? (
                <span className="text-[#C9A462]">Respondiendo el rival…</span>
              ) : (
                <>
                  <kbd className="rounded border border-white/[0.14] bg-[#161920] px-1.5 py-0.5 font-mono text-[10.5px] text-[#C8D0DF]">
                    →
                  </kbd>{' '}
                  /{' '}
                  <kbd className="rounded border border-white/[0.14] bg-[#161920] px-1.5 py-0.5 font-mono text-[10.5px] text-[#C8D0DF]">
                    Espacio
                  </kbd>{' '}
                  siguiente jugada
                </>
              )
            ) : isComplete && isRandomSession && !randomRoundFinished ? (
              <>
                <kbd className="rounded border border-white/[0.14] bg-[#161920] px-1.5 py-0.5 font-mono text-[10.5px] text-[#C8D0DF]">
                  →
                </kbd>{' '}
                siguiente variante
              </>
            ) : (
              <>
                Atajo:{' '}
                <kbd className="rounded border border-white/[0.14] bg-[#161920] px-1.5 py-0.5 font-mono text-[10.5px] text-[#C8D0DF]">
                  Espacio
                </kbd>{' '}
                para pista
              </>
            )}
          </span>
        </div>

        <div className="relative aspect-square w-full max-w-[min(640px,calc(100vh-225px))] overflow-hidden rounded-[6px] border border-white/[0.12] bg-[#15181E] shadow-[0_24px_60px_-28px_rgba(0,0,0,0.9)] max-md:h-auto max-md:max-w-[calc(100vw-1rem)] max-md:shrink-0">
          <Chessboard
            options={{
              id: 'train-chessboard',
              position: currentFen,
              boardOrientation: playerSide === 'w' ? 'white' : 'black',
              showNotation: true,
              allowDragging: !isComplete && !isWaitingForOpponent && currentTurn === playerSide,
              allowDrawingArrows: false,
              animationDurationInMs: 160,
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
                        const p = pendingPromotion;
                        setPendingPromotion(null);
                        attemptUserMove(p.from, p.to, item.piece);
                      }}
                      className="rounded border border-white/[0.12] bg-[#202531] px-3 py-1.5 text-[12px] font-medium text-[#ECEEF2] hover:border-[#C9A462]"
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Mobile-only Sticky Primary Action Bar directly below the board (< 768px) */}
        <div className="sticky bottom-0 z-20 flex w-full flex-col gap-1.5 rounded-md border border-white/[0.12] bg-[#12151B] px-2.5 py-2 shadow-[0_-10px_28px_-14px_rgba(0,0,0,0.85)] md:hidden">
          {isComplete ? (
            <>
              {activePracticeKind === 'sm2' && sm2DueCards.length > 0 && (() => {
                const shortCapReached =
                  sm2ShortCap !== null && sm2ShortCompletedCount >= sm2ShortCap;
                if (shortCapReached) {
                  const remainingBatch = sm2DueCards.filter(
                    (c) => c.key !== activeSm2Card?.key
                  );
                  const nextBatch = remainingBatch.length > 0 ? remainingBatch : sm2DueCards;
                  const nextCap = Math.min(10, nextBatch.length);
                  return (
                    <button
                      type="button"
                      onClick={() => startSm2Queue(nextBatch, nextCap)}
                      className="inline-flex min-h-[40px] w-full items-center justify-center gap-1.5 rounded-md bg-[#C9A462] px-3 py-2 text-[13px] font-semibold text-[#111317]"
                    >
                      <Zap className="h-3.5 w-3.5" aria-hidden="true" />
                      Otra tanda corta ({nextCap})
                    </button>
                  );
                }
                const nextCandidate =
                  sm2DueCards.find(
                    (c) =>
                      c.key !== activeSm2Card?.key &&
                      !sm2ShortSeenKeysRef.current.has(c.key)
                  ) ??
                  sm2DueCards.find((c) => c.key !== activeSm2Card?.key) ??
                  sm2DueCards[0];
                return (
                  <button
                    type="button"
                    onClick={() => {
                      if (sm2ShortCap !== null) {
                        sm2ShortSeenKeysRef.current.add(nextCandidate.key);
                        setSm2ShortCompletedCount((c) => c + 1);
                      }
                      launchSm2Card(nextCandidate);
                    }}
                    className="inline-flex min-h-[40px] w-full items-center justify-center gap-1.5 rounded-md bg-[#C9A462] px-3 py-2 text-[13px] font-semibold text-[#111317]"
                  >
                    <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
                    {sm2ShortCap !== null
                      ? `Siguiente (${sm2ShortCompletedCount}/${sm2ShortCap})`
                      : `Siguiente (${sm2DueCards.length})`}
                  </button>
                );
              })()}
              {activePracticeKind === 'weak' && weakPoints.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    const nextIdx = (weakQueueIndex + 1) % weakPoints.length;
                    launchWeakItem(weakPoints[nextIdx], nextIdx);
                  }}
                  className="inline-flex min-h-[40px] w-full items-center justify-center gap-1.5 rounded-md bg-[#D98C5F] px-3 py-2 text-[13px] font-semibold text-[#111317]"
                >
                  <Target className="h-3.5 w-3.5" aria-hidden="true" />
                  Siguiente punto débil
                </button>
              )}
              {isRandomSession && availableBranches.length > 0 && (
                randomRoundFinished ? (
                  <button
                    type="button"
                    onClick={() =>
                      startRandomSession(
                        playerSide,
                        undefined,
                        activeRandomBranchRef.current?.key
                      )
                    }
                    className="inline-flex min-h-[40px] w-full items-center justify-center gap-1.5 rounded-md bg-[#C9A462] px-3 py-2 text-[13px] font-semibold text-[#111317]"
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    Repetir ronda ({randomProgress.total})
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => advanceRandomRound(playerSide, true)}
                    className="inline-flex min-h-[40px] w-full items-center justify-center gap-1.5 rounded-md bg-[#C9A462] px-3 py-2 text-[13px] font-semibold text-[#111317]"
                  >
                    <Shuffle className="h-3.5 w-3.5" aria-hidden="true" />
                    Siguiente variante
                  </button>
                )
              )}
              <div className="flex items-center gap-1.5">
                {isRandomSession && randomRoundFinished ? (
                  <button
                    type="button"
                    onClick={handleBackToSelector}
                    className="inline-flex min-h-[38px] flex-1 items-center justify-center gap-1.5 rounded-md border border-white/[0.14] bg-[#161920] px-2.5 py-2 text-[12px] font-medium text-[#ECEEF2]"
                  >
                    Cambiar capítulo / prof.
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleRepeatLine}
                    className={`inline-flex min-h-[38px] flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 py-2 text-[12px] ${
                      isRandomSession || activePracticeKind !== 'normal'
                        ? 'border border-white/[0.14] bg-[#161920] font-medium text-[#ECEEF2]'
                        : 'bg-[#C9A462] font-semibold text-[#111317]'
                    }`}
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    Repetir
                  </button>
                )}
                {isRandomSession && activeRandomBranchRef.current && !randomRoundFinished && (
                  <button
                    type="button"
                    onClick={handleMarkBranchCompleted}
                    className="inline-flex min-h-[38px] flex-1 items-center justify-center gap-1.5 rounded-md border border-[#5FB88A]/35 bg-[#5FB88A]/[0.1] px-2.5 py-2 text-[12px] font-medium text-[#A9DFC1]"
                  >
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    Completada
                  </button>
                )}
                {isRandomSession && randomRoundFinished && (
                  <button
                    type="button"
                    onClick={handleRepeatLine}
                    className="inline-flex min-h-[38px] items-center justify-center gap-1.5 rounded-md border border-white/[0.12] bg-[#161920] px-3 py-2 text-[12px] font-medium text-[#9BA3B4]"
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    Repetir línea
                  </button>
                )}
              </div>
            </>
          ) : (
            <>
              {isWaitingForOpponent && !isAutoOpponentMode && (
                <button
                  type="button"
                  onClick={() => handlePlayOpponentMove()}
                  className="inline-flex min-h-[40px] w-full items-center justify-center gap-2 rounded-md bg-[#C9A462] px-3 py-2.5 text-[13px] font-semibold text-[#111317]"
                >
                  <span>Siguiente jugada</span>
                  <ChevronRight className="h-4 w-4" aria-hidden="true" />
                </button>
              )}
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={isWaitingForOpponent || currentTurn !== playerSide}
                  onClick={handleHint}
                  className="inline-flex min-h-[38px] flex-1 items-center justify-center gap-1 rounded-md border border-[#C9A462]/40 bg-[#C9A462]/10 px-2 py-2 text-[12px] font-medium text-[#E8D2A7] disabled:opacity-45"
                >
                  <Lightbulb className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{hintStep === 0 ? 'Pista' : hintStep === 1 ? 'Pista 2/2' : 'Pista'}</span>
                </button>
                <button
                  type="button"
                  onClick={handleRepeatLine}
                  className="inline-flex min-h-[38px] flex-1 items-center justify-center gap-1 rounded-md border border-white/[0.12] bg-[#161920] px-2 py-2 text-[12px] font-medium text-[#D4D9E4]"
                >
                  <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>Repetir</span>
                </button>
                {isRandomSession && activeRandomBranchRef.current && (
                  <button
                    type="button"
                    onClick={handleMarkBranchCompleted}
                    className="inline-flex min-h-[38px] flex-1 items-center justify-center gap-1 rounded-md border border-[#5FB88A]/35 bg-[#5FB88A]/[0.08] px-2 py-2 text-[12px] font-medium text-[#A9DFC1]"
                  >
                    <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>Completada</span>
                  </button>
                )}
              </div>
            </>
          )}
        </div>

        {/* Played moves so far (strictly past moves only, highlighting target move once reached) */}
        <div className="w-full max-w-[660px] rounded-md border border-white/[0.08] bg-[#15181E] px-3.5 py-2.5">
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span className="font-medium text-[#7C8699]">Jugadas realizadas</span>
            {isCardSession && activeTargetMoveNumber !== null && (
              <span
                className={`inline-flex items-center gap-1 font-mono tabular-nums ${
                  targetMoveAlreadyPlayed || isCurrentlyAtTargetPosition
                    ? 'text-[#F4EBD7]'
                    : 'text-[#C9A462]/90'
                }`}
              >
                <Target className="h-3 w-3 text-[#C9A462]" aria-hidden="true" />
                {targetMoveAlreadyPlayed
                  ? `Objetivo (jug. ${activeTargetMoveNumber})`
                  : isCurrentlyAtTargetPosition
                    ? `Ahora: objetivo jug. ${activeTargetMoveNumber}`
                    : `Objetivo pendiente: jug. ${activeTargetMoveNumber}`}
              </span>
            )}
          </div>
          {playedMoveTokens.length === 0 ? (
            <p className="font-mono text-[12px] leading-relaxed text-[#8F98AB]">
              {isWaitingForOpponent && isAutoOpponentMode
                ? 'Iniciando línea desde la jugada 1…'
                : 'Posición inicial — mueve una pieza para empezar.'}
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-1 font-mono text-[12px] leading-relaxed">
              {playedMoveTokens.map((tok) => {
                const dotCls =
                  tok.outcome === 'pass'
                    ? 'bg-[#5FB88A]'
                    : tok.outcome === 'hint'
                      ? 'bg-[#C9A462]'
                      : tok.outcome === 'fail'
                        ? 'bg-[#D98C5F]'
                        : '';
                return (
                  <span
                    key={tok.id}
                    title={
                      tok.isTargetMove
                        ? 'Jugada objetivo de esta tarjeta SM-2'
                        : tok.outcome === 'pass'
                          ? 'Acertada a la primera'
                          : tok.outcome === 'hint'
                            ? 'Resuelta con pista'
                            : tok.outcome === 'fail'
                              ? 'Fallada antes de acertar'
                              : undefined
                    }
                    className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 ${
                      tok.isTargetMove
                        ? 'border border-[#C9A462]/70 bg-[#C9A462]/20 font-semibold text-[#F4EBD7]'
                        : tok.isPlayerMove
                          ? 'bg-white/[0.04] text-[#ECEEF2]'
                          : 'text-[#9BA3B4]'
                    }`}
                  >
                    {tok.isTargetMove && (
                      <Target className="h-3 w-3 shrink-0 text-[#C9A462]" aria-hidden="true" />
                    )}
                    <span>{tok.label}</span>
                    {isFullLineCardSession && tok.isPlayerMove && dotCls && (
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${dotCls}`}
                        aria-hidden="true"
                      />
                    )}
                  </span>
                );
              })}
              {isCurrentlyAtTargetPosition && (
                <span className="inline-flex items-center gap-1 rounded border border-dashed border-[#C9A462]/65 bg-[#C9A462]/10 px-1.5 py-0.5 text-[11px] text-[#F4EBD7]">
                  <Target className="h-3 w-3 text-[#C9A462]" aria-hidden="true" />
                  Tu jugada objetivo
                </span>
              )}
            </div>
          )}
        </div>
      </section>

      {/* Right: Breadcrumbs, Mastery/Favorite, Counters, Feedback, Hints & Completion Summary */}
      <aside className="study-scroll flex min-h-0 flex-col border-l border-white/[0.08] bg-[#15181E] max-md:w-full max-md:border-l-0 max-md:border-t max-md:border-white/[0.08] lg:overflow-y-auto">
        <div className="space-y-3 border-b border-white/[0.08] bg-[#13161C] px-5 py-3.5">
          <nav
            aria-label="Ubicación de la variante"
            className="flex flex-wrap items-center gap-1 text-[12px] text-[#9BA3B4]"
          >
            {activeBreadcrumbs.map((part, idx) => {
              const isLast = idx === activeBreadcrumbs.length - 1;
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
                    style={idx === 0 && activeSource?.accentColor ? { color: activeSource.accentColor } : undefined}
                  >
                    {part}
                  </span>
                </span>
              );
            })}
          </nav>

          {onUpdateLineStudyMeta && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div
                role="group"
                aria-label="Estado de dominio"
                className="inline-flex items-center gap-1 rounded-md border border-white/[0.07] bg-[#0F1115] p-0.5"
              >
                {MASTERY_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => onUpdateLineStudyMeta(activeLine.id, { mastery: opt.id })}
                    className={`whitespace-nowrap rounded-[4px] border px-2 py-1 text-[11px] font-medium transition-colors ${
                      activeMastery === opt.id
                        ? opt.activeClass
                        : 'border-transparent text-[#7C8699] hover:text-[#D4D9E4]'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => onUpdateLineStudyMeta(activeLine.id, { favorite: !activeFavorite })}
                aria-pressed={activeFavorite}
                className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                  activeFavorite
                    ? 'border-[#C9A462]/50 bg-[#C9A462]/14 text-[#F4EBD7]'
                    : 'border-white/[0.08] bg-[#161920] text-[#8F98AB] hover:text-[#ECEEF2]'
                }`}
              >
                <Star
                  className={`h-3.5 w-3.5 ${activeFavorite ? 'fill-[#C9A462] text-[#C9A462]' : ''}`}
                  aria-hidden="true"
                />
                <span>Favorita</span>
              </button>
            </div>
          )}
        </div>

        <div className="space-y-4 p-5">
          {/* Progress Bar + Counters */}
          <div className="space-y-3 rounded-lg border border-white/[0.08] bg-[#111419] p-4">
            <div className="flex items-baseline justify-between text-[12px]">
              <span className="text-[#8F98AB]">Progreso de la variante</span>
              <span className="font-mono tabular-nums text-[#ECEEF2]">
                {progressStats.current}/{progressStats.total} ({progressStats.pct}%)
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-[#0F1115]">
              <div
                className="h-full rounded-full bg-[#C9A462] transition-all duration-300"
                style={{ width: `${progressStats.pct}%` }}
              />
            </div>

            <div className="grid grid-cols-3 gap-2 pt-1 text-center">
              <div className="rounded border border-white/[0.06] bg-[#111419] py-2">
                <div className="font-mono text-[18px] font-semibold tabular-nums text-[#8ED0AC]">
                  {correctCount}
                </div>
                <div className="text-[10.5px] text-[#7C8699]">Acertadas</div>
              </div>
              <div className="rounded border border-white/[0.06] bg-[#111419] py-2">
                <div className="font-mono text-[18px] font-semibold tabular-nums text-[#E5A780]">
                  {mistakesCount}
                </div>
                <div className="text-[10.5px] text-[#7C8699]">Fallos</div>
              </div>
              <div className="rounded border border-white/[0.06] bg-[#111419] py-2">
                <div className="font-mono text-[18px] font-semibold tabular-nums text-[#D8B779]">
                  {streak}
                </div>
                <div className="text-[10.5px] text-[#7C8699]">Racha</div>
              </div>
            </div>
          </div>

          {/* Completion Summary Card */}
          {isComplete ? (
            <div className="space-y-4 rounded-lg border border-[#5FB88A]/40 bg-[#5FB88A]/[0.08] p-5">
              <div className="flex items-start gap-2.5">
                <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-[#8ED0AC]" aria-hidden="true" />
                <div>
                  <h2 className="font-serif text-[19px] font-semibold text-[#ECEEF2]">
                    {isRandomSession && randomRoundFinished
                      ? `¡Ronda completada! (${randomProgress.total} / ${randomProgress.total})`
                      : 'Línea completada'}
                  </h2>
                  <p className="mt-0.5 text-[12.5px] text-[#B8D8C6]">
                    Precisión sin ayuda:{' '}
                    <span className="font-mono text-[15px] font-semibold text-[#ECEEF2]">
                      {accuracyPct}%
                    </span>
                  </p>
                </div>
              </div>

              <p className="text-[12px] text-[#C8D0DF]">
                Acertadas: <strong className="font-mono">{correctCount}</strong> · Fallos:{' '}
                <strong className="font-mono">{mistakesCount}</strong>
                {assistedCount > 0 && (
                  <>
                    {' '}· Con ayuda: <strong className="font-mono">{assistedCount}</strong>
                  </>
                )}
              </p>

              {feedback?.comments && feedback.comments.length > 0 && (
                <div className="space-y-1.5 rounded border border-white/[0.1] bg-[#0F1115]/70 p-3 text-[12.5px] leading-relaxed text-[#D4D9E4]">
                  {feedback.comments.map((c, idx) => (
                    <p key={idx}>{c}</p>
                  ))}
                </div>
              )}

              {evaluatedSummary && isFullLineCardSession && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#C9A462]/25 bg-[#C9A462]/[0.06] px-3 py-2 text-[11.5px] text-[#E8D2A7]">
                  <span>
                    SM-2 actualizado: <strong className="font-mono">{evaluatedSummary.total}</strong>{' '}
                    {evaluatedSummary.total === 1 ? 'posición' : 'posiciones'}
                  </span>
                  <span className="font-mono text-[11px] tabular-nums text-[#C8D0DF]">
                    <span className="text-[#8ED0AC]">{evaluatedSummary.passed} bien</span>
                    {evaluatedSummary.hinted > 0 && (
                      <>
                        {' · '}
                        <span className="text-[#E8D2A7]">{evaluatedSummary.hinted} pista</span>
                      </>
                    )}
                    {evaluatedSummary.failed > 0 && (
                      <>
                        {' · '}
                        <span className="text-[#E5A780]">{evaluatedSummary.failed} fallo</span>
                      </>
                    )}
                  </span>
                </div>
              )}

              {lastSm2Saved && (
                <div className="space-y-2 rounded-md border border-white/[0.1] bg-[#0F1115]/70 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                    <span className="font-medium text-[#ECEEF2]">
                      {formatNextReviewLabel(lastSm2Saved)}
                    </span>
                    <span className="font-mono text-[10.5px] tabular-nums text-[#8F98AB]">
                      EF {lastSm2Saved.easeFactor.toFixed(2)} · Rep {lastSm2Saved.repetitions}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                    {(
                      [
                        { id: 'again', label: 'Otra vez / Fallé', cls: 'border-[#D98C5F]/40 bg-[#D98C5F]/12 text-[#F0B896]' },
                        { id: 'hard', label: 'Difícil (pista)', cls: 'border-[#C9A462]/40 bg-[#C9A462]/12 text-[#F4EBD7]' },
                        { id: 'good', label: 'Bien', cls: 'border-[#5FB88A]/40 bg-[#5FB88A]/12 text-[#9ED8B9]' },
                        { id: 'easy', label: 'Fácil', cls: 'border-[#7DA2D6]/40 bg-[#7DA2D6]/12 text-[#A8C4EA]' },
                      ] as Array<{ id: Sm2Grade; label: string; cls: string }>
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => handleManualSm2Grade(opt.id)}
                        className={`rounded border px-2 py-1.5 text-[11px] font-medium transition-opacity ${opt.cls} ${
                          lastSm2Grade === opt.id ? 'ring-1 ring-white/40 opacity-100' : 'opacity-75 hover:opacity-100'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex flex-col gap-2 pt-1">
                {activePracticeKind === 'sm2' && sm2DueCards.length > 0 && (() => {
                  const shortCapReached =
                    sm2ShortCap !== null && sm2ShortCompletedCount >= sm2ShortCap;
                  if (shortCapReached) {
                    const remainingBatch = sm2DueCards.filter(
                      (c) => c.key !== activeSm2Card?.key
                    );
                    const nextBatch = remainingBatch.length > 0 ? remainingBatch : sm2DueCards;
                    const nextCap = Math.min(10, nextBatch.length);
                    return (
                      <div className="space-y-2 rounded-md border border-[#5FB88A]/35 bg-[#5FB88A]/10 px-3 py-2.5 text-center text-[12px] text-[#B8D8C6]">
                        <p className="font-semibold text-[#9ED8B9]">
                          ¡Tanda corta de {sm2ShortCap} completada!
                        </p>
                        <button
                          type="button"
                          onClick={() => startSm2Queue(nextBatch, nextCap)}
                          className="inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-[#C9A462] px-3 py-1.5 text-[12px] font-semibold text-[#111317] hover:bg-[#D8B779]"
                        >
                          <Zap className="h-3.5 w-3.5" aria-hidden="true" />
                          Otra tanda corta ({nextCap})
                        </button>
                      </div>
                    );
                  }
                  const nextCandidate =
                    sm2DueCards.find(
                      (c) =>
                        c.key !== activeSm2Card?.key &&
                        !sm2ShortSeenKeysRef.current.has(c.key)
                    ) ??
                    sm2DueCards.find((c) => c.key !== activeSm2Card?.key) ??
                    sm2DueCards[0];
                  return (
                    <button
                      type="button"
                      onClick={() => {
                        if (sm2ShortCap !== null) {
                          sm2ShortSeenKeysRef.current.add(nextCandidate.key);
                          setSm2ShortCompletedCount((c) => c + 1);
                        }
                        launchSm2Card(nextCandidate);
                      }}
                      className="inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-[#C9A462] px-3 py-2 text-[12.5px] font-semibold text-[#111317] hover:bg-[#D8B779]"
                    >
                      <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
                      {sm2ShortCap !== null
                        ? `Siguiente (${sm2ShortCompletedCount}/${sm2ShortCap})`
                        : `Siguiente tarjeta SM-2 (${sm2DueCards.length})`}
                    </button>
                  );
                })()}
                {activePracticeKind === 'sm2' && sm2DueCards.length === 0 && (
                  <div className="rounded-md border border-[#5FB88A]/35 bg-[#5FB88A]/10 px-3 py-2 text-center text-[12px] text-[#B8D8C6]">
                    {sm2CardStats.totalDueReviewsBeforeCap > 0 ||
                    sm2CardStats.totalNewEligibleBeforeCap > 0
                      ? '¡Meta diaria alcanzada! El resto queda para mañana sin penalización.'
                      : '¡Al día! No quedan tarjetas pendientes hoy.'}
                  </div>
                )}
                {activePracticeKind === 'weak' && weakPoints.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      const nextIdx = (weakQueueIndex + 1) % weakPoints.length;
                      const next = weakPoints[nextIdx];
                      launchWeakItem(next, nextIdx);
                    }}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-[#D98C5F] px-3 py-2 text-[12.5px] font-semibold text-[#111317] hover:bg-[#E5A077]"
                  >
                    <Target className="h-3.5 w-3.5" aria-hidden="true" />
                    Siguiente punto débil
                  </button>
                )}
                {isRandomSession && availableBranches.length > 0 && (
                  randomRoundFinished ? (
                    <button
                      type="button"
                      onClick={() =>
                        startRandomSession(
                          playerSide,
                          undefined,
                          activeRandomBranchRef.current?.key
                        )
                      }
                      className="inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-[#C9A462] px-3 py-2 text-[12.5px] font-semibold text-[#111317] hover:bg-[#D8B779]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                      Repetir ronda ({randomProgress.total})
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => advanceRandomRound(playerSide, true)}
                      className="inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-[#C9A462] px-3 py-2 text-[12.5px] font-semibold text-[#111317] hover:bg-[#D8B779]"
                    >
                      <Shuffle className="h-3.5 w-3.5" aria-hidden="true" />
                      Siguiente variante aleatoria
                    </button>
                  )
                )}
                {isRandomSession && activeRandomBranchRef.current && (
                  <button
                    type="button"
                    onClick={handleMarkBranchCompleted}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-[#5FB88A]/35 bg-[#5FB88A]/[0.08] px-3 py-1.5 text-[12px] font-medium text-[#A9DFC1] transition-colors hover:border-[#5FB88A]/60 hover:bg-[#5FB88A]/15"
                  >
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    Completada (ocultar de la cola)
                  </button>
                )}
                <div className="flex flex-col gap-2 sm:flex-row">
                  <button
                    type="button"
                    onClick={handleRepeatLine}
                    className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-2 text-[12.5px] ${
                      isRandomSession || activePracticeKind !== 'normal'
                        ? 'border border-white/[0.14] bg-[#161920] font-medium text-[#ECEEF2] hover:border-[#C9A462]/50'
                        : 'bg-[#C9A462] font-semibold text-[#111317] hover:bg-[#D8B779]'
                    }`}
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    Repetir línea
                  </button>
                  <button
                    type="button"
                    onClick={handleBackToSelector}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-white/[0.14] bg-[#161920] px-3 py-2 text-[12.5px] font-medium text-[#ECEEF2] hover:border-[#C9A462]/50"
                  >
                    {isRandomSession && randomRoundFinished
                      ? 'Cambiar capítulo / profundidad'
                      : 'Elegir otra variante'}
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <>
              {/* Feedback & Marin Commentary */}
              {feedback && (
                <div
                  className={`space-y-2 rounded-lg border p-4 text-[12.5px] ${
                    feedback.kind === 'wrong'
                      ? 'border-[#D98C5F]/45 bg-[#D98C5F]/[0.09] text-[#E8B28F]'
                      : feedback.kind === 'correct' || feedback.kind === 'subvariation'
                        ? 'border-[#5FB88A]/35 bg-[#5FB88A]/[0.08] text-[#9ED8B9]'
                        : feedback.kind === 'hint' || feedback.kind === 'revealed'
                          ? 'border-[#C9A462]/35 bg-[#C9A462]/[0.08] text-[#E8D2A7]'
                          : 'border-white/[0.08] bg-[#15181E] text-[#D4D9E4]'
                  }`}
                >
                  <div className="flex items-start gap-2">
                    {feedback.kind === 'wrong' ? (
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    ) : feedback.kind === 'correct' || feedback.kind === 'subvariation' ? (
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    ) : null}
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <p className="font-semibold">{feedback.title}</p>
                      {feedback.detail && <p className="text-[12px] opacity-90">{feedback.detail}</p>}
                    </div>
                  </div>
                  {feedback.kind === 'wrong' && onOpenInStudy && (
                    <div className="flex justify-end pt-0.5">
                      <button
                        type="button"
                        onClick={() => onOpenInStudy(activeLine, currentNode)}
                        className="inline-flex items-center gap-1.5 rounded border border-[#C9A462]/40 bg-[#C9A462]/12 px-2.5 py-1 text-[11.5px] font-medium text-[#E8D2A7] transition-colors hover:border-[#C9A462]/65 hover:bg-[#C9A462]/20 hover:text-[#F8EFE0]"
                      >
                        <BookOpen className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>Ver en Estudio</span>
                      </button>
                    </div>
                  )}
                  {feedback.comments && feedback.comments.length > 0 && (
                    <div className="space-y-1.5 border-t border-white/[0.08] pt-2 text-[12.5px] leading-relaxed text-[#DFE3EC]">
                      {feedback.comments.map((c, idx) => (
                        <p key={idx}>{c}</p>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Opponent Advance (automatic in full-line card mode, manual otherwise) */}
              {isWaitingForOpponent && !isAutoOpponentMode && (
                <div className="space-y-2">
                  <button
                    type="button"
                    onClick={() => handlePlayOpponentMove()}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-md bg-[#C9A462] px-4 py-2.5 text-[13px] font-semibold text-[#111317] transition-colors hover:bg-[#D8B779] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A462]/80"
                  >
                    <span>Siguiente jugada</span>
                    <kbd className="rounded bg-[#111317]/15 px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-[#111317]/80">
                      → / Espacio
                    </kbd>
                    <ChevronRight className="h-4 w-4" aria-hidden="true" />
                  </button>

                  {expectedNextNodes.length > 1 && (
                    <div className="rounded-md border border-white/[0.08] bg-[#111419] px-3 py-2">
                      <p className="mb-1.5 text-[11px] text-[#8F98AB]">
                        Elegir respuesta del rival en esta bifurcación:
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {expectedNextNodes.map((optNode) => {
                          const isTarget = targetNextNode?.id === optNode.id;
                          return (
                            <button
                              key={optNode.id}
                              type="button"
                              onClick={() => handlePlayOpponentMove(optNode)}
                              className={`rounded border px-2 py-1 font-mono text-[11.5px] transition-colors ${
                                isTarget
                                  ? 'border-[#C9A462]/50 bg-[#C9A462]/15 text-[#F4EBD7] hover:bg-[#C9A462]/25'
                                  : 'border-white/[0.12] bg-[#161920] text-[#C8D0DF] hover:border-[#C9A462]/45 hover:text-[#ECEEF2]'
                              }`}
                            >
                              {formatMoveNumberPrefix(optNode)}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Help Controls */}
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  disabled={isWaitingForOpponent || currentTurn !== playerSide}
                  onClick={handleHint}
                  className="inline-flex items-center justify-center gap-1.5 rounded-md border border-[#C9A462]/40 bg-[#C9A462]/10 px-3 py-2 text-[12.5px] font-medium text-[#E8D2A7] hover:bg-[#C9A462]/20 disabled:opacity-45"
                >
                  <Lightbulb className="h-3.5 w-3.5" aria-hidden="true" />
                  {hintStep === 0 ? 'Pista' : hintStep === 1 ? 'Pista (2/2)' : 'Pista (mostrada)'}
                </button>
                <button
                  type="button"
                  disabled={isWaitingForOpponent || currentTurn !== playerSide}
                  onClick={handleRevealSolution}
                  className="inline-flex items-center justify-center gap-1.5 rounded-md border border-white/[0.12] bg-[#161920] px-3 py-2 text-[12.5px] font-medium text-[#D4D9E4] hover:border-[#C9A462]/45 hover:text-[#ECEEF2] disabled:opacity-45"
                >
                  <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                  Ver solución
                </button>
              </div>

              <div className="flex flex-wrap gap-2">
                {isRandomSession && availableBranches.length > 1 && (
                  <button
                    type="button"
                    onClick={() => advanceRandomRound(playerSide, false)}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-[#C9A462]/35 bg-[#C9A462]/[0.08] px-3 py-1.5 text-[12px] font-medium text-[#E8D2A7] hover:bg-[#C9A462]/15"
                  >
                    <Shuffle className="h-3.5 w-3.5" aria-hidden="true" />
                    Otra aleatoria
                  </button>
                )}
                {isRandomSession && activeRandomBranchRef.current && (
                  <button
                    type="button"
                    onClick={handleMarkBranchCompleted}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-[#5FB88A]/30 bg-[#5FB88A]/[0.07] px-3 py-1.5 text-[12px] font-medium text-[#A9DFC1] transition-colors hover:border-[#5FB88A]/55 hover:bg-[#5FB88A]/14"
                  >
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    Completada
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleRepeatLine}
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-white/[0.08] bg-[#111419] px-3 py-1.5 text-[12px] text-[#9BA3B4] hover:text-[#ECEEF2]"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  Repetir línea
                </button>
                <button
                  type="button"
                  onClick={handleSuspendCurrentPosition}
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-white/[0.08] bg-[#111419] px-3 py-1.5 text-[11.5px] text-[#8F98AB] transition-colors hover:border-white/[0.2] hover:text-[#ECEEF2]"
                >
                  <Ban className="h-3 w-3" aria-hidden="true" />
                  Ya la sé / No preguntar más
                </button>
                <button
                  type="button"
                  onClick={handleBackToSelector}
                  className="flex-1 rounded-md border border-white/[0.08] bg-[#111419] px-3 py-1.5 text-[12px] text-[#9BA3B4] hover:text-[#ECEEF2]"
                >
                  Elegir otra variante
                </button>
              </div>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
