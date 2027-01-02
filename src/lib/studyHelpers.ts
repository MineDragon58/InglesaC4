import type {
  BoardThemeId,
  CommentFontSizeId,
  ImportedLine,
  LineStudyMeta,
  MasteryStatus,
  TrainingProgressEntry,
} from '../types/database';

export interface BoardThemeConfig {
  id: BoardThemeId;
  label: string;
  darkSquare: string;
  lightSquare: string;
  darkNotation: string;
  lightNotation: string;
}

export const BOARD_THEMES: Record<BoardThemeId, BoardThemeConfig> = {
  slate: {
    id: 'slate',
    label: 'Pizarra',
    darkSquare: '#5E6B7B',
    lightSquare: '#CBC5B8',
    darkNotation: '#EAE4D7',
    lightNotation: '#424B57',
  },
  wood: {
    id: 'wood',
    label: 'Madera',
    darkSquare: '#8A674A',
    lightSquare: '#DECBA8',
    darkNotation: '#F4EBDD',
    lightNotation: '#5B402C',
  },
  green: {
    id: 'green',
    label: 'Verde',
    darkSquare: '#55755C',
    lightSquare: '#DDE2D3',
    darkNotation: '#EFF3EA',
    lightNotation: '#39513E',
  },
};

export const BOARD_THEME_LIST: BoardThemeConfig[] = [
  BOARD_THEMES.slate,
  BOARD_THEMES.wood,
  BOARD_THEMES.green,
];

export const COMMENT_FONT_SIZES: Array<{
  id: CommentFontSizeId;
  label: string;
  shortLabel: string;
  className: string;
}> = [
  { id: 'sm', label: 'Pequeño', shortLabel: 'A-', className: 'text-[12.5px] leading-[1.52]' },
  { id: 'md', label: 'Normal', shortLabel: 'A', className: 'text-[13.5px] leading-[1.6]' },
  { id: 'lg', label: 'Grande', shortLabel: 'A+', className: 'text-[15.5px] leading-[1.68]' },
];

export function getCommentFontClass(size?: CommentFontSizeId): string {
  const match = COMMENT_FONT_SIZES.find((s) => s.id === size);
  return match ? match.className : COMMENT_FONT_SIZES[1].className;
}

export const MASTERY_OPTIONS: Array<{
  id: MasteryStatus;
  label: string;
  textClass: string;
  activeClass: string;
}> = [
  {
    id: 'unseen',
    label: 'Sin ver',
    textClass: 'text-[#8F98AB]',
    activeClass: 'border-white/[0.16] bg-white/[0.08] text-[#DCE1EC]',
  },
  {
    id: 'learning',
    label: 'Aprendiendo',
    textClass: 'text-[#E3C17F]',
    activeClass: 'border-[#C9A462]/45 bg-[#C9A462]/15 text-[#F4EBD7]',
  },
  {
    id: 'mastered',
    label: 'Dominada',
    textClass: 'text-[#8ED0AC]',
    activeClass: 'border-[#5FB88A]/45 bg-[#5FB88A]/14 text-[#B7E6CC]',
  },
];

export function getMasteryMeta(status?: MasteryStatus) {
  return MASTERY_OPTIONS.find((m) => m.id === (status ?? 'unseen')) ?? MASTERY_OPTIONS[0];
}

export function getBestTrainingForLine(
  lineId: string,
  trainingProgress: Record<string, TrainingProgressEntry>
): { entry: TrainingProgressEntry | null; side: 'w' | 'b' } {
  const w = trainingProgress[`${lineId}:w`];
  const b = trainingProgress[`${lineId}:b`];
  if (w && !b) return { entry: w, side: 'w' };
  if (b && !w) return { entry: b, side: 'b' };
  if (!w && !b) return { entry: null, side: 'w' };
  // Pick the one with weaker accuracy or older practice date
  if (w.bestAccuracy !== b.bestAccuracy) {
    return w.bestAccuracy < b.bestAccuracy ? { entry: w, side: 'w' } : { entry: b, side: 'b' };
  }
  return w.lastPracticedAt <= b.lastPracticedAt ? { entry: w, side: 'w' } : { entry: b, side: 'b' };
}

export interface ReviewRecommendation {
  line: ImportedLine;
  side: 'w' | 'b';
  bestAccuracy: number | null;
  lastPracticedAt: string | null;
  daysSincePractice: number | null;
  mastery: MasteryStatus;
  favorite: boolean;
  reason: string;
  score: number; // higher = more urgent to review
}

/**
 * Ranks lines needing review today: worst accuracy first, then longest time
 * without practice, with a small boost for favorites and "learning" lines.
 */
export function rankLinesForReview(
  lines: ImportedLine[],
  trainingProgress: Record<string, TrainingProgressEntry>,
  lineMeta: Record<string, LineStudyMeta>,
  nowMs: number = Date.now()
): ReviewRecommendation[] {
  const trainable = lines.filter((l) => l.rootNodes.length > 0);

  return trainable
    .map((line): ReviewRecommendation => {
      const meta = lineMeta[line.id];
      const mastery: MasteryStatus = meta?.mastery ?? 'unseen';
      const favorite = Boolean(meta?.favorite);
      const { entry, side } = getBestTrainingForLine(line.id, trainingProgress);

      let score = 0;
      let daysSincePractice: number | null = null;
      let reason = 'Aún sin practicar';

      if (entry) {
        const practicedMs = Date.parse(entry.lastPracticedAt) || nowMs;
        daysSincePractice = Math.max(0, Math.floor((nowMs - practicedMs) / (1000 * 60 * 60 * 24)));
        const accuracyPenalty = 100 - entry.bestAccuracy;
        score += accuracyPenalty * 2.2;
        score += Math.min(daysSincePractice, 30) * 1.8;

        if (entry.bestAccuracy < 85) {
          reason = `Precisión baja (${entry.bestAccuracy}%)`;
        } else if (daysSincePractice >= 7) {
          reason = `Hace ${daysSincePractice} días sin repasar`;
        } else if (daysSincePractice === 0) {
          reason = `Mejor acierto: ${entry.bestAccuracy}%`;
        } else {
          reason = `Repasada hace ${daysSincePractice} ${daysSincePractice === 1 ? 'día' : 'días'}`;
        }
      } else {
        score += 95;
        if (mastery === 'learning') {
          score += 40;
          reason = 'Marcada como aprendiendo';
        }
      }

      if (mastery === 'mastered' && entry && entry.bestAccuracy >= 90 && (daysSincePractice ?? 0) < 7) {
        score -= 80;
      }
      if (favorite) score += 18;
      if (mastery === 'learning') score += 20;

      return {
        line,
        side,
        bestAccuracy: entry ? entry.bestAccuracy : null,
        lastPracticedAt: entry ? entry.lastPracticedAt : null,
        daysSincePractice,
        mastery,
        favorite,
        reason,
        score,
      };
    })
    .sort((a, b) => b.score - a.score);
}

export function formatShortDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('es-ES', {
      day: '2-digit',
      month: 'short',
    });
  } catch {
    return '';
  }
}

export function shortenChapterLabel(label: string): string {
  const cleaned = label.trim();
  if (!cleaned) return 'Sin capítulo';
  // Turn "Capítulo 1 — ..." or "Cap. 1 — ..." into concise breadcrumb segment
  const match = cleaned.match(/^(?:cap(?:[íi]tulo|\.)?\s*([0-9ivxa-z]+))/i);
  if (match) return `Cap. ${match[1]}`;
  return cleaned.length > 26 ? `${cleaned.slice(0, 24).trimEnd()}…` : cleaned;
}

export function buildCompactBreadcrumb(
  volumeShortLabel: string,
  chapterLabel: string,
  lineTitle: string,
  moveLabel?: string | null
): string[] {
  const parts: string[] = [];
  if (volumeShortLabel) parts.push(volumeShortLabel);
  if (chapterLabel) parts.push(shortenChapterLabel(chapterLabel));
  const cleanTitle = lineTitle.trim();
  if (cleanTitle) {
    parts.push(cleanTitle.length > 36 ? `${cleanTitle.slice(0, 34).trimEnd()}…` : cleanTitle);
  }
  if (moveLabel) parts.push(moveLabel);
  return parts;
}

export function extractVolumeOrder(volumeRef: string | undefined | null): number {
  if (!volumeRef) return Number.POSITIVE_INFINITY;
  const match = volumeRef.match(/(?:vol(?:umen)?\.?\s*|marin-vol-)(\d+)/i);
  if (match) return Number.parseInt(match[1], 10);
  const trailing = volumeRef.match(/(\d+)\s*$/);
  return trailing ? Number.parseInt(trailing[1], 10) : Number.POSITIVE_INFINITY;
}

export function extractChapterOrder(label: string | undefined | null): number {
  if (!label) return Number.POSITIVE_INFINITY;
  const match = label.match(/\bcap(?:[íi]tulo|\.)?\s*(\d+)/i);
  if (match) return Number.parseInt(match[1], 10);
  const leading = label.trim().match(/^(\d+)\b/);
  if (leading) return Number.parseInt(leading[1], 10);
  return Number.POSITIVE_INFINITY;
}

export interface NaturalChapterSortItem {
  volume?: string | null;
  chapterLabel?: string | null;
  title?: string | null;
  sourceFile?: string | null;
}

/**
 * Natural UI-layer comparator:
 * 1) Volume number ascending (Vol. 1, Vol. 2, Vol. 3...)
 * 2) Integer extracted from "Cap. <N>" (entries without one go to the end of their volume)
 * 3) Numeric Spanish tie-breaker on title, then optional source file name
 */
export function compareByVolumeAndChapter(
  a: NaturalChapterSortItem,
  b: NaturalChapterSortItem
): number {
  const volDiff = extractVolumeOrder(a.volume) - extractVolumeOrder(b.volume);
  if (volDiff !== 0) return volDiff;

  const chA = extractChapterOrder(a.chapterLabel);
  const chB = extractChapterOrder(b.chapterLabel);
  if (chA !== chB) return chA - chB;

  const titleA = (a.title || a.chapterLabel || '').trim();
  const titleB = (b.title || b.chapterLabel || '').trim();
  const titleCmp = titleA.localeCompare(titleB, 'es', {
    numeric: true,
    sensitivity: 'base',
  });
  if (titleCmp !== 0) return titleCmp;

  const srcA = (a.sourceFile || '').trim();
  const srcB = (b.sourceFile || '').trim();
  if (srcA || srcB) {
    return srcA.localeCompare(srcB, 'es', {
      numeric: true,
      sensitivity: 'base',
    });
  }
  return 0;
}
