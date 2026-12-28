import type {
  ImportedLine,
  MyGameRecord,
  Sm2Grade,
  Sm2Record,
  VariationNode,
} from '../types/database';
import { normalizeFen } from './chessUtils';
import { type DatabaseIndex, queryPosition } from './databaseIndex';
import { compareGameWithRepertoire } from './myGames';

export const DEFAULT_EASE_FACTOR = 2.5;
export const MIN_EASE_FACTOR = 1.3;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function makeLineSm2Key(lineId: string, side: 'w' | 'b'): string {
  return `line:${lineId}:${side}`;
}

export function makePositionSm2Key(
  lineId: string,
  normalizedFen: string,
  side: 'w' | 'b'
): string {
  return `pos:${lineId}:${normalizeFen(normalizedFen)}:${side}`;
}

export function createInitialSm2Record(params: {
  key: string;
  kind: 'line' | 'position';
  lineId: string;
  normalizedFen?: string;
  side: 'w' | 'b';
  now?: Date;
}): Sm2Record {
  const nowIso = (params.now ?? new Date()).toISOString();
  return {
    key: params.key,
    kind: params.kind,
    lineId: params.lineId,
    normalizedFen: params.normalizedFen ? normalizeFen(params.normalizedFen) : undefined,
    side: params.side,
    interval: 0,
    repetitions: 0,
    easeFactor: DEFAULT_EASE_FACTOR,
    nextReview: nowIso,
    failCount: 0,
    lastResult: 'pass',
    updatedAt: nowIso,
  };
}

function addDaysIso(base: Date, days: number): string {
  return new Date(base.getTime() + days * MS_PER_DAY).toISOString();
}

/**
 * Pure SM-2 interval scheduler.
 * - again (fallé): repetitions=0, interval=1 day, failCount++, easeFactor - 0.2 (min 1.3)
 * - hard (con pista): cautious short interval, easeFactor - 0.15 (min 1.3)
 * - good (acierto sin pista): 1 -> 6 -> round(interval * easeFactor)
 * - easy (fácil): boosted progression, easeFactor + 0.15
 */
export function applySm2Grade(
  base: Sm2Record,
  grade: Sm2Grade,
  now: Date = new Date()
): Sm2Record {
  const prevInterval = Math.max(0, base.interval || 0);
  const prevReps = Math.max(0, base.repetitions || 0);
  const prevEase = Math.max(MIN_EASE_FACTOR, base.easeFactor || DEFAULT_EASE_FACTOR);
  const prevFails = Math.max(0, base.failCount || 0);

  let interval = prevInterval;
  let repetitions = prevReps;
  let easeFactor = prevEase;
  let failCount = prevFails;
  let lastResult: Sm2Record['lastResult'] = 'pass';

  if (grade === 'again') {
    repetitions = 0;
    interval = 1;
    failCount = prevFails + 1;
    easeFactor = Math.max(MIN_EASE_FACTOR, +(prevEase - 0.2).toFixed(2));
    lastResult = 'fail';
  } else if (grade === 'hard') {
    interval = prevInterval <= 1 ? 1 : Math.max(1, Math.round(prevInterval * 1.2));
    easeFactor = Math.max(MIN_EASE_FACTOR, +(prevEase - 0.15).toFixed(2));
    lastResult = 'hint';
  } else if (grade === 'good') {
    repetitions = prevReps + 1;
    if (prevReps === 0) {
      interval = 1;
    } else if (prevReps === 1) {
      interval = 6;
    } else {
      interval = Math.max(1, Math.round(prevInterval * prevEase));
    }
    easeFactor = Math.max(MIN_EASE_FACTOR, +prevEase.toFixed(2));
    lastResult = 'pass';
  } else {
    // easy
    repetitions = prevReps + 1;
    if (prevReps === 0) {
      interval = 4;
    } else if (prevReps === 1) {
      interval = 8;
    } else {
      interval = Math.max(1, Math.round(prevInterval * prevEase * 1.3));
    }
    easeFactor = Math.max(MIN_EASE_FACTOR, +(prevEase + 0.15).toFixed(2));
    lastResult = 'pass';
  }

  const nowIso = now.toISOString();
  return {
    ...base,
    interval,
    repetitions,
    easeFactor,
    failCount,
    lastResult,
    nextReview: addDaysIso(now, interval),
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

export function isSm2DueToday(
  record: Sm2Record | undefined,
  now: Date = new Date()
): boolean {
  if (!record) return true; // unreviewed lines are eligible to start today
  const dueMs = Date.parse(record.nextReview);
  if (!Number.isFinite(dueMs)) return true;
  return dueMs <= getEndOfTodayMs(now);
}

export function formatNextReviewLabel(
  record: Sm2Record | undefined,
  now: Date = new Date()
): string {
  if (!record) return 'Nueva (pendiente hoy)';
  const dueMs = Date.parse(record.nextReview);
  if (!Number.isFinite(dueMs)) return 'Próximo repaso: hoy';
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const startOfDue = new Date(dueMs);
  startOfDue.setHours(0, 0, 0, 0);
  const diffDays = Math.round((startOfDue.getTime() - startOfToday.getTime()) / MS_PER_DAY);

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
  const dueMs = Date.parse(record.nextReview);
  if (!Number.isFinite(dueMs)) return 'Hoy';
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const startOfDue = new Date(dueMs);
  startOfDue.setHours(0, 0, 0, 0);
  const diffDays = Math.round((startOfDue.getTime() - startOfToday.getTime()) / MS_PER_DAY);
  if (diffDays < 0) return `Atrasada ${Math.abs(diffDays)}d`;
  if (diffDays === 0) return 'Hoy';
  if (diffDays === 1) return 'Mañana';
  return `En ${diffDays}d`;
}

export interface WeakPointItem {
  key: string;
  line: ImportedLine;
  startNode: VariationNode | null; // node just BEFORE the player's turn (null = start of line)
  normalizedFen: string;
  side: 'w' | 'b';
  volumeLabel: string;
  volumeAccent: string;
  chapterLabel: string;
  moveHintLabel: string; // e.g. "Después de 5. Nc3" or "Jugada 1"
  fromTraining: boolean;
  fromMyGames: boolean;
  failCount: number;
  gameDeviationCount: number;
  playedWrongSan?: string;
  sm2?: Sm2Record;
}

/**
 * Crosses TrainView failed positions (from SM-2 IndexedDB store) with the user's
 * own first deviations in "Mis partidas" using normalized 4-field FEN matching.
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
  } = params;

  const lineById = new Map<string, ImportedLine>();
  for (const l of lines) lineById.set(l.id, l);

  const map = new Map<string, WeakPointItem>();

  const matchesChapterScope = (line: ImportedLine, effectiveChapter: string): boolean => {
    if (volumeFilterId !== 'all' && line.sourceId !== volumeFilterId) return false;
    if (chapterFilterKey !== 'all') {
      const ch = effectiveChapter.toLowerCase();
      const target = chapterFilterKey.split('::').pop()?.toLowerCase() ?? chapterFilterKey.toLowerCase();
      if (!ch.includes(target) && `${line.sourceId}::${effectiveChapter}` !== chapterFilterKey) {
        return false;
      }
    }
    if (lineIdsFilter && lineIdsFilter.size > 0 && !lineIdsFilter.has(line.id)) {
      return false;
    }
    return true;
  };

  const formatBeforeMove = (node: VariationNode | null): string => {
    if (!node) return 'Posición inicial';
    const prefix = node.turn === 'w' ? `${node.moveNumber}. ` : `${node.moveNumber}... `;
    return `Después de ${prefix}${node.san}`;
  };

  // 1. Positions failed in Entrenar
  for (const rec of Object.values(sm2Records)) {
    if (rec.kind !== 'position' || !rec.normalizedFen) continue;
    if (rec.failCount <= 0 && rec.lastResult !== 'fail') continue;
    if (sideFilter !== 'all' && rec.side !== sideFilter) continue;

    const normFen = normalizeFen(rec.normalizedFen);
    const posRec = queryPosition(repertoireIndex, normFen);
    // Skip positions that have no documented continuation to train
    if (posRec.continuations.length === 0) continue;

    const preferredEntry =
      posRec.arrivingEntries.find((e) => e.line.id === rec.lineId) ??
      posRec.arrivingEntries[0];
    const line = preferredEntry?.line ?? lineById.get(rec.lineId);
    if (!line) continue;

    const effectiveChapter = preferredEntry?.effectiveChapter || line.provenance.chapter || line.title;
    if (!matchesChapterScope(line, effectiveChapter)) continue;

    const startNode = preferredEntry?.node ?? null;
    const key = `${line.id}::${normFen}::${rec.side}`;
    const existing = map.get(key);
    if (existing) {
      existing.fromTraining = true;
      existing.failCount = Math.max(existing.failCount, rec.failCount);
      existing.sm2 = rec;
      continue;
    }

    map.set(key, {
      key,
      line,
      startNode,
      normalizedFen: normFen,
      side: rec.side,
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
    // Only include deviations committed by the user (or any color if userColor wasn't assigned)
    if (game.userColor && dev.turn !== game.userColor) continue;
    if (sideFilter !== 'all' && dev.turn !== sideFilter) continue;

    const normFen = normalizeFen(dev.fenBefore);
    const beforeRec = queryPosition(repertoireIndex, normFen);
    const preferredEntry =
      beforeRec.arrivingEntries.find((e) => e.node !== null) ??
      beforeRec.arrivingEntries[0];
    if (!preferredEntry) continue;

    const line = preferredEntry.line;
    const effectiveChapter = preferredEntry.effectiveChapter || line.provenance.chapter || line.title;
    if (!matchesChapterScope(line, effectiveChapter)) continue;

    const startNode = preferredEntry.node ?? null;
    const key = `${line.id}::${normFen}::${dev.turn}`;
    const existing = map.get(key);
    if (existing) {
      existing.fromMyGames = true;
      existing.gameDeviationCount++;
      if (!existing.playedWrongSan) existing.playedWrongSan = dev.playedSan;
      continue;
    }

    const sm2Key = makePositionSm2Key(line.id, normFen, dev.turn);
    map.set(key, {
      key,
      line,
      startNode,
      normalizedFen: normFen,
      side: dev.turn,
      volumeLabel: preferredEntry.source.shortLabel || preferredEntry.source.title,
      volumeAccent: preferredEntry.source.accentColor || '#C9A462',
      chapterLabel: effectiveChapter,
      moveHintLabel: formatBeforeMove(startNode),
      fromTraining: false,
      fromMyGames: true,
      failCount: sm2Records[sm2Key]?.failCount ?? 0,
      gameDeviationCount: 1,
      playedWrongSan: dev.playedSan,
      sm2: sm2Records[sm2Key],
    });
  }

  // Sort: combined sources first, then highest fails/deviations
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
