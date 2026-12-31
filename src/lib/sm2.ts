import type {
  ChapterWaveState,
  ImportedLine,
  MyGameRecord,
  Sm2Grade,
  Sm2Record,
  VariationNode,
} from '../types/database';
import { normalizeFen } from './chessUtils';
import { type DatabaseIndex, queryPosition } from './databaseIndex';
import { getNodeVariations } from './chapterTreeMerger';
import { compareGameWithRepertoire } from './myGames';

export const DEFAULT_EASE_FACTOR = 2.5;
export const MIN_EASE_FACTOR = 1.3;
export const MAX_EASE_FACTOR = 5.0;
export const MAX_SM2_INTERVAL_DAYS = 3650; // 10-year cap prevents exponential Date overflow
export const DEFAULT_MAX_TRAINING_MOVES = 15; // 15 full moves = 30 plies
export const DEFAULT_NEW_PER_DAY = 6;
export const DEFAULT_REVIEWS_PER_DAY = 25;
export const CONSOLIDATED_INTERVAL_DAYS = 14;
export const CRITICAL_CONSECUTIVE_LAPSES = 4;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MAX_SAFE_DATE_MS = 8_640_000_000_000_000 - MS_PER_DAY;

function safeNowDate(value: unknown): Date {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const d = new Date(Math.max(-MAX_SAFE_DATE_MS, Math.min(MAX_SAFE_DATE_MS, value)));
    if (Number.isFinite(d.getTime())) return d;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      const d = new Date(Math.max(-MAX_SAFE_DATE_MS, Math.min(MAX_SAFE_DATE_MS, parsed)));
      if (Number.isFinite(d.getTime())) return d;
    }
  }
  return new Date();
}

function sanitizeIntervalDays(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(MAX_SM2_INTERVAL_DAYS, Math.round(num));
}

function sanitizeEaseFactor(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_EASE_FACTOR;
  return Math.min(MAX_EASE_FACTOR, Math.max(MIN_EASE_FACTOR, num));
}

function sanitizeNonNegativeInt(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(1_000_000, Math.floor(num));
}

function sanitizeIsoString(value: unknown, fallbackIso: string): string {
  if (typeof value !== 'string' || !value.trim()) return fallbackIso;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return fallbackIso;
  const clamped = Math.max(-MAX_SAFE_DATE_MS, Math.min(MAX_SAFE_DATE_MS, parsed));
  return new Date(clamped).toISOString();
}

/**
 * Legacy line-level SM-2 key (retained only for migrating/reading old records).
 */
export function makeLineSm2Key(lineId: string, side: 'w' | 'b'): string {
  return `line:${lineId}:${side}`;
}

/**
 * Canonical unique key for SM-2 position cards: strictly the first 4 fields
 * of the FEN (piece placement, active turn, castling rights, en passant),
 * ignoring halfmove clock and fullmove number.
 */
export function makePositionSm2Key(fen: string): string {
  return normalizeFen(fen);
}

/**
 * Returns local calendar date key 'YYYY-MM-DD' for daily anti-avalanche caps.
 */
export function getLocalDateKey(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export interface Sm2DailyUsage {
  date: string;
  newDone: number;
  reviewsDone: number;
}

/**
 * Extracts a normalized 4-field FEN from either a normalizedFen field or a
 * legacy `pos:<lineId>:<fen>:<side>` key. Returns null if not parseable.
 */
export function extractNormalizedFenFromSm2(rec: Partial<Sm2Record>): string | null {
  if (typeof rec.normalizedFen === 'string' && rec.normalizedFen.trim()) {
    const norm = normalizeFen(rec.normalizedFen);
    if (norm.split(' ').length === 4) return norm;
  }
  if (typeof rec.key === 'string') {
    const trimmed = rec.key.trim();
    if (trimmed.startsWith('pos:')) {
      const withoutPrefix = trimmed.slice(4);
      const lastColon = withoutPrefix.lastIndexOf(':');
      const firstColon = withoutPrefix.indexOf(':');
      if (firstColon !== -1 && lastColon > firstColon) {
        const maybeFen = withoutPrefix.slice(firstColon + 1, lastColon).trim();
        const norm = normalizeFen(maybeFen);
        if (norm.split(' ').length === 4 && norm.includes('/')) return norm;
      }
    } else if (!trimmed.startsWith('line:')) {
      const norm = normalizeFen(trimmed);
      if (norm.split(' ').length === 4 && norm.includes('/')) return norm;
    }
  }
  return null;
}

/**
 * Returns the 1-indexed ply (half-move) number of a variation node.
 * Examples: 1. c4 -> 1, 1... e5 -> 2, 15. O-O -> 29, 15... Re8 -> 30, 16. d4 -> 31.
 */
export function getMovePly(node: Pick<VariationNode, 'moveNumber' | 'turn'>): number {
  const moveNum = Math.max(1, node.moveNumber || 1);
  return (moveNum - 1) * 2 + (node.turn === 'w' ? 1 : 2);
}

function uniqueNonEmptyStrings(items: Array<string | undefined | null>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function createInitialSm2Record(params: {
  key: string;
  kind: 'line' | 'position';
  lineId: string;
  lineIds?: string[];
  chapterLabels?: string[];
  normalizedFen?: string;
  side: 'w' | 'b';
  minPly?: number;
  now?: Date;
}): Sm2Record {
  const nowIso = safeNowDate(params.now).toISOString();
  const normFen = params.normalizedFen ? normalizeFen(params.normalizedFen) : undefined;
  const canonicalKey = params.kind === 'position' && normFen ? normFen : params.key;
  const sideFromFen = normFen ? normFen.split(' ')[1] : undefined;
  const resolvedSide: 'w' | 'b' =
    sideFromFen === 'b' ? 'b' : sideFromFen === 'w' ? 'w' : params.side;
  const lineIds = uniqueNonEmptyStrings([...(params.lineIds ?? []), params.lineId]);
  const chapterLabels = uniqueNonEmptyStrings(params.chapterLabels ?? []);

  return {
    key: canonicalKey,
    kind: params.kind,
    lineId: params.lineId || lineIds[0] || '',
    ...(lineIds.length > 0 ? { lineIds } : {}),
    ...(chapterLabels.length > 0 ? { chapterLabels } : {}),
    normalizedFen: normFen,
    side: resolvedSide,
    ...(typeof params.minPly === 'number' && Number.isFinite(params.minPly)
      ? { minPly: params.minPly }
      : {}),
    interval: 0,
    repetitions: 0,
    easeFactor: DEFAULT_EASE_FACTOR,
    nextReview: nowIso,
    failCount: 0,
    consecutiveLapses: 0,
    isCritical: false,
    suspended: false,
    lastResult: 'pass',
    updatedAt: nowIso,
  };
}

/**
 * Merges two SM-2 records representing the exact same key/position.
 * Conflict rule: keep scheduling progress from the record with MORE repetitions;
 * on tie, keep the MOST RECENT (`updatedAt`). Never lose failCount, suspended flag,
 * critical flag, or chapter/line references.
 */
export function mergeTwoSm2Records(a: Sm2Record, b: Sm2Record): Sm2Record {
  const aReps = Math.max(0, a.repetitions || 0);
  const bReps = Math.max(0, b.repetitions || 0);
  const aTime = Date.parse(a.updatedAt || '') || 0;
  const bTime = Date.parse(b.updatedAt || '') || 0;

  let winner: Sm2Record;
  if (bReps > aReps) {
    winner = b;
  } else if (aReps > bReps) {
    winner = a;
  } else {
    winner = bTime >= aTime ? b : a;
  }

  const lineIds = uniqueNonEmptyStrings([
    ...(a.lineIds ?? []),
    a.lineId,
    ...(b.lineIds ?? []),
    b.lineId,
  ]);
  const chapterLabels = uniqueNonEmptyStrings([
    ...(a.chapterLabels ?? []),
    ...(b.chapterLabels ?? []),
  ]);
  const minPlyCandidates = [a.minPly, b.minPly].filter(
    (v): v is number => typeof v === 'number' && Number.isFinite(v)
  );
  const minPly = minPlyCandidates.length > 0 ? Math.min(...minPlyCandidates) : undefined;
  const normFen = winner.normalizedFen
    ? normalizeFen(winner.normalizedFen)
    : a.normalizedFen
      ? normalizeFen(a.normalizedFen)
      : b.normalizedFen
        ? normalizeFen(b.normalizedFen)
        : undefined;

  const latestFailedAt = [a.lastFailedAt, b.lastFailedAt]
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .sort()
    .pop();
  const consecutiveLapses = Math.max(0, winner.consecutiveLapses ?? 0);
  // Keep suspended state from the most recently updated record
  const newest = bTime >= aTime ? b : a;
  const suspended = Boolean(newest.suspended);
  const isCritical = Boolean(winner.isCritical || consecutiveLapses >= CRITICAL_CONSECUTIVE_LAPSES);

  return {
    ...winner,
    key: winner.kind === 'position' && normFen ? normFen : winner.key,
    normalizedFen: normFen,
    lineId: winner.lineId || lineIds[0] || '',
    ...(lineIds.length > 0 ? { lineIds } : {}),
    ...(chapterLabels.length > 0 ? { chapterLabels } : {}),
    ...(minPly !== undefined ? { minPly } : {}),
    failCount: Math.max(a.failCount || 0, b.failCount || 0),
    consecutiveLapses,
    ...(latestFailedAt ? { lastFailedAt: latestFailedAt } : {}),
    isCritical,
    suspended,
  };
}

/**
 * Migrates/deduplicates an arbitrary map of SM-2 records so every position card
 * is keyed uniquely by its 4-field normalized FEN.
 */
export function deduplicateSm2Records(
  records: Record<string, Sm2Record>
): {
  records: Record<string, Sm2Record>;
  obsoleteKeys: string[];
  changedKeys: string[];
  mergedCount: number;
} {
  const out: Record<string, Sm2Record> = {};
  const obsoleteKeySet = new Set<string>();
  const changedKeySet = new Set<string>();
  let mergedCount = 0;

  for (const [rawKey, rec] of Object.entries(records)) {
    const isPosition = rec.kind === 'position' || rawKey.startsWith('pos:');
    const normFen = isPosition ? extractNormalizedFenFromSm2(rec) : null;
    const canonicalKey = isPosition && normFen ? normFen : rec.key || rawKey;

    const sideFromFen = normFen ? normFen.split(' ')[1] : undefined;
    const resolvedSide: 'w' | 'b' =
      sideFromFen === 'b' ? 'b' : sideFromFen === 'w' ? 'w' : rec.side === 'b' ? 'b' : 'w';

    const lineIds = uniqueNonEmptyStrings([...(rec.lineIds ?? []), rec.lineId]);
    const chapterLabels = uniqueNonEmptyStrings(rec.chapterLabels ?? []);
    const consecutiveLapses =
      typeof rec.consecutiveLapses === 'number' && Number.isFinite(rec.consecutiveLapses)
        ? Math.max(0, Math.floor(rec.consecutiveLapses))
        : 0;
    const isCritical = Boolean(
      rec.isCritical || consecutiveLapses >= CRITICAL_CONSECUTIVE_LAPSES
    );

    const safeInterval = sanitizeIntervalDays(rec.interval);
    const safeReps = sanitizeNonNegativeInt(rec.repetitions);
    const safeEase = +sanitizeEaseFactor(rec.easeFactor).toFixed(2);
    const safeFailCount = sanitizeNonNegativeInt(rec.failCount);
    const fallbackIso = new Date().toISOString();
    const safeUpdatedAt = sanitizeIsoString(rec.updatedAt, fallbackIso);
    const safeNextReview = sanitizeIsoString(rec.nextReview, safeUpdatedAt);
    const safeLastFailedAt =
      typeof rec.lastFailedAt === 'string' && rec.lastFailedAt.trim()
        ? sanitizeIsoString(rec.lastFailedAt, safeUpdatedAt)
        : undefined;

    const normalized: Sm2Record = {
      ...rec,
      key: canonicalKey,
      kind: isPosition ? 'position' : rec.kind,
      normalizedFen: normFen ?? rec.normalizedFen,
      side: resolvedSide,
      lineId: rec.lineId || lineIds[0] || '',
      ...(lineIds.length > 0 ? { lineIds } : {}),
      ...(chapterLabels.length > 0 ? { chapterLabels } : {}),
      interval: safeInterval,
      repetitions: safeReps,
      easeFactor: safeEase,
      failCount: safeFailCount,
      nextReview: safeNextReview,
      updatedAt: safeUpdatedAt,
      ...(safeLastFailedAt ? { lastFailedAt: safeLastFailedAt } : {}),
      consecutiveLapses,
      isCritical,
      suspended: Boolean(rec.suspended),
    };

    const wasCorrupted =
      rec.interval !== safeInterval ||
      rec.repetitions !== safeReps ||
      rec.easeFactor !== safeEase ||
      rec.failCount !== safeFailCount ||
      rec.nextReview !== safeNextReview ||
      rec.updatedAt !== safeUpdatedAt;

    if (canonicalKey !== rawKey || canonicalKey !== rec.key) {
      obsoleteKeySet.add(rawKey);
      if (rec.key && rec.key !== canonicalKey) obsoleteKeySet.add(rec.key);
      changedKeySet.add(canonicalKey);
    } else if (wasCorrupted) {
      changedKeySet.add(canonicalKey);
    }

    const existing = out[canonicalKey];
    if (!existing) {
      out[canonicalKey] = normalized;
    } else {
      out[canonicalKey] = mergeTwoSm2Records(existing, normalized);
      changedKeySet.add(canonicalKey);
      mergedCount++;
    }
  }

  for (const liveKey of Object.keys(out)) {
    obsoleteKeySet.delete(liveKey);
  }

  return {
    records: out,
    obsoleteKeys: Array.from(obsoleteKeySet),
    changedKeys: Array.from(changedKeySet),
    mergedCount,
  };
}

function addDaysIso(base: Date, days: number): string {
  const validBase = safeNowDate(base);
  const safeDays = sanitizeIntervalDays(days);
  const targetMs = validBase.getTime() + safeDays * MS_PER_DAY;
  const clampedMs = Number.isFinite(targetMs)
    ? Math.max(-MAX_SAFE_DATE_MS, Math.min(MAX_SAFE_DATE_MS, targetMs))
    : validBase.getTime();
  return new Date(clampedMs).toISOString();
}

/**
 * Anti-avalanche SM-2 scheduler:
 * - Initial `good` progression: 1d -> 4d -> 12d -> 30d -> round(interval * easeFactor)
 * - Soft failure landing: if failing a consolidated card (interval >= 14d) on its 1st
 *   consecutive lapse, drop to 3–4 days instead of resetting to 1 day.
 * - Reset to 1 day only on 2+ consecutive lapses (or when interval < 14d).
 * - Minimum easeFactor clamped at 1.3.
 * - Auto-flag `isCritical: true` at >= 4 consecutive lapses so it leaves the daily loop.
 */
export function applySm2Grade(
  base: Sm2Record,
  grade: Sm2Grade,
  now: Date = new Date()
): Sm2Record {
  const validNow = safeNowDate(now);
  const prevInterval = sanitizeIntervalDays(base.interval);
  const prevReps = sanitizeNonNegativeInt(base.repetitions);
  const prevEase = sanitizeEaseFactor(base.easeFactor);
  const prevFails = sanitizeNonNegativeInt(base.failCount);
  const prevConsecutive = sanitizeNonNegativeInt(base.consecutiveLapses);

  let interval = prevInterval;
  let repetitions = prevReps;
  let easeFactor = prevEase;
  let failCount = prevFails;
  let consecutiveLapses = prevConsecutive;
  let lastFailedAt = base.lastFailedAt;
  let isCritical = Boolean(base.isCritical);
  let lastResult: Sm2Record['lastResult'] = 'pass';
  const nowIso = validNow.toISOString();

  if (grade === 'again') {
    failCount = prevFails + 1;
    consecutiveLapses = prevConsecutive + 1;
    lastFailedAt = nowIso;
    easeFactor = Math.max(MIN_EASE_FACTOR, +(prevEase - 0.2).toFixed(2));
    lastResult = 'fail';

    if (prevInterval >= CONSOLIDATED_INTERVAL_DAYS && consecutiveLapses === 1) {
      // Soft landing for long-interval cards on first lapse: 3–4 days instead of 1
      interval = prevInterval >= 24 ? 4 : 3;
      repetitions = Math.max(1, prevReps - 1);
    } else {
      // Reset to 1 day on 2+ consecutive lapses or short-interval cards
      interval = 1;
      repetitions = 0;
    }

    if (consecutiveLapses >= CRITICAL_CONSECUTIVE_LAPSES) {
      isCritical = true;
    }
  } else if (grade === 'hard') {
    interval = prevInterval <= 1 ? 1 : Math.max(1, Math.round(prevInterval * 1.2));
    easeFactor = Math.max(MIN_EASE_FACTOR, +(prevEase - 0.15).toFixed(2));
    lastResult = 'hint';
  } else if (grade === 'good') {
    consecutiveLapses = 0;
    isCritical = false;
    repetitions = prevReps + 1;
    if (prevReps === 0) {
      interval = 1;
    } else if (prevReps === 1) {
      interval = 4;
    } else if (prevReps === 2) {
      interval = 12;
    } else if (prevReps === 3) {
      interval = 30;
    } else {
      interval = Math.max(1, Math.round(prevInterval * prevEase));
    }
    easeFactor = Math.max(MIN_EASE_FACTOR, +prevEase.toFixed(2));
    lastResult = 'pass';
  } else {
    // easy
    consecutiveLapses = 0;
    isCritical = false;
    repetitions = prevReps + 1;
    if (prevReps === 0) {
      interval = 4;
    } else if (prevReps === 1) {
      interval = 8;
    } else if (prevReps === 2) {
      interval = 16;
    } else if (prevReps === 3) {
      interval = 36;
    } else {
      interval = Math.max(1, Math.round(prevInterval * prevEase * 1.3));
    }
    easeFactor = Math.max(MIN_EASE_FACTOR, +(prevEase + 0.15).toFixed(2));
    lastResult = 'pass';
  }

  const safeNextInterval = sanitizeIntervalDays(interval);
  const safeNextEase = +sanitizeEaseFactor(easeFactor).toFixed(2);

  return {
    ...base,
    interval: safeNextInterval,
    repetitions,
    easeFactor: safeNextEase,
    failCount,
    consecutiveLapses,
    ...(lastFailedAt ? { lastFailedAt } : {}),
    isCritical,
    lastResult,
    nextReview: addDaysIso(validNow, safeNextInterval),
    updatedAt: nowIso,
  };
}

export function computeAutomaticSm2Grade(
  mistakesCount: number,
  assistedCount: number
): Sm2Grade {
  if (mistakesCount > 0) return 'again';
  if (assistedCount > 0) return 'hard';
  return 'good';
}

export function getEndOfTodayMs(now: Date = new Date()): number {
  const end = new Date(now);
  end.setHours(23, 59, 59, 999);
  return end.getTime();
}

export function getStartOfDayMs(date: Date | number): number {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function getOverdueDays(record: Sm2Record | undefined, now: Date = new Date()): number {
  if (!record) return 0;
  const dueMs = Date.parse(record.nextReview);
  if (!Number.isFinite(dueMs)) return 0;
  const diff = Math.round((getStartOfDayMs(now) - getStartOfDayMs(dueMs)) / MS_PER_DAY);
  return Math.max(0, diff);
}

/**
 * Relative urgency for smart backlog sorting: overdueDays / max(1, interval).
 */
export function getRelativeUrgency(record: Sm2Record | undefined, now: Date = new Date()): number {
  if (!record) return 0;
  const overdue = getOverdueDays(record, now);
  return overdue / Math.max(1, record.interval || 1);
}

export function isSm2DueToday(
  record: Sm2Record | undefined,
  now: Date = new Date()
): boolean {
  if (!record) return true; // unreviewed positions are eligible to start today
  if (record.suspended || record.isCritical) return false;
  const dueMs = Date.parse(record.nextReview);
  if (!Number.isFinite(dueMs)) return true;
  return dueMs <= getEndOfTodayMs(now);
}

export function isSm2NewCard(record: Sm2Record | undefined): boolean {
  if (!record) return true;
  // Considered "new" only if it was never actually graded/reviewed
  return record.interval === 0 && record.repetitions === 0 && record.failCount === 0 && record.lastResult !== 'fail';
}

export function formatNextReviewLabel(
  record: Sm2Record | undefined,
  now: Date = new Date()
): string {
  if (!record) return 'Nueva (pendiente hoy)';
  if (record.suspended) return 'Suspendida (no se pregunta)';
  if (record.isCritical) return 'Crítica (fuera de la cola diaria)';
  const dueMs = Date.parse(record.nextReview);
  if (!Number.isFinite(dueMs)) return 'Próximo repaso: hoy';
  const diffDays = Math.round((getStartOfDayMs(dueMs) - getStartOfDayMs(now)) / MS_PER_DAY);

  if (diffDays < 0) {
    const abs = Math.abs(diffDays);
    return `Atrasada (${abs} ${abs === 1 ? 'día' : 'días'})`;
  }
  if (diffDays === 0) return 'Próximo repaso: hoy';
  if (diffDays === 1) return 'Próximo repaso: mañana (1 día)';
  return `Próximo repaso: en ${diffDays} días`;
}

export function formatDueShortBadge(
  record: Sm2Record | undefined,
  now: Date = new Date()
): string {
  if (!record) return 'Nueva';
  if (record.suspended) return 'Suspendida';
  if (record.isCritical) return 'Crítica';
  const dueMs = Date.parse(record.nextReview);
  if (!Number.isFinite(dueMs)) return 'Hoy';
  const diffDays = Math.round((getStartOfDayMs(dueMs) - getStartOfDayMs(now)) / MS_PER_DAY);
  if (diffDays < 0) return `Atrasada ${Math.abs(diffDays)}d`;
  if (diffDays === 0) return 'Hoy';
  if (diffDays === 1) return 'Mañana';
  return `En ${diffDays}d`;
}

/**
 * Smart backlog comparator for due SM-2 review cards:
 * 1. Recent failures first (`lastResult === 'fail'` or `consecutiveLapses > 0`).
 * 2. Higher relative urgency (`overdueDays / max(1, interval)`).
 * 3. Lower `easeFactor` (harder positions first).
 */
export function compareDueReviewBacklog(
  a: Sm2Record | undefined,
  b: Sm2Record | undefined,
  now: Date = new Date()
): number {
  const aRecentFail =
    a && (a.lastResult === 'fail' || (a.consecutiveLapses ?? 0) > 0) ? 1 : 0;
  const bRecentFail =
    b && (b.lastResult === 'fail' || (b.consecutiveLapses ?? 0) > 0) ? 1 : 0;
  if (aRecentFail !== bRecentFail) return bRecentFail - aRecentFail;

  const aUrgency = getRelativeUrgency(a, now);
  const bUrgency = getRelativeUrgency(b, now);
  if (Math.abs(aUrgency - bUrgency) > 1e-6) return bUrgency - aUrgency;

  const aEase = a?.easeFactor ?? DEFAULT_EASE_FACTOR;
  const bEase = b?.easeFactor ?? DEFAULT_EASE_FACTOR;
  if (Math.abs(aEase - bEase) > 1e-6) return aEase - bEase;

  const aLapses = a?.consecutiveLapses ?? 0;
  const bLapses = b?.consecutiveLapses ?? 0;
  return bLapses - aLapses;
}

export interface Sm2PositionCardItem {
  key: string; // Normalized 4-field FEN
  normalizedFen: string;
  side: 'w' | 'b';
  line: ImportedLine; // Primary line to open in TrainView
  startNode: VariationNode | null; // Parent node right before the user's move (null = start)
  volumeLabel: string;
  volumeAccent: string;
  chapterKey: string;
  chapterLabel: string;
  lineIds: string[]; // All lines containing this position
  chapterKeys: string[]; // All chapter keys containing this position
  chapterLabels: string[]; // All chapters containing this position
  expectedSans: string[]; // Valid repertoire move SANs from this position
  moveHintLabel: string; // e.g. "Después de 5. Nc3" or "Posición inicial"
  minPly: number; // Shallowest ply (1-indexed move ply of the player's expected move)
  sm2?: Sm2Record;
  isNew: boolean;
  isDueReview: boolean;
  isDue: boolean;
  isSuspended: boolean;
  isCritical: boolean;
  waveState: ChapterWaveState; // effective wave state across chapters containing this card
}

export interface Sm2LineEntryInput {
  line: ImportedLine;
  volumeLabel: string;
  volumeAccent: string;
  chapterKey: string;
  chapterLabel: string;
}

export interface ChapterSm2Progress {
  chapterKey: string;
  chapterLabel: string;
  volumeId: string;
  volumeLabel: string;
  volumeAccent: string;
  waveState: ChapterWaveState;
  totalUnique: number;
  unseenCount: number; // Por ver
  learningCount: number; // Aprendiendo (interval < 14d, active)
  consolidatedCount: number; // Consolidada (interval >= 14d)
  criticalCount: number; // Críticas (>= 4 fallos consecutivos)
  suspendedCount: number; // Suspendidas ("Ya la sé")
  dueReviewsCount: number;
  newAvailableCount: number;
}

function getAllChildNodes(node: VariationNode): VariationNode[] {
  const out: VariationNode[] = [];
  const seen = new Set<string>();
  const add = (candidate: VariationNode | undefined) => {
    if (!candidate || seen.has(candidate.id)) return;
    seen.add(candidate.id);
    out.push(candidate);
  };
  for (const child of node.children ?? []) add(child);
  for (const alt of getNodeVariations(node)) add(alt);
  return out;
}

function formatBeforeMove(node: VariationNode | null): string {
  if (!node) return 'Posición inicial (jugada 1)';
  const prefix = node.turn === 'w' ? `${node.moveNumber}. ` : `${node.moveNumber}... `;
  return `Después de ${prefix}${node.san}`;
}

function resolveEffectiveWaveState(
  chapterKeys: string[],
  chapterStates: Record<string, ChapterWaveState>
): ChapterWaveState {
  let hasMaintenance = false;
  for (const ck of chapterKeys) {
    const st = chapterStates[ck] ?? 'active';
    if (st === 'active') return 'active';
    if (st === 'maintenance') hasMaintenance = true;
  }
  return hasMaintenance ? 'maintenance' : 'paused';
}

/**
 * Generates deduplicated SM-2 position cards indexed by normalized 4-field FEN
 * across `poolEntries`, respecting:
 * - `maxPly` (default 30 plies = 15 full moves)
 * - Chapter wave states (`active` / `maintenance` / `paused`)
 * - Suspended cards (`suspended: true`) & critical cards (`isCritical: true`)
 * - Daily anti-avalanche caps (`newRemaining`, `reviewsRemaining`)
 * - Smart backlog sorting for due reviews
 */
function hashSeedString(value: string): number {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleWithRng<T>(items: T[], rng: () => number): T[] {
  const arr = items.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function pickInterleavedByChapter<T extends { chapterKey: string }>(
  items: T[],
  limit: number,
  rng: () => number,
  preserveOrderWithinChapter: boolean
): T[] {
  if (limit <= 0 || items.length === 0) return [];
  const buckets = new Map<string, T[]>();
  for (const item of items) {
    let list = buckets.get(item.chapterKey);
    if (!list) {
      list = [];
      buckets.set(item.chapterKey, list);
    }
    list.push(item);
  }

  const chapterKeys = Array.from(buckets.keys());
  if (!preserveOrderWithinChapter) {
    for (const key of chapterKeys) {
      buckets.set(key, shuffleWithRng(buckets.get(key)!, rng));
    }
  }

  const result: T[] = [];
  const cursors = new Map<string, number>();
  for (const key of chapterKeys) cursors.set(key, 0);

  let remainingChapters = chapterKeys;
  while (result.length < limit && remainingChapters.length > 0) {
    const roundOrder = shuffleWithRng(remainingChapters, rng);
    const nextRemaining: string[] = [];
    for (const key of roundOrder) {
      if (result.length >= limit) break;
      const bucket = buckets.get(key)!;
      const idx = cursors.get(key)!;
      if (idx < bucket.length) {
        result.push(bucket[idx]);
        cursors.set(key, idx + 1);
        if (idx + 1 < bucket.length) {
          nextRemaining.push(key);
        }
      }
    }
    remainingChapters = nextRemaining;
  }

  return result;
}

function spreadByChapter<T extends { chapterKey: string }>(
  items: T[],
  rng: () => number
): T[] {
  if (items.length <= 1) return items.slice();
  const pool = shuffleWithRng(items, rng);
  const result: T[] = [];
  let prevChapterKey: string | null = null;

  while (pool.length > 0) {
    let pickIdx = 0;
    if (prevChapterKey !== null) {
      const diffIdx = pool.findIndex((item) => item.chapterKey !== prevChapterKey);
      if (diffIdx !== -1) pickIdx = diffIdx;
    }
    const [picked] = pool.splice(pickIdx, 1);
    result.push(picked);
    prevChapterKey = picked.chapterKey;
  }

  return result;
}

export function buildSm2PositionCards(params: {
  poolEntries: Sm2LineEntryInput[];
  allEntries?: Sm2LineEntryInput[];
  sm2Records: Record<string, Sm2Record>;
  chapterStates?: Record<string, ChapterWaveState>;
  playerSide: 'w' | 'b';
  maxPly?: number | null; // null = unlimited; default 30 (15 full moves)
  dailyNewLimit?: number;
  dailyReviewLimit?: number;
  newDoneToday?: number;
  reviewsDoneToday?: number;
  now?: Date;
}): {
  allCards: Sm2PositionCardItem[];
  dueReviewCards: Sm2PositionCardItem[];
  dueNewCards: Sm2PositionCardItem[];
  dueCards: Sm2PositionCardItem[]; // Combined daily session queue respecting caps
  totalDueReviewsBeforeCap: number;
  totalNewEligibleBeforeCap: number;
  criticalCards: Sm2PositionCardItem[];
  suspendedCards: Sm2PositionCardItem[];
  mergedDuplicatesCount: number;
  excludedDeepCount: number;
  excludedPausedCount: number;
  chapterProgress: ChapterSm2Progress[];
} {
  const {
    poolEntries,
    allEntries = poolEntries,
    sm2Records,
    chapterStates = {},
    playerSide,
    maxPly = DEFAULT_MAX_TRAINING_MOVES * 2,
    dailyNewLimit = DEFAULT_NEW_PER_DAY,
    dailyReviewLimit = DEFAULT_REVIEWS_PER_DAY,
    newDoneToday = 0,
    reviewsDoneToday = 0,
    now = new Date(),
  } = params;

  // Build global cross-reference index (lineIds, chapterKeys, chapterLabels) per normalized FEN
  const refsByFen = new Map<
    string,
    { lineIds: Set<string>; chapterKeys: Set<string>; chapterLabels: Set<string> }
  >();
  for (const entry of allEntries) {
    const queue: Array<{ node: VariationNode }> = entry.line.rootNodes.map((node) => ({ node }));
    const visited = new Set<string>();
    let idx = 0;
    while (idx < queue.length) {
      const { node } = queue[idx++];
      if (visited.has(node.id)) continue;
      visited.add(node.id);
      const movePly = getMovePly(node);
      if (maxPly !== null && movePly > maxPly) continue;
      if (node.turn === playerSide && node.fenBefore) {
        const normFen = normalizeFen(node.fenBefore);
        let ref = refsByFen.get(normFen);
        if (!ref) {
          ref = { lineIds: new Set(), chapterKeys: new Set(), chapterLabels: new Set() };
          refsByFen.set(normFen, ref);
        }
        ref.lineIds.add(entry.line.id);
        if (entry.chapterKey) ref.chapterKeys.add(entry.chapterKey);
        if (entry.chapterLabel) ref.chapterLabels.add(entry.chapterLabel);
      }
      for (const child of getAllChildNodes(node)) {
        if (!visited.has(child.id)) queue.push({ node: child });
      }
    }
  }

  // Per-chapter unique FEN buckets for the 3-segment progress bars
  const chapterMetaMap = new Map<
    string,
    {
      chapterKey: string;
      chapterLabel: string;
      volumeId: string;
      volumeLabel: string;
      volumeAccent: string;
      fens: Set<string>;
    }
  >();
  for (const entry of allEntries) {
    let chMeta = chapterMetaMap.get(entry.chapterKey);
    if (!chMeta) {
      chMeta = {
        chapterKey: entry.chapterKey,
        chapterLabel: entry.chapterLabel,
        volumeId: entry.line.sourceId,
        volumeLabel: entry.volumeLabel,
        volumeAccent: entry.volumeAccent,
        fens: new Set(),
      };
      chapterMetaMap.set(entry.chapterKey, chMeta);
    }
    const queue: VariationNode[] = [...entry.line.rootNodes];
    const visited = new Set<string>();
    let idx = 0;
    while (idx < queue.length) {
      const node = queue[idx++];
      if (visited.has(node.id)) continue;
      visited.add(node.id);
      const movePly = getMovePly(node);
      if (maxPly !== null && movePly > maxPly) continue;
      if (node.turn === playerSide && node.fenBefore) {
        chMeta.fens.add(normalizeFen(node.fenBefore));
      }
      for (const child of getAllChildNodes(node)) {
        if (!visited.has(child.id)) queue.push(child);
      }
    }
  }

  const cardMap = new Map<string, Sm2PositionCardItem>();
  const deepExcludedFens = new Set<string>();
  let mergedDuplicatesCount = 0;

  for (const entry of poolEntries) {
    const queue: Array<{ node: VariationNode; parent: VariationNode | null }> =
      entry.line.rootNodes.map((node) => ({ node, parent: null }));
    const visited = new Set<string>();
    let idx = 0;

    while (idx < queue.length) {
      const { node, parent } = queue[idx++];
      if (visited.has(node.id)) continue;
      visited.add(node.id);

      const movePly = getMovePly(node);
      if (maxPly !== null && movePly > maxPly) {
        if (node.turn === playerSide && node.fenBefore) {
          deepExcludedFens.add(normalizeFen(node.fenBefore));
        }
        continue;
      }

      if (node.turn === playerSide && node.fenBefore) {
        const normFen = normalizeFen(node.fenBefore);
        const existing = cardMap.get(normFen);
        if (existing) {
          mergedDuplicatesCount++;
          if (!existing.lineIds.includes(entry.line.id)) {
            existing.lineIds.push(entry.line.id);
          }
          if (entry.chapterKey && !existing.chapterKeys.includes(entry.chapterKey)) {
            existing.chapterKeys.push(entry.chapterKey);
          }
          if (entry.chapterLabel && !existing.chapterLabels.includes(entry.chapterLabel)) {
            existing.chapterLabels.push(entry.chapterLabel);
          }
          if (!existing.expectedSans.includes(node.san)) {
            existing.expectedSans.push(node.san);
          }
          if (movePly < existing.minPly) {
            existing.minPly = movePly;
            existing.line = entry.line;
            existing.startNode = parent;
            existing.volumeLabel = entry.volumeLabel;
            existing.volumeAccent = entry.volumeAccent;
            existing.chapterKey = entry.chapterKey;
            existing.chapterLabel = entry.chapterLabel;
            existing.moveHintLabel = formatBeforeMove(parent);
          }
          existing.waveState = resolveEffectiveWaveState(existing.chapterKeys, chapterStates);
        } else {
          const rec = sm2Records[normFen];
          const globalRef = refsByFen.get(normFen);
          const lineIds = uniqueNonEmptyStrings([
            entry.line.id,
            ...(globalRef ? Array.from(globalRef.lineIds) : []),
            ...(rec?.lineIds ?? []),
          ]);
          const chapterKeys = uniqueNonEmptyStrings([
            entry.chapterKey,
            ...(globalRef ? Array.from(globalRef.chapterKeys) : []),
          ]);
          const chapterLabels = uniqueNonEmptyStrings([
            entry.chapterLabel,
            ...(globalRef ? Array.from(globalRef.chapterLabels) : []),
            ...(rec?.chapterLabels ?? []),
          ]);

          const waveState = resolveEffectiveWaveState(chapterKeys, chapterStates);
          const isSuspended = Boolean(rec?.suspended);
          const isCritical = Boolean(
            rec?.isCritical || (rec?.consecutiveLapses ?? 0) >= CRITICAL_CONSECUTIVE_LAPSES
          );
          const isNew = !isSuspended && !isCritical && isSm2NewCard(rec);
          const isDueReview = !isSuspended && !isCritical && !isNew && isSm2DueToday(rec, now);

          cardMap.set(normFen, {
            key: normFen,
            normalizedFen: normFen,
            side: playerSide,
            line: entry.line,
            startNode: parent,
            volumeLabel: entry.volumeLabel,
            volumeAccent: entry.volumeAccent,
            chapterKey: entry.chapterKey,
            chapterLabel: entry.chapterLabel,
            lineIds,
            chapterKeys,
            chapterLabels,
            expectedSans: [node.san],
            moveHintLabel: formatBeforeMove(parent),
            minPly: movePly,
            sm2: rec,
            isNew,
            isDueReview,
            isDue: isNew || isDueReview,
            isSuspended,
            isCritical,
            waveState,
          });
        }
      }

      for (const child of getAllChildNodes(node)) {
        if (!visited.has(child.id)) {
          queue.push({ node: child, parent: node });
        }
      }
    }
  }

  let excludedDeepCount = 0;
  for (const fen of deepExcludedFens) {
    if (!cardMap.has(fen)) excludedDeepCount++;
  }

  const allCards = Array.from(cardMap.values());
  const criticalCards = allCards
    .filter((c) => c.isCritical && !c.isSuspended)
    .sort((a, b) => (b.sm2?.consecutiveLapses ?? 0) - (a.sm2?.consecutiveLapses ?? 0));
  const suspendedCards = allCards
    .filter((c) => c.isSuspended)
    .sort((a, b) => a.minPly - b.minPly || a.chapterLabel.localeCompare(b.chapterLabel));

  let excludedPausedCount = 0;
  const eligibleReviewCards: Sm2PositionCardItem[] = [];
  const eligibleNewCards: Sm2PositionCardItem[] = [];

  for (const card of allCards) {
    if (card.isSuspended || card.isCritical) continue;
    if (card.waveState === 'paused') {
      if (card.isDue) excludedPausedCount++;
      continue;
    }
    if (card.isDueReview) {
      eligibleReviewCards.push(card);
    } else if (card.isNew && card.waveState === 'active') {
      eligibleNewCards.push(card);
    }
  }

  // Smart backlog ordering within each chapter: recent failures -> relative urgency -> lower EF
  eligibleReviewCards.sort((a, b) => compareDueReviewBacklog(a.sm2, b.sm2, now));

  const dayKey = getLocalDateKey(now);
  const reviewRng = createMulberry32(hashSeedString(`${dayKey}:sm2-reviews`));
  const newRng = createMulberry32(hashSeedString(`${dayKey}:sm2-new`));
  const orderRng = createMulberry32(hashSeedString(`${dayKey}:sm2-order`));

  const reviewsRemaining = Math.max(0, dailyReviewLimit - Math.max(0, reviewsDoneToday));
  const newRemaining = Math.max(0, dailyNewLimit - Math.max(0, newDoneToday));

  // Distribute reviews and new cards round-robin across chapters with daily-seeded Fisher-Yates
  // before applying daily caps so no single chapter hogs the session.
  const dueReviewCards = pickInterleavedByChapter(
    eligibleReviewCards,
    reviewsRemaining,
    reviewRng,
    true
  );
  const dueNewCards = pickInterleavedByChapter(
    eligibleNewCards,
    newRemaining,
    newRng,
    false
  );
  // Final daily-stable shuffle spreading out consecutive cards from the same chapter.
  const dueCards = spreadByChapter([...dueReviewCards, ...dueNewCards], orderRng);

  // Build 3-segment progress metrics per chapter across all chapters
  const chapterProgress: ChapterSm2Progress[] = Array.from(chapterMetaMap.values())
    .map((ch) => {
      const waveState: ChapterWaveState = chapterStates[ch.chapterKey] ?? 'active';
      let unseenCount = 0;
      let learningCount = 0;
      let consolidatedCount = 0;
      let criticalCount = 0;
      let suspendedCount = 0;
      let dueReviewsCount = 0;
      let newAvailableCount = 0;

      for (const fen of ch.fens) {
        const rec = sm2Records[fen];
        if (rec?.suspended) {
          suspendedCount++;
          continue;
        }
        if (rec?.isCritical || (rec?.consecutiveLapses ?? 0) >= CRITICAL_CONSECUTIVE_LAPSES) {
          criticalCount++;
          continue;
        }
        if (isSm2NewCard(rec)) {
          unseenCount++;
          if (waveState === 'active') newAvailableCount++;
          continue;
        }
        if ((rec?.interval ?? 0) >= CONSOLIDATED_INTERVAL_DAYS) {
          consolidatedCount++;
        } else {
          learningCount++;
        }
        if (waveState !== 'paused' && isSm2DueToday(rec, now)) {
          dueReviewsCount++;
        }
      }

      return {
        chapterKey: ch.chapterKey,
        chapterLabel: ch.chapterLabel,
        volumeId: ch.volumeId,
        volumeLabel: ch.volumeLabel,
        volumeAccent: ch.volumeAccent,
        waveState,
        totalUnique: ch.fens.size,
        unseenCount,
        learningCount,
        consolidatedCount,
        criticalCount,
        suspendedCount,
        dueReviewsCount,
        newAvailableCount,
      };
    })
    .sort((a, b) => a.volumeLabel.localeCompare(b.volumeLabel) || a.chapterLabel.localeCompare(b.chapterLabel));

  return {
    allCards,
    dueReviewCards,
    dueNewCards,
    dueCards,
    totalDueReviewsBeforeCap: eligibleReviewCards.length,
    totalNewEligibleBeforeCap: eligibleNewCards.length,
    criticalCards,
    suspendedCards,
    mergedDuplicatesCount,
    excludedDeepCount,
    excludedPausedCount,
    chapterProgress,
  };
}

export interface WeakPointItem {
  key: string; // Normalized 4-field FEN
  line: ImportedLine;
  startNode: VariationNode | null; // node just BEFORE the player's turn (null = start of line)
  normalizedFen: string;
  side: 'w' | 'b';
  lineIds: string[];
  chapterLabels: string[];
  volumeLabel: string;
  volumeAccent: string;
  chapterLabel: string;
  moveHintLabel: string;
  fromTraining: boolean;
  fromMyGames: boolean;
  failCount: number;
  gameDeviationCount: number;
  playedWrongSan?: string;
  sm2?: Sm2Record;
}

/**
 * Crosses TrainView failed positions (from SM-2 IndexedDB store, keyed by normalized 4-field FEN)
 * with the user's own first deviations in "Mis partidas" using normalized 4-field FEN matching.
 * Deduplicates shared positions, skips suspended cards, and respects optional `maxPly`.
 */
export function buildWeakPointsList(params: {
  lines: ImportedLine[];
  sm2Records: Record<string, Sm2Record>;
  myGames: MyGameRecord[];
  repertoireIndex: DatabaseIndex;
  volumeFilterId?: string;
  chapterFilterKey?: string;
  lineIdsFilter?: Set<string>;
  sideFilter?: 'w' | 'b' | 'all';
  maxPly?: number | null;
}): WeakPointItem[] {
  const {
    lines,
    sm2Records,
    myGames,
    repertoireIndex,
    volumeFilterId = 'all',
    chapterFilterKey = 'all',
    lineIdsFilter,
    sideFilter = 'all',
    maxPly = null,
  } = params;

  const lineById = new Map<string, ImportedLine>();
  for (const l of lines) lineById.set(l.id, l);

  const map = new Map<string, WeakPointItem>();

  const matchesScope = (line: ImportedLine, effectiveChapter: string): boolean => {
    if (volumeFilterId !== 'all' && line.sourceId !== volumeFilterId) return false;
    if (chapterFilterKey !== 'all') {
      const ch = effectiveChapter.toLowerCase();
      const target =
        chapterFilterKey.split('::').pop()?.toLowerCase() ?? chapterFilterKey.toLowerCase();
      if (!ch.includes(target) && `${line.sourceId}::${effectiveChapter}` !== chapterFilterKey) {
        return false;
      }
    }
    if (lineIdsFilter && lineIdsFilter.size > 0 && !lineIdsFilter.has(line.id)) {
      return false;
    }
    return true;
  };

  const getNextPlyFromNode = (node: VariationNode | null, side: 'w' | 'b'): number => {
    if (!node) return side === 'w' ? 1 : 2;
    return getMovePly(node) + 1;
  };

  // 1. Positions failed in Entrenar
  for (const rec of Object.values(sm2Records)) {
    if (rec.kind !== 'position' || rec.suspended) continue;
    const normFen = extractNormalizedFenFromSm2(rec);
    if (!normFen) continue;
    if (rec.failCount <= 0 && rec.lastResult !== 'fail') continue;
    if (sideFilter !== 'all' && rec.side !== sideFilter) continue;

    const posRec = queryPosition(repertoireIndex, normFen);
    if (posRec.continuations.length === 0) continue;

    const matchingEntries = posRec.arrivingEntries.filter((e) => {
      const ch = e.effectiveChapter || e.line.provenance.chapter || e.line.title;
      return matchesScope(e.line, ch);
    });
    if (matchingEntries.length === 0) continue;

    const preferredEntry =
      matchingEntries.find((e) => e.line.id === rec.lineId) ??
      matchingEntries.find((e) => e.node !== null) ??
      matchingEntries[0];

    const line = preferredEntry?.line ?? lineById.get(rec.lineId);
    if (!line) continue;

    const startNode = preferredEntry?.node ?? null;
    const movePly = getNextPlyFromNode(startNode, rec.side);
    if (maxPly !== null && movePly > maxPly) continue;

    const effectiveChapter =
      preferredEntry?.effectiveChapter || line.provenance.chapter || line.title;
    const allLineIds = uniqueNonEmptyStrings([
      ...posRec.arrivingEntries.map((e) => e.line.id),
      ...(rec.lineIds ?? []),
      rec.lineId,
    ]);
    const allChapters = uniqueNonEmptyStrings([
      ...posRec.arrivingEntries.map(
        (e) => e.effectiveChapter || e.line.provenance.chapter || e.line.title
      ),
      ...(rec.chapterLabels ?? []),
    ]);

    const key = normFen;
    const existing = map.get(key);
    if (existing) {
      existing.fromTraining = true;
      existing.failCount = Math.max(existing.failCount, rec.failCount);
      existing.sm2 = existing.sm2 ? mergeTwoSm2Records(existing.sm2, rec) : rec;
      existing.lineIds = uniqueNonEmptyStrings([...existing.lineIds, ...allLineIds]);
      existing.chapterLabels = uniqueNonEmptyStrings([...existing.chapterLabels, ...allChapters]);
      continue;
    }

    map.set(key, {
      key,
      line,
      startNode,
      normalizedFen: normFen,
      side: rec.side,
      lineIds: allLineIds,
      chapterLabels: allChapters,
      volumeLabel: preferredEntry?.source.shortLabel || preferredEntry?.source.title || '',
      volumeAccent: preferredEntry?.source.accentColor || '#C9A462',
      chapterLabel: effectiveChapter,
      moveHintLabel: formatBeforeMove(startNode),
      fromTraining: true,
      fromMyGames: false,
      failCount: rec.failCount,
      gameDeviationCount: 0,
      sm2: rec,
    });
  }

  // 2. First own deviations detected in "Mis partidas"
  for (const game of myGames) {
    const comp = compareGameWithRepertoire(game, repertoireIndex);
    const dev = comp.firstDeviation;
    if (!dev || dev.recommended.length === 0) continue;
    if (game.userColor && dev.turn !== game.userColor) continue;
    if (sideFilter !== 'all' && dev.turn !== sideFilter) continue;

    const normFen = normalizeFen(dev.fenBefore);
    const sm2Rec = sm2Records[normFen];
    if (sm2Rec?.suspended) continue;

    const beforeRec = queryPosition(repertoireIndex, normFen);
    const matchingEntries = beforeRec.arrivingEntries.filter((e) => {
      const ch = e.effectiveChapter || e.line.provenance.chapter || e.line.title;
      return matchesScope(e.line, ch);
    });
    if (matchingEntries.length === 0) continue;

    const preferredEntry =
      matchingEntries.find((e) => e.node !== null) ?? matchingEntries[0];
    if (!preferredEntry) continue;

    const startNode = preferredEntry.node ?? null;
    const movePly = getNextPlyFromNode(startNode, dev.turn);
    if (maxPly !== null && movePly > maxPly) continue;

    const line = preferredEntry.line;
    const effectiveChapter =
      preferredEntry.effectiveChapter || line.provenance.chapter || line.title;
    const allLineIds = uniqueNonEmptyStrings(beforeRec.arrivingEntries.map((e) => e.line.id));
    const allChapters = uniqueNonEmptyStrings(
      beforeRec.arrivingEntries.map(
        (e) => e.effectiveChapter || e.line.provenance.chapter || e.line.title
      )
    );

    const key = normFen;
    const existing = map.get(key);
    if (existing) {
      existing.fromMyGames = true;
      existing.gameDeviationCount++;
      existing.lineIds = uniqueNonEmptyStrings([...existing.lineIds, ...allLineIds]);
      existing.chapterLabels = uniqueNonEmptyStrings([...existing.chapterLabels, ...allChapters]);
      if (!existing.playedWrongSan) existing.playedWrongSan = dev.playedSan;
      continue;
    }

    map.set(key, {
      key,
      line,
      startNode,
      normalizedFen: normFen,
      side: dev.turn,
      lineIds: allLineIds,
      chapterLabels: allChapters,
      volumeLabel: preferredEntry.source.shortLabel || preferredEntry.source.title,
      volumeAccent: preferredEntry.source.accentColor || '#C9A462',
      chapterLabel: effectiveChapter,
      moveHintLabel: formatBeforeMove(startNode),
      fromTraining: false,
      fromMyGames: true,
      failCount: sm2Rec?.failCount ?? 0,
      gameDeviationCount: 1,
      playedWrongSan: dev.playedSan,
      sm2: sm2Rec,
    });
  }

  return Array.from(map.values()).sort((a, b) => {
    const aBoth = a.fromTraining && a.fromMyGames ? 1 : 0;
    const bBoth = b.fromTraining && b.fromMyGames ? 1 : 0;
    if (aBoth !== bBoth) return bBoth - aBoth;
    const aWeight = a.failCount + a.gameDeviationCount * 2;
    const bWeight = b.failCount + b.gameDeviationCount * 2;
    if (aWeight !== bWeight) return bWeight - aWeight;
    return a.chapterLabel.localeCompare(b.chapterLabel);
  });
}
