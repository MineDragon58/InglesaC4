import type {
  PdfExtractedLine,
  PdfFontStat,
  PdfRawTextItem,
  PdfTextRun,
} from '../types/database.ts';
import { isFigurineFont } from './chapterExtractor';

const INVALID_GLYPH_CHECK = /[\uFFFD\uE000-\uF8FF\x00-\x08\x0B\x0C\x0E-\x1F]/;
const CORRUPTED_LIGATURE_CHECK = /[a-z]{1,2}\)[a-h][1-8]|[£§¤¡¶¿†‡°µ¬•□◊♦♠♣♥][a-h]?[1-8]/i;

function computeMedian(values: number[]): number {
  if (values.length === 0) return 10;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function toCharCodesHex(str: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < str.length && i < 24; i++) {
    out.push(`U+${str.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')}`);
  }
  return out;
}

export interface RawTextItemInput {
  str: string;
  transform: number[];
  width: number;
  height: number;
  fontName: string;
  hasEOL?: boolean;
}

type IndexedRun = PdfTextRun & { itemIndex: number; hasEOL: boolean };

interface BaselineCluster {
  baselineY: number;
  runs: IndexedRun[];
}

function clusterRunsByBaselineY(
  runs: IndexedRun[],
  medianFontSize: number
): BaselineCluster[] {
  const sorted = [...runs].sort((a, b) => b.y - a.y || a.x - b.x);
  const clusters: BaselineCluster[] = [];

  for (const run of sorted) {
    let bestCluster: BaselineCluster | null = null;
    let bestDelta = Infinity;

    for (const cl of clusters) {
      const refSize = Math.min(run.fontSize || medianFontSize, medianFontSize || 10);
      const tolerance = Math.max(2.5, Math.min(6, refSize * 0.42));
      const delta = Math.abs(run.y - cl.baselineY);
      if (delta <= tolerance && delta < bestDelta) {
        bestDelta = delta;
        bestCluster = cl;
      }
    }

    if (bestCluster) {
      bestCluster.runs.push(run);
      bestCluster.baselineY =
        bestCluster.runs.reduce((s, r) => s + r.y, 0) / bestCluster.runs.length;
    } else {
      clusters.push({ baselineY: run.y, runs: [run] });
    }
  }

  clusters.sort((a, b) => b.baselineY - a.baselineY);
  return clusters;
}

/**
 * Dynamically detects a vertical column gutter on the current page from the
 * actual X coordinates of its body rows. Never uses a hardcoded split value.
 * Returns null for single-column pages.
 */
function detectTwoColumnSplitX(
  bodyClusters: BaselineCluster[],
  medianFontSize: number
): number | null {
  if (bodyClusters.length < 2) return null;

  const allBodyRuns = bodyClusters.flatMap((cl) => cl.runs);
  if (allBodyRuns.length < 4) return null;

  const minX = Math.min(...allBodyRuns.map((r) => r.x));
  const maxX = Math.max(...allBodyRuns.map((r) => r.x + Math.max(0, r.width)));
  const span = maxX - minX;
  if (span <= 0) return null;

  const minGutterWidth = Math.max(medianFontSize * 0.7, 7);
  const lowBound = minX + span * 0.18;
  const highBound = minX + span * 0.82;

  // Gather candidate gutter midpoints from gaps within body rows
  const candidates: number[] = [];
  for (const cl of bodyClusters) {
    const rowRuns = [...cl.runs].sort((a, b) => a.x - b.x);
    for (let i = 1; i < rowRuns.length; i++) {
      const prevEnd = rowRuns[i - 1].x + Math.max(0, rowRuns[i - 1].width);
      const curStart = rowRuns[i].x;
      const gap = curStart - prevEnd;
      if (gap >= minGutterWidth) {
        const mid = (prevEnd + curStart) / 2;
        if (mid >= lowBound && mid <= highBound) {
          candidates.push(mid);
        }
      }
    }
  }

  if (candidates.length === 0) return null;

  let bestScore: {
    splitX: number;
    twoSidedCount: number;
    minGap: number;
  } | null = null;

  for (const cand of candidates) {
    let twoSidedCount = 0;
    let spanningCount = 0;
    let maxLeftEnd = -Infinity;
    let minRightStart = Infinity;
    let valid = true;

    for (const cl of bodyClusters) {
      let rowHasLeft = false;
      let rowHasRight = false;
      let rowSpans = false;
      let rowMaxLeftEnd = -Infinity;
      let rowMinRightStart = Infinity;

      for (const r of cl.runs) {
        const rEnd = r.x + Math.max(0, r.width);
        if (r.x < cand && rEnd > cand) {
          rowSpans = true;
          break;
        }
        if (rEnd <= cand) {
          rowHasLeft = true;
          if (rEnd > rowMaxLeftEnd) rowMaxLeftEnd = rEnd;
        } else if (r.x >= cand) {
          rowHasRight = true;
          if (r.x < rowMinRightStart) rowMinRightStart = r.x;
        }
      }

      if (rowSpans) {
        spanningCount++;
        continue;
      }

      if (rowHasLeft && rowHasRight) {
        const rowGap = rowMinRightStart - rowMaxLeftEnd;
        if (rowGap < minGutterWidth) {
          // Runs sit close together across candidate -> not a real column gutter
          spanningCount++;
        } else {
          twoSidedCount++;
          if (rowMaxLeftEnd > maxLeftEnd) maxLeftEnd = rowMaxLeftEnd;
          if (rowMinRightStart < minRightStart) minRightStart = rowMinRightStart;
        }
      } else if (rowHasLeft) {
        if (rowMaxLeftEnd > maxLeftEnd) maxLeftEnd = rowMaxLeftEnd;
      } else if (rowHasRight) {
        if (rowMinRightStart < minRightStart) minRightStart = rowMinRightStart;
      }
    }

    if (twoSidedCount < 2 || twoSidedCount <= spanningCount) {
      valid = false;
    }

    if (!valid || !Number.isFinite(maxLeftEnd) || !Number.isFinite(minRightStart)) {
      continue;
    }

    const corridorGap = minRightStart - maxLeftEnd;
    if (corridorGap < minGutterWidth) continue;

    const refinedSplitX = (maxLeftEnd + minRightStart) / 2;
    if (
      !bestScore ||
      twoSidedCount > bestScore.twoSidedCount ||
      (twoSidedCount === bestScore.twoSidedCount && corridorGap > bestScore.minGap)
    ) {
      bestScore = {
        splitX: refinedSplitX,
        twoSidedCount,
        minGap: corridorGap,
      };
    }
  }

  return bestScore ? bestScore.splitX : null;
}

/**
 * Only treats the extreme top or bottom row inside the margin band as a
 * running header or footer when it is also clearly separated vertically
 * from the adjacent line of body text.
 */
function findExtremeMarginFlags(
  clusters: BaselineCluster[],
  medianFontSize: number,
  topMarginCutoff: number,
  bottomMarginCutoff: number
): { hasIsolatedHeader: boolean; hasIsolatedFooter: boolean } {
  if (clusters.length < 2) {
    return { hasIsolatedHeader: false, hasIsolatedFooter: false };
  }

  const gaps: number[] = [];
  for (let i = 0; i < clusters.length - 1; i++) {
    gaps.push(clusters[i].baselineY - clusters[i + 1].baselineY);
  }

  const computeRefGap = (side: 'top' | 'bottom'): number => {
    const candidates =
      gaps.length >= 3
        ? gaps.slice(1, -1)
        : gaps.length === 2
          ? [side === 'top' ? gaps[1] : gaps[0]]
          : [];
    if (candidates.length === 0) return medianFontSize * 1.25;

    // Ignore oversized blank gaps (e.g. sparse pages) when normal line spacing exists
    const lineScaleGaps = candidates.filter((g) => g > 0 && g <= medianFontSize * 4);
    const sample = lineScaleGaps.length > 0 ? lineScaleGaps : candidates;
    return computeMedian(sample);
  };

  const topRow = clusters[0];
  const topGap = gaps[0];
  const topThreshold = Math.max(computeRefGap('top') * 1.6, medianFontSize * 1.8);
  const hasIsolatedHeader =
    topRow.baselineY >= topMarginCutoff && topGap >= topThreshold;

  const bottomRow = clusters[clusters.length - 1];
  const bottomGap = gaps[gaps.length - 1];
  const bottomThreshold = Math.max(computeRefGap('bottom') * 1.6, medianFontSize * 1.8);
  const hasIsolatedFooter =
    bottomRow.baselineY <= bottomMarginCutoff && bottomGap >= bottomThreshold;

  return { hasIsolatedHeader, hasIsolatedFooter };
}

function buildLineFromCluster(
  cl: BaselineCluster,
  lineIndex: number,
  rawItems: PdfRawTextItem[],
  topMarginCutoff: number,
  bottomMarginCutoff: number
): PdfExtractedLine | null {
  const runs = [...cl.runs].sort((a, b) => a.x - b.x);

  let reconstructed = '';
  for (let r = 0; r < runs.length; r++) {
    const cur = runs[r];
    if (r > 0) {
      const prev = runs[r - 1];
      const gap = cur.x - (prev.x + prev.width);
      const avgSize = (cur.fontSize + prev.fontSize) / 2 || 10;
      if (gap > avgSize * 1.4) {
        reconstructed += '   ';
      } else if (
        gap > avgSize * 0.16 &&
        !reconstructed.endsWith(' ') &&
        !cur.text.startsWith(' ')
      ) {
        reconstructed += ' ';
      }
    }
    reconstructed += cur.text;
  }

  const text = reconstructed.replace(/\r/g, '').trim();
  if (!text) return null;

  const sourceItemIndices = runs.map((r) => r.itemIndex);
  for (const idx of sourceItemIndices) {
    rawItems[idx].lineIndex = lineIndex;
  }

  const avgFontSize =
    runs.reduce((s, r) => s + r.fontSize, 0) / Math.max(1, runs.length);
  const yMin = Math.min(...runs.map((r) => r.y));
  const yMax = Math.max(...runs.map((r) => r.y + r.fontSize));
  const xMin = Math.min(...runs.map((r) => r.x));
  const xMax = Math.max(...runs.map((r) => r.x + r.width));
  const fontNames = [...new Set(runs.map((r) => r.fontName))];
  const isBold = fontNames.some((fn) => /bold|black|heavy|demi/i.test(fn));
  const hasFig = runs.some((r) => r.isFigurineFont);
  const hasInv = runs.some((r) => r.hasInvalidGlyph) || CORRUPTED_LIGATURE_CHECK.test(text);

  return {
    text,
    y: cl.baselineY,
    yMin,
    yMax,
    xMin,
    xMax,
    fontSize: avgFontSize,
    fontNames,
    isBold,
    isInTopMargin: cl.baselineY >= topMarginCutoff,
    isInBottomMargin: cl.baselineY <= bottomMarginCutoff,
    hasFigurineFont: hasFig,
    hasInvalidGlyph: hasInv,
    lineIndex,
    sourceItemIndices,
    runs: runs.map(({ itemIndex: _idx, hasEOL: _eol, ...rest }) => rest),
  };
}

/**
 * Pure, deterministic line reconstruction from raw pdfjs-dist text items.
 * Detects two-column layouts dynamically from per-page X coordinates before
 * clustering lines, reading: header -> full left column -> full right column
 * (-> footer). Single-column pages and full-width elements stay intact.
 * Never discards or modifies any extracted character.
 */
export function reconstructPdfLinesFromRawItems(
  items: RawTextItemInput[],
  styles: Record<string, { fontFamily?: string }>,
  pageHeight: number
): {
  rawItems: PdfRawTextItem[];
  pdfLines: PdfExtractedLine[];
  fontInventory: PdfFontStat[];
  medianFontSize: number;
  whitespaceOnlyItemCount: number;
  emptyItemCount: number;
} {
  const topMarginCutoff = pageHeight * 0.89;    // PDF Y increases upward
  const bottomMarginCutoff = pageHeight * 0.11;

  const fontStatsMap = new Map<string, PdfFontStat>();
  const allFontSizes: number[] = [];
  const rawItems: PdfRawTextItem[] = [];
  const activeRuns: IndexedRun[] = [];

  let whitespaceOnlyItemCount = 0;
  let emptyItemCount = 0;

  for (let i = 0; i < items.length; i++) {
    const textItem = items[i];
    const str = textItem.str ?? '';
    const fontName = textItem.fontName || 'unknown';
    const fontFamily = styles[fontName]?.fontFamily;
    const figFont = isFigurineFont(fontName, fontFamily);
    const hasInvalid =
      INVALID_GLYPH_CHECK.test(str) ||
      CORRUPTED_LIGATURE_CHECK.test(str);

    const scaleY = Math.hypot(textItem.transform[2] ?? 0, textItem.transform[3] ?? 0);
    const fontSize = textItem.height > 0 ? textItem.height : scaleY > 0 ? scaleY : 10;
    const x = textItem.transform[4] ?? 0;
    const y = textItem.transform[5] ?? 0;
    const width = textItem.width || 0;
    const hasEOL = Boolean(textItem.hasEOL);

    const rawEntry: PdfRawTextItem = {
      index: i,
      str,
      charCodesHex: toCharCodesHex(str),
      fontName,
      fontFamily,
      x: Number(x.toFixed(1)),
      y: Number(y.toFixed(1)),
      width: Number(width.toFixed(1)),
      height: Number(fontSize.toFixed(1)),
      hasEOL,
      isFigurineFont: figFont,
      hasInvalidGlyph: hasInvalid,
      lineIndex: null,
      status: 'kept',
    };

    if (str.length === 0) {
      emptyItemCount++;
      rawEntry.status = 'empty';
      rawEntry.note = hasEOL ? 'Salto de línea sin texto' : 'Elemento vacío';
      rawItems.push(rawEntry);
      continue;
    }

    if (!str.trim()) {
      whitespaceOnlyItemCount++;
      rawEntry.status = 'whitespace';
      rawEntry.note = 'Solo espacio en blanco';
      rawItems.push(rawEntry);
      continue;
    }

    rawItems.push(rawEntry);

    if (str.trim().length >= 3) {
      allFontSizes.push(fontSize);
    }

    const prevStat = fontStatsMap.get(fontName) ?? {
      fontName,
      fontFamily,
      isFigurine: figFont,
      hasInvalidGlyphs: false,
      count: 0,
    };
    prevStat.count += 1;
    if (hasInvalid) prevStat.hasInvalidGlyphs = true;
    fontStatsMap.set(fontName, prevStat);

    activeRuns.push({
      itemIndex: i,
      hasEOL,
      text: str,
      fontName,
      fontFamily,
      fontSize,
      x,
      y,
      width,
      isFigurineFont: figFont,
      hasInvalidGlyph: hasInvalid,
    });
  }

  const medianFontSize = computeMedian(allFontSizes);

  // Preliminary row clustering solely to inspect page column layout
  const prelimClusters = clusterRunsByBaselineY(activeRuns, medianFontSize);
  const { hasIsolatedHeader, hasIsolatedFooter } = findExtremeMarginFlags(
    prelimClusters,
    medianFontSize,
    topMarginCutoff,
    bottomMarginCutoff
  );

  const bodyClusters = prelimClusters.slice(
    hasIsolatedHeader ? 1 : 0,
    hasIsolatedFooter ? prelimClusters.length - 1 : prelimClusters.length
  );

  const splitX = detectTwoColumnSplitX(bodyClusters, medianFontSize);

  let orderedClusters: BaselineCluster[];
  if (splitX === null) {
    // Single-column page: keep exact top-to-bottom baseline order
    orderedClusters = prelimClusters;
  } else {
    // Two-column page: detect vertical bounds of the two-column region
    const isSpanningCluster = (cl: BaselineCluster) =>
      cl.runs.some((r) => r.x < splitX && r.x + Math.max(0, r.width) > splitX);

    const twoSidedYs: number[] = [];
    for (const cl of bodyClusters) {
      if (isSpanningCluster(cl)) continue;
      const hasLeft = cl.runs.some((r) => r.x + Math.max(0, r.width) <= splitX);
      const hasRight = cl.runs.some((r) => r.x >= splitX);
      if (hasLeft && hasRight) twoSidedYs.push(cl.baselineY);
    }

    const firstTwoSidedY = twoSidedYs.length > 0 ? Math.max(...twoSidedYs) : topMarginCutoff;
    const lastTwoSidedY = twoSidedYs.length > 0 ? Math.min(...twoSidedYs) : bottomMarginCutoff;

    const headerClusters: BaselineCluster[] = [];
    const midSpanningClusters: BaselineCluster[] = [];
    const footerClusters: BaselineCluster[] = [];
    const leftRuns: IndexedRun[] = [];
    const rightRuns: IndexedRun[] = [];

    if (hasIsolatedHeader) {
      headerClusters.push(prelimClusters[0]);
    }
    if (hasIsolatedFooter) {
      footerClusters.push(prelimClusters[prelimClusters.length - 1]);
    }

    for (const cl of bodyClusters) {
      const spans = isSpanningCluster(cl);
      if (spans && cl.baselineY > firstTwoSidedY) {
        headerClusters.push(cl);
      } else if (spans && cl.baselineY < lastTwoSidedY) {
        footerClusters.push(cl);
      } else if (spans) {
        midSpanningClusters.push(cl);
      } else {
        for (const r of cl.runs) {
          if (r.x < splitX) leftRuns.push(r);
          else rightRuns.push(r);
        }
      }
    }

    const leftClusters = clusterRunsByBaselineY(leftRuns, medianFontSize);
    const rightClusters = clusterRunsByBaselineY(rightRuns, medianFontSize);

    orderedClusters = [
      ...headerClusters,
      ...leftClusters,
      ...midSpanningClusters,
      ...rightClusters,
      ...footerClusters,
    ];
  }

  const pdfLines: PdfExtractedLine[] = [];
  for (const cl of orderedClusters) {
    const built = buildLineFromCluster(
      cl,
      pdfLines.length,
      rawItems,
      topMarginCutoff,
      bottomMarginCutoff
    );
    if (built) pdfLines.push(built);
  }

  return {
    rawItems,
    pdfLines,
    fontInventory: [...fontStatsMap.values()].sort((a, b) => b.count - a.count),
    medianFontSize,
    whitespaceOnlyItemCount,
    emptyItemCount,
  };
}
