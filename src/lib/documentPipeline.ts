import JSZip from 'jszip';
import * as pdfjsLib from 'pdfjs-dist';
import pdfjsWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type {
  DocumentFormat,
  ExtractedImageAsset,
  ExtractedPage,
} from '../types/database';
import { createSimpleId } from './chessUtils';
import {
  segmentPageText,
  segmentPdfLines,
} from './chapterExtractor';
import {
  reconstructPdfLinesFromRawItems,
  type RawTextItemInput,
} from './pdfLineReconstructor';

export { reconstructPdfLinesFromRawItems, type RawTextItemInput };

// Configure PDF.js worker using local Vite asset URL (no external CDN)
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorkerUrl;

export interface DocumentInspectionResult {
  fileName: string;
  fileSize: number;
  format: DocumentFormat;
  formatLabel: string;
  formatDescription: string;
  detectedTitle?: string;
  detectedAuthor?: string;
  totalPages: number;
  textPagesCount: number;
  scannedPagesCount: number;
  ocrRequired: boolean;
  pagesWithGlyphIssues: number;
  hasFigurineFonts?: boolean;
  hasGlyphOrFigurineIssues?: boolean;
  pages: ExtractedPage[];
  pdfBuffer?: ArrayBuffer;
  epubChaptersList?: Array<{ index: number; title: string; href: string }>;
}

const SCANNED_CHAR_THRESHOLD = 40;

export function getDocumentFormatLabel(format: DocumentFormat): string {
  switch (format) {
    case 'pdf_text':
      return 'PDF con texto seleccionable';
    case 'pdf_scanned':
      return 'PDF escaneado (requiere OCR)';
    case 'epub':
      return 'EPUB con texto estructurado';
    case 'manual_text':
      return 'Texto documental de prueba';
    default:
      return 'Formato no identificado';
  }
}

/**
 * Inspects a PDF file using pdfjs-dist while PRESERVING raw text items
 * (disableNormalization: true), font names, font families, exact char codes,
 * bounding boxes, and heights. Never silently discards any extracted item.
 */
async function inspectPdfFile(
  file: File,
  maxPreviewPages?: number
): Promise<DocumentInspectionResult> {
  const buffer = await file.arrayBuffer();
  const dataCopy = buffer.slice(0);
  const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(dataCopy) });
  const pdf = await loadingTask.promise;

  const totalPages = pdf.numPages;
  const pageLimit = maxPreviewPages ? Math.min(totalPages, maxPreviewPages) : totalPages;

  let textPagesCount = 0;
  let scannedPagesCount = 0;
  let pagesWithGlyphIssues = 0;
  const pages: ExtractedPage[] = [];

  for (let p = 1; p <= pageLimit; p++) {
    const page = await pdf.getPage(p);
    const viewport = page.getViewport({ scale: 1 });
    const pageHeight = viewport.height || 792;

    const textContent = await page.getTextContent({ disableNormalization: true });
    const styles = (textContent.styles ?? {}) as Record<string, { fontFamily?: string }>;

    const rawTextItemInputs: RawTextItemInput[] = [];
    for (const item of textContent.items) {
      if (!('str' in item)) continue;
      rawTextItemInputs.push(item as RawTextItemInput);
    }

    const {
      rawItems,
      pdfLines,
      fontInventory,
      medianFontSize,
      whitespaceOnlyItemCount,
      emptyItemCount,
    } = reconstructPdfLinesFromRawItems(rawTextItemInputs, styles, pageHeight);

    const rawText = pdfLines.map((l) => l.text).join('\n').trim();
    const charCount = rawText.replace(/\s+/g, '').length;

    // Count raster image drawing operators (potential diagrams / scanned pages)
    let imageCount = 0;
    try {
      const opList = await page.getOperatorList();
      const paintImageOp = pdfjsLib.OPS.paintImageXObject;
      const paintInlineOp = pdfjsLib.OPS.paintInlineImageXObject;
      const paintMaskOp = pdfjsLib.OPS.paintImageMaskXObject;
      for (const fn of opList.fnArray) {
        if (fn === paintImageOp || fn === paintInlineOp || fn === paintMaskOp) {
          imageCount++;
        }
      }
    } catch {
      // Operator list optional
    }

    const hasImages = imageCount > 0;
    const needsOcr = charCount < SCANNED_CHAR_THRESHOLD;

    if (needsOcr) scannedPagesCount++;
    else textPagesCount++;

    const segResult = segmentPdfLines(pdfLines, p, {
      hasImages,
      imageCount,
      needsOcr,
      medianFontSize,
    });

    // Annotate raw items that ended up in marginMarkers (only on lines not emitted as segments)
    if (segResult.marginMarkers.length > 0) {
      const usedLineIndices = new Set(
        segResult.segments.flatMap((s) => s.sourceLineIndices ?? [])
      );
      const markerSet = new Set(segResult.marginMarkers.map((m) => m.text));
      for (const ri of rawItems) {
        if (
          ri.status === 'kept' &&
          ri.lineIndex !== null &&
          !usedLineIndices.has(ri.lineIndex) &&
          markerSet.has(ri.str.trim())
        ) {
          ri.status = 'margin_marker';
          ri.note = 'Registrado como número de página impreso';
        }
      }
    }

    // Verify zero non-empty raw item tokens disappeared anywhere in raw -> lines -> segments
    const allOutputText = [
      ...segResult.segments.map((s) => s.rawText),
      ...segResult.marginMarkers.map((m) => m.text),
    ]
      .join('\n')
      .replace(/\s+/g, '');

    const rawMissingTokens: string[] = [];
    const seenMissing = new Set<string>();
    for (const ri of rawItems) {
      if (ri.status === 'empty' || ri.status === 'whitespace') continue;
      const compact = ri.str.replace(/\s+/g, '');
      if (compact && !allOutputText.includes(compact)) {
        ri.status = 'recovered';
        ri.note = 'Ausente en reconstrucción — recuperado en bloque ambiguo';
        if (!seenMissing.has(ri.str.trim())) {
          seenMissing.add(ri.str.trim());
          rawMissingTokens.push(ri.str.trim());
        }
      }
    }

    let recoveredBlocksCount = segResult.recoveredBlocksCount;
    if (rawMissingTokens.length > 0) {
      segResult.segments.push({
        id: createSimpleId('seg'),
        kind: 'ambiguous',
        rawText: rawMissingTokens.join(' '),
        pageNumber: p,
        pdfPageNumber: p,
        printedPageNumber: segResult.printedPageNumber,
        orderIndex: segResult.segments.length,
        reason: `Auditoría de integridad: elementos presentes en pdfjs-dist recuperados automáticamente (${rawMissingTokens.length}).`,
      });
      recoveredBlocksCount++;
    }

    const totalUnresolved = segResult.unresolvedGlyphCount + rawMissingTokens.length;
    if (totalUnresolved > 0) {
      pagesWithGlyphIssues++;
    }

    pages.push({
      pageNumber: p,
      pdfPageNumber: p,
      printedPageNumber: segResult.printedPageNumber,
      rawText,
      charCount,
      hasImages,
      imageCount,
      needsOcr,
      title: segResult.printedPageNumber
        ? `PDF p. ${p} · Libro p. ${segResult.printedPageNumber}`
        : `PDF p. ${p}`,
      fontInventory,
      unresolvedGlyphCount: totalUnresolved,
      medianFontSize,
      pageHeight,
      rawItems,
      reconstructedLines: pdfLines.map((l, idx) => ({
        lineIndex: l.lineIndex ?? idx,
        text: l.text,
        y: Number(l.y.toFixed(1)),
        yMin: Number((l.yMin ?? l.y).toFixed(1)),
        yMax: Number((l.yMax ?? l.y + l.fontSize).toFixed(1)),
        xMin: Number(l.xMin.toFixed(1)),
        xMax: Number(l.xMax.toFixed(1)),
        fontNames: l.fontNames,
        sourceItemIndices: l.sourceItemIndices ?? [],
        isInTopMargin: l.isInTopMargin,
        isInBottomMargin: l.isInBottomMargin,
      })),
      extractionAudit: {
        rawItemCount: rawItems.length,
        nonEmptyItemCount: rawItems.length - whitespaceOnlyItemCount - emptyItemCount,
        reconstructedLineCount: pdfLines.length,
        whitespaceOnlyItemCount,
        emptyItemCount,
        marginMarkerCount: segResult.marginMarkers.length,
        marginMarkers: segResult.marginMarkers,
        missingTokens: [...new Set([...segResult.missingTokens, ...rawMissingTokens])],
        recoveredBlocksCount,
        pageHasTextBelowOcrThreshold: needsOcr && charCount > 0,
        ocrThreshold: SCANNED_CHAR_THRESHOLD,
      },
      segments: segResult.segments,
    });
  }

  let detectedTitle: string | undefined;
  let detectedAuthor: string | undefined;
  try {
    const meta = await pdf.getMetadata();
    const info = meta.info as Record<string, unknown> | undefined;
    if (info?.Title && typeof info.Title === 'string' && info.Title.trim()) {
      detectedTitle = info.Title.trim();
    }
    if (info?.Author && typeof info.Author === 'string' && info.Author.trim()) {
      detectedAuthor = info.Author.trim();
    }
  } catch {
    // Metadata optional
  }

  const isMostlyScanned =
    scannedPagesCount > 0 && scannedPagesCount >= textPagesCount;
  const format: DocumentFormat = isMostlyScanned ? 'pdf_scanned' : 'pdf_text';

  const glyphNote =
    pagesWithGlyphIssues > 0
      ? ` Atención: ${pagesWithGlyphIssues} página(s) contienen símbolos figurativos o glifos sin decodificar conservados para revisión manual.`
      : '';

  const hasFigurineFonts = pages.some((pg) =>
    (pg.fontInventory ?? []).some((f) => f.isFigurine || f.hasInvalidGlyphs)
  );
  const hasGlyphOrFigurineIssues =
    hasFigurineFonts || pagesWithGlyphIssues > 0 || scannedPagesCount > 0;

  return {
    fileName: file.name,
    fileSize: file.size,
    format,
    formatLabel: getDocumentFormatLabel(format),
    formatDescription: isMostlyScanned
      ? `Se detectaron ${scannedPagesCount} de ${pageLimit} páginas sin texto seleccionable suficiente. Se recomienda usar Visión o OCR antes de extraer variantes.`
      : scannedPagesCount > 0
        ? `PDF mixto: ${textPagesCount} páginas con texto seleccionable y ${scannedPagesCount} páginas que requieren OCR.${glyphNote}`
        : `PDF con texto seleccionable en las ${textPagesCount} páginas analizadas.${glyphNote}`,
    detectedTitle,
    detectedAuthor,
    totalPages,
    textPagesCount,
    scannedPagesCount,
    ocrRequired: scannedPagesCount > 0,
    pagesWithGlyphIssues,
    hasFigurineFonts,
    hasGlyphOrFigurineIssues,
    pages,
    pdfBuffer: buffer,
  };
}

function resolveEpubPath(baseDir: string, relHref: string): string {
  const cleanHref = relHref.split('#')[0];
  if (!baseDir) return cleanHref.replace(/^\/+/, '');
  const parts = `${baseDir}/${cleanHref}`.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

async function inspectEpubFile(
  file: File,
  maxPreviewChapters?: number
): Promise<DocumentInspectionResult> {
  const buffer = await file.arrayBuffer();
  const zip = await JSZip.loadAsync(buffer);
  const parser = new DOMParser();

  const containerXml = await zip.file('META-INF/container.xml')?.async('string');
  if (!containerXml) {
    throw new Error('El archivo EPUB no contiene META-INF/container.xml válido.');
  }

  const containerDoc = parser.parseFromString(containerXml, 'application/xml');
  const opfPath = containerDoc.querySelector('rootfile')?.getAttribute('full-path');
  if (!opfPath) {
    throw new Error('No se encontró el archivo OPF principal en el EPUB.');
  }

  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';
  const opfXml = await zip.file(opfPath)?.async('string');
  if (!opfXml) {
    throw new Error(`No se pudo leer el manifiesto OPF (${opfPath}).`);
  }

  const opfDoc = parser.parseFromString(opfXml, 'application/xml');
  const detectedTitle =
    opfDoc.querySelector('title')?.textContent?.trim() || undefined;
  const detectedAuthor =
    opfDoc.querySelector('creator')?.textContent?.trim() || undefined;

  const manifestMap = new Map<string, { href: string; mediaType: string }>();
  opfDoc.querySelectorAll('manifest > item').forEach((item) => {
    const id = item.getAttribute('id');
    const href = item.getAttribute('href');
    const mediaType = item.getAttribute('media-type') || '';
    if (id && href) {
      manifestMap.set(id, { href: decodeURIComponent(href), mediaType });
    }
  });

  const spineIds: string[] = [];
  opfDoc.querySelectorAll('spine > itemref').forEach((ref) => {
    const idref = ref.getAttribute('idref');
    if (idref) spineIds.push(idref);
  });

  const epubChaptersList: Array<{ index: number; title: string; href: string }> = [];
  const pages: ExtractedPage[] = [];
  const limit = maxPreviewChapters
    ? Math.min(spineIds.length, maxPreviewChapters)
    : spineIds.length;

  let textPagesCount = 0;

  for (let i = 0; i < limit; i++) {
    const item = manifestMap.get(spineIds[i]);
    if (!item || !item.mediaType.includes('html')) continue;

    const fullPath = resolveEpubPath(opfDir, item.href);
    const xhtml = await zip.file(fullPath)?.async('string');
    if (!xhtml) continue;

    const doc = parser.parseFromString(xhtml, 'text/html');
    const headingEl = doc.querySelector('h1, h2, h3, title');
    const chapterTitle =
      headingEl?.textContent?.replace(/\s+/g, ' ').trim() ||
      `Sección ${pages.length + 1}`;

    const blocks: string[] = [];
    const blockEls = doc.body
      ? doc.body.querySelectorAll('h1, h2, h3, h4, p, li, figcaption, blockquote')
      : [];
    blockEls.forEach((el) => {
      const txt = el.textContent?.replace(/\s+/g, ' ').trim();
      if (txt) blocks.push(txt);
    });
    const rawText =
      blocks.length > 0
        ? blocks.join('\n')
        : (doc.body?.textContent?.replace(/\s+/g, ' ').trim() ?? '');

    const embeddedImages: ExtractedImageAsset[] = [];
    const imgEls = doc.querySelectorAll('img');
    const chapterDir = fullPath.includes('/')
      ? fullPath.slice(0, fullPath.lastIndexOf('/'))
      : '';

    for (let k = 0; k < Math.min(imgEls.length, 6); k++) {
      const imgEl = imgEls[k];
      const srcAttr = imgEl.getAttribute('src');
      if (!srcAttr || srcAttr.startsWith('data:')) continue;
      const imgPath = resolveEpubPath(chapterDir, decodeURIComponent(srcAttr));
      const zipImg = zip.file(imgPath);
      if (!zipImg) continue;
      const ext = imgPath.split('.').pop()?.toLowerCase() ?? 'png';
      const mime =
        ext === 'jpg' || ext === 'jpeg'
          ? 'image/jpeg'
          : ext === 'svg'
            ? 'image/svg+xml'
            : ext === 'webp'
              ? 'image/webp'
              : 'image/png';
      const b64 = await zipImg.async('base64');
      embeddedImages.push({
        id: createSimpleId('img'),
        alt: imgEl.getAttribute('alt')?.trim() || `Diagrama ${k + 1} (${imgPath})`,
        dataUrl: `data:${mime};base64,${b64}`,
      });
    }

    const pageNumber = pages.length + 1;
    const charCount = rawText.replace(/\s+/g, '').length;
    if (charCount > 0) textPagesCount++;

    epubChaptersList.push({ index: pageNumber, title: chapterTitle, href: fullPath });

    const segments = segmentPageText(rawText, pageNumber, {
      hasImages: embeddedImages.length > 0,
      imageCount: embeddedImages.length,
      embeddedImages,
      needsOcr: false,
    });

    pages.push({
      pageNumber,
      pdfPageNumber: pageNumber,
      printedPageNumber: null,
      rawText,
      charCount,
      hasImages: embeddedImages.length > 0,
      imageCount: embeddedImages.length,
      needsOcr: false,
      epubHref: fullPath,
      title: chapterTitle,
      embeddedImages,
      unresolvedGlyphCount: segments.filter((s) => s.kind === 'ambiguous').length,
      segments,
    });
  }

  return {
    fileName: file.name,
    fileSize: file.size,
    format: 'epub',
    formatLabel: getDocumentFormatLabel('epub'),
    formatDescription: `EPUB estructurado con ${pages.length} secciones/capítulos extraídos y ${pages.reduce((s, p) => s + p.imageCount, 0)} imágenes/diagramas detectados.`,
    detectedTitle,
    detectedAuthor,
    totalPages: pages.length,
    textPagesCount,
    scannedPagesCount: 0,
    ocrRequired: false,
    pagesWithGlyphIssues: pages.filter((p) => (p.unresolvedGlyphCount ?? 0) > 0).length,
    pages,
    epubChaptersList,
  };
}

export async function inspectDocumentFile(
  file: File,
  options?: { maxPreviewPages?: number }
): Promise<DocumentInspectionResult> {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.pdf') || file.type === 'application/pdf') {
    return inspectPdfFile(file, options?.maxPreviewPages);
  }
  if (lower.endsWith('.epub') || file.type === 'application/epub+zip') {
    return inspectEpubFile(file, options?.maxPreviewPages);
  }
  throw new Error('Formato no compatible. Selecciona un archivo .pdf o .epub.');
}

export async function renderPdfPageToCanvas(
  pdfBuffer: ArrayBuffer,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  scale = 1.15
): Promise<void> {
  const dataCopy = pdfBuffer.slice(0);
  const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(dataCopy) });
  const pdf = await loadingTask.promise;
  const clamped = Math.max(1, Math.min(pdf.numPages, pageNumber));
  const page = await pdf.getPage(clamped);
  const viewport = page.getViewport({ scale });
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);

  await page.render({
    canvasContext: ctx,
    canvas,
    viewport,
  }).promise;
}

export interface VisionTraceRemovedLine {
  lineNumber: number;
  text: string;
  reason: string;
}

export interface VisionTraceAttempt {
  attempt: number;
  status: 'ok' | 'retry' | 'failed';
  httpStatus?: number;
  delayMs?: number;
  reason?: string;
}

export interface VisionTraceEntry {
  batchNumber: number;
  pageNumbers: number[];
  isFallback: boolean;
  model?: string;
  attempts: VisionTraceAttempt[];
  rawPgnText: string;
  cleanedPgnText: string;
  removedLinesCount: number;
  removedLines: VisionTraceRemovedLine[];
  error?: string;
}

export interface VisionBatchLogEntry {
  batchNumber: number;
  pageNumbers: number[];
  pageLabel: string;
  model?: string;
  durationMs: number;
  error?: string;
  message: string;
  attempts?: number;
  rawLength?: number;
  cleanedLength?: number;
  removedLinesCount?: number;
  isFallback?: boolean;
}

export interface VisionPageResult {
  pageNumber: number;
  pgnText: string;
  error?: string;
  rawPgnText?: string;
  sourcePages?: number[];
  wasFallback?: boolean;
  attempts?: number;
  removedLinesCount?: number;
}

export interface VisionTranscriptionBatchResult {
  pages: VisionPageResult[];
  combinedPgn: string;
  failedPages: VisionPageResult[];
  succeededCount: number;
  batchLogs: VisionBatchLogEntry[];
  trace?: {
    rawBatchOutputs: VisionTraceEntry[];
  };
}

function escapePgnHeaderValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Renders a single PDF page to an offscreen <canvas> (default scale: 1.6, JPEG quality: 0.82,
 * grayscale enabled for sharper text contrast) and encodes it as raw base64 (without the data URL prefix).
 */
export async function renderPdfPageToBase64(
  pdfDoc: pdfjsLib.PDFDocumentProxy,
  pageNumber: number,
  options?: {
    scale?: number;
    mimeType?: 'image/jpeg' | 'image/png';
    quality?: number;
    grayscale?: boolean;
  }
): Promise<{ base64: string; mimeType: 'image/jpeg' | 'image/png' }> {
  const scale = options?.scale ?? 1.6;
  const mimeType = options?.mimeType ?? 'image/jpeg';
  const quality = options?.quality ?? 0.82;
  const grayscale = options?.grayscale ?? true;

  const clamped = Math.max(1, Math.min(pdfDoc.numPages, pageNumber));
  const page = await pdfDoc.getPage(clamped);
  const canvas = document.createElement('canvas');

  try {
    const viewport = page.getViewport({ scale });
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('No se pudo inicializar el lienzo <canvas> para renderizar la página PDF.');
    }

    // Paint white background so transparent PDFs render crisply for JPEG/Vision
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({
      canvasContext: ctx,
      canvas,
      viewport,
    }).promise;

    if (grayscale && mimeType === 'image/jpeg' && canvas.width > 0 && canvas.height > 0) {
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const data = imageData.data;
      for (let i = 0; i < data.length; i += 4) {
        const lum = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
        data[i] = lum;
        data[i + 1] = lum;
        data[i + 2] = lum;
      }
      ctx.putImageData(imageData, 0, 0);
    }

    const dataUrl =
      mimeType === 'image/jpeg'
        ? canvas.toDataURL('image/jpeg', quality)
        : canvas.toDataURL('image/png');

    const commaIdx = dataUrl.indexOf(',');
    const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;

    return { base64, mimeType };
  } finally {
    // Release canvas backing store and PDF page caches immediately on multi-page scans
    canvas.width = 0;
    canvas.height = 0;
    page.cleanup();
  }
}

const DEFAULT_VISION_BATCH_SIZE = 4;
const DEFAULT_INTER_BATCH_DELAY_MS = 0;

function chunkConsecutivePages(pageNumbers: number[], maxBatchSize: number): number[][] {
  const safeMax = Math.max(1, Math.min(5, Math.floor(maxBatchSize) || DEFAULT_VISION_BATCH_SIZE));
  if (pageNumbers.length === 0) return [];
  const batchCount = Math.ceil(pageNumbers.length / safeMax);
  const baseSize = Math.floor(pageNumbers.length / batchCount);
  const remainder = pageNumbers.length % batchCount;

  const chunks: number[][] = [];
  let cursor = 0;
  for (let i = 0; i < batchCount; i++) {
    const size = baseSize + (i < remainder ? 1 : 0);
    chunks.push(pageNumbers.slice(cursor, cursor + size));
    cursor += size;
  }
  return chunks;
}

function isDailyQuotaErrorMessage(message: string): boolean {
  return /per day|daily quota|requests per day|cuota diaria/i.test(message);
}

function normalizeVisionChunkWithPageMarker(pgnText: string, pageLabel: string): string {
  const startsWithHeader = /^\[\s*[A-Za-z0-9_]+\s+"(?:\\.|[^"\\])*"\s*\]/.test(pgnText);
  const hasPageMarker = /\{\[%page\s+PDF\s+p\./i.test(pgnText);
  // Never wrap or prefix PGN header blocks with {...} comments so splitPgnGames detects every game.
  return startsWithHeader || hasPageMarker
    ? pgnText
    : `{[%page ${pageLabel}]}\n${pgnText}`;
}

/**
 * Transcribes selected PDF pages purely from their rendered images
 * (default scale: 1.6, JPEG quality: 0.82, grayscale) via our server-side Gemini Vision endpoint
 * (/api/vision/transcribe-page), sending consecutive pages sequentially in balanced
 * batches (up to 5 pages) with single-level per-page fallback on non-daily-quota batch failures.
 * Hidden PDF OCR text is NEVER sent.
 */
export async function transcribePdfPagesWithVision(
  pdfBuffer: ArrayBuffer,
  pageNumbers: number[],
  options?: {
    scale?: number;
    quality?: number;
    mimeType?: 'image/jpeg' | 'image/png';
    grayscale?: boolean;
    batchSize?: number;
    interBatchDelayMs?: number;
    bookTitle?: string;
    bookVolume?: string;
    bookAuthor?: string;
    chapterNumber?: string;
    chapterTitle?: string;
    sourceFileName?: string;
    onProgress?: (completed: number, total: number, currentPage: number) => void;
    onBatchLog?: (entry: VisionBatchLogEntry) => void;
  }
): Promise<VisionTranscriptionBatchResult> {
  const effectiveScale = options?.scale ?? 1.6;
  const effectiveQuality = options?.quality ?? 0.82;
  const effectiveMimeType = options?.mimeType ?? 'image/jpeg';
  const effectiveGrayscale = options?.grayscale ?? true;
  const effectiveBatchSize = options?.batchSize ?? DEFAULT_VISION_BATCH_SIZE;

  const dataCopy = pdfBuffer.slice(0);
  const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(dataCopy) });
  const pdfDoc = await loadingTask.promise;

  const batches = chunkConsecutivePages(pageNumbers, effectiveBatchSize);
  const interBatchDelayMs = options?.interBatchDelayMs ?? DEFAULT_INTER_BATCH_DELAY_MS;
  const results: VisionPageResult[] = [];
  const bodyChunks: string[] = [];
  const batchLogs: VisionBatchLogEntry[] = [];
  const rawBatchOutputs: VisionTraceEntry[] = [];
  const total = pageNumbers.length;
  let completed = 0;
  let succeededCount = 0;

  try {
    for (let batchIdx = 0; batchIdx < batches.length; batchIdx++) {
      const batchPages = batches[batchIdx];
      const batchNumber = batchIdx + 1;
      const shortRangeLabel =
        batchPages.length === 1
          ? `p. ${batchPages[0]}`
          : `pp. ${batchPages[0]}–${batchPages[batchPages.length - 1]}`;
      const batchLabel = `PDF ${shortRangeLabel}`;
      options?.onProgress?.(completed, total, batchPages[0]);

      if (batchIdx > 0 && interBatchDelayMs > 0) {
        console.info(
          `[Vision] Pausa opcional entre lotes (${interBatchDelayMs} ms) antes del lote ${batchNumber}`
        );
        await new Promise((resolve) => setTimeout(resolve, interBatchDelayMs));
      }

      const renderedPages: Array<{
        imageBase64: string;
        mimeType: 'image/jpeg' | 'image/png';
        pageNumber: number;
      }> = [];

      const tBatchStart = performance.now();
      let batchFailureMsg: string | null = null;
      let batchFailureStatus: number | null = null;

      try {
        const tRenderStart = performance.now();
        for (const pageNumber of batchPages) {
          const { base64, mimeType } = await renderPdfPageToBase64(pdfDoc, pageNumber, {
            scale: effectiveScale,
            quality: effectiveQuality,
            mimeType: effectiveMimeType,
            grayscale: effectiveGrayscale,
          });
          renderedPages.push({
            imageBase64: base64,
            mimeType,
            pageNumber,
          });
        }
        console.info(
          `[Vision] Render PDF -> JPEG: ${Math.round(performance.now() - tRenderStart)} ms (lote ${batchNumber}, ${batchPages.length} pág., scale ${effectiveScale}, q=${effectiveQuality}${effectiveGrayscale ? ', grises' : ''})`
        );

        const tApiStart = performance.now();
        const response = await fetch('/api/vision/transcribe-page', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            pages: renderedPages,
            bookTitle: options?.bookTitle,
            chapterTitle: options?.chapterTitle,
          }),
        });

        const payload = (await response.json().catch(() => ({}))) as {
          pgnText?: string;
          rawPgnText?: string;
          sanitizationAudit?: {
            modified?: boolean;
            removedLinesCount?: number;
            removedLines?: VisionTraceRemovedLine[];
          };
          attempts?: VisionTraceAttempt[];
          error?: string;
          model?: string;
          durationMs?: number;
        };
        const apiRoundTripMs = Math.round(performance.now() - tApiStart);
        console.info(
          `[Vision] Llamada API (lote ${batchNumber}): ${apiRoundTripMs} ms`
        );

        if (!response.ok) {
          batchFailureStatus = response.status;
          batchFailureMsg =
            payload.error ||
            `Error del servidor (${response.status}) al transcribir ${batchLabel}.`;
          const failEntry: VisionBatchLogEntry = {
            batchNumber,
            pageNumbers: batchPages,
            pageLabel: shortRangeLabel,
            durationMs: Math.round(performance.now() - tBatchStart),
            error: batchFailureMsg,
            message: `[Vision] Lote ${batchNumber} (${shortRangeLabel}) falló en ${apiRoundTripMs} ms: ${batchFailureMsg}`,
            isFallback: false,
          };
          rawBatchOutputs.push({
            batchNumber,
            pageNumbers: [...batchPages],
            isFallback: false,
            attempts: payload.attempts ?? [],
            rawPgnText: payload.rawPgnText ?? '',
            cleanedPgnText: '',
            removedLinesCount: 0,
            removedLines: [],
            error: batchFailureMsg,
          });
          console.warn(failEntry.message);
          batchLogs.push(failEntry);
          options?.onBatchLog?.(failEntry);
        } else {
          const effectiveDuration = payload.durationMs ?? apiRoundTripMs;
          const pgnText = (payload.pgnText ?? '').trim();
          const rawPgnText = payload.rawPgnText ?? pgnText;
          const attempts = payload.attempts ?? [];
          const removedLinesCount = payload.sanitizationAudit?.removedLinesCount ?? 0;
          const removedLines = payload.sanitizationAudit?.removedLines ?? [];

          const okEntry: VisionBatchLogEntry = {
            batchNumber,
            pageNumbers: batchPages,
            pageLabel: shortRangeLabel,
            model: payload.model,
            durationMs: effectiveDuration,
            attempts: attempts.length || 1,
            rawLength: rawPgnText.length,
            cleanedLength: pgnText.length,
            removedLinesCount,
            isFallback: false,
            message: `[Vision] Lote ${batchNumber} (${shortRangeLabel}) procesado con Gemini en ${effectiveDuration} ms`,
          };
          rawBatchOutputs.push({
            batchNumber,
            pageNumbers: [...batchPages],
            isFallback: false,
            model: payload.model,
            attempts,
            rawPgnText,
            cleanedPgnText: pgnText,
            removedLinesCount,
            removedLines,
          });
          console.info(okEntry.message);
          batchLogs.push(okEntry);
          options?.onBatchLog?.(okEntry);

          batchPages.forEach((pageNumber, idx) => {
            results.push({
              pageNumber,
              pgnText: idx === 0 ? pgnText : '',
              rawPgnText: idx === 0 ? rawPgnText : '',
              sourcePages: [...batchPages],
              wasFallback: false,
              attempts: attempts.length || 1,
              removedLinesCount,
            });
          });
          if (pgnText) {
            succeededCount += batchPages.length;
            bodyChunks.push(normalizeVisionChunkWithPageMarker(pgnText, batchLabel));
          }
        }
      } catch (err) {
        batchFailureMsg =
          err instanceof Error
            ? err.message
            : `Error de red al transcribir ${batchLabel}.`;
        const errEntry: VisionBatchLogEntry = {
          batchNumber,
          pageNumbers: batchPages,
          pageLabel: shortRangeLabel,
          durationMs: Math.round(performance.now() - tBatchStart),
          error: batchFailureMsg,
          isFallback: false,
          message: `[Vision] Lote ${batchNumber} (${shortRangeLabel}) error de red: ${batchFailureMsg}`,
        };
        rawBatchOutputs.push({
          batchNumber,
          pageNumbers: [...batchPages],
          isFallback: false,
          attempts: [],
          rawPgnText: '',
          cleanedPgnText: '',
          removedLinesCount: 0,
          removedLines: [],
          error: batchFailureMsg,
        });
        console.warn(errEntry.message);
        batchLogs.push(errEntry);
        options?.onBatchLog?.(errEntry);
      }

      // Single-level automatic fallback: when a multi-page batch fails for a reason other than
      // daily quota exhaustion, retry each already-rendered page individually in original order.
      if (batchFailureMsg !== null) {
        const isDailyQuota =
          (batchFailureStatus === 429 || batchFailureStatus === null) &&
          isDailyQuotaErrorMessage(batchFailureMsg);
        const canFallbackIndividually =
          renderedPages.length > 1 && !isDailyQuota;

        if (!canFallbackIndividually) {
          for (const pageNumber of batchPages) {
            results.push({
              pageNumber,
              pgnText: '',
              error: batchFailureMsg,
            });
          }
          bodyChunks.push(
            `{[%page ${batchLabel}] Pendiente de reintentar: ${batchFailureMsg.replace(/[{}]/g, '')}}`
          );
        } else {
          let abortRemainingDueToQuota = false;
          let quotaAbortMsg = '';

          for (const pagePayload of renderedPages) {
            const pNum = pagePayload.pageNumber;
            const singleShort = `p. ${pNum}`;
            const singleLabel = `PDF ${singleShort}`;

            if (abortRemainingDueToQuota) {
              results.push({
                pageNumber: pNum,
                pgnText: '',
                error: quotaAbortMsg,
              });
              bodyChunks.push(
                `{[%page ${singleLabel}] Pendiente de reintentar: ${quotaAbortMsg.replace(/[{}]/g, '')}}`
              );
              continue;
            }

            const tSingleStart = performance.now();
            try {
              const singleResp = await fetch('/api/vision/transcribe-page', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  pages: [pagePayload],
                  bookTitle: options?.bookTitle,
                  chapterTitle: options?.chapterTitle,
                }),
              });
              const singlePayload = (await singleResp.json().catch(() => ({}))) as {
                pgnText?: string;
                rawPgnText?: string;
                sanitizationAudit?: {
                  modified?: boolean;
                  removedLinesCount?: number;
                  removedLines?: VisionTraceRemovedLine[];
                };
                attempts?: VisionTraceAttempt[];
                error?: string;
                model?: string;
                durationMs?: number;
              };
              const singleDuration =
                singlePayload.durationMs ?? Math.round(performance.now() - tSingleStart);

              if (!singleResp.ok) {
                const singleErr =
                  singlePayload.error ||
                  `Error del servidor (${singleResp.status}) al transcribir ${singleLabel}.`;
                const singleFailLog: VisionBatchLogEntry = {
                  batchNumber,
                  pageNumbers: [pNum],
                  pageLabel: `${singleShort} (fallback)`,
                  durationMs: singleDuration,
                  error: singleErr,
                  isFallback: true,
                  message: `[Vision] Reintento individual (${singleShort}) falló en ${singleDuration} ms: ${singleErr}`,
                };
                rawBatchOutputs.push({
                  batchNumber,
                  pageNumbers: [pNum],
                  isFallback: true,
                  attempts: singlePayload.attempts ?? [],
                  rawPgnText: singlePayload.rawPgnText ?? '',
                  cleanedPgnText: '',
                  removedLinesCount: 0,
                  removedLines: [],
                  error: singleErr,
                });
                console.warn(singleFailLog.message);
                batchLogs.push(singleFailLog);
                options?.onBatchLog?.(singleFailLog);

                results.push({
                  pageNumber: pNum,
                  pgnText: '',
                  error: singleErr,
                  sourcePages: [pNum],
                  wasFallback: true,
                });
                bodyChunks.push(
                  `{[%page ${singleLabel}] Pendiente de reintentar: ${singleErr.replace(/[{}]/g, '')}}`
                );

                if (singleResp.status === 429 && isDailyQuotaErrorMessage(singleErr)) {
                  abortRemainingDueToQuota = true;
                  quotaAbortMsg = singleErr;
                }
              } else {
                const pgnText = (singlePayload.pgnText ?? '').trim();
                const rawPgnText = singlePayload.rawPgnText ?? pgnText;
                const singleAttempts = singlePayload.attempts ?? [];
                const removedLinesCount = singlePayload.sanitizationAudit?.removedLinesCount ?? 0;
                const removedLines = singlePayload.sanitizationAudit?.removedLines ?? [];

                const singleOkLog: VisionBatchLogEntry = {
                  batchNumber,
                  pageNumbers: [pNum],
                  pageLabel: `${singleShort} (fallback)`,
                  model: singlePayload.model,
                  durationMs: singleDuration,
                  attempts: singleAttempts.length || 1,
                  rawLength: rawPgnText.length,
                  cleanedLength: pgnText.length,
                  removedLinesCount,
                  isFallback: true,
                  message: `[Vision] Reintento individual (${singleShort}) procesado en ${singleDuration} ms`,
                };
                rawBatchOutputs.push({
                  batchNumber,
                  pageNumbers: [pNum],
                  isFallback: true,
                  model: singlePayload.model,
                  attempts: singleAttempts,
                  rawPgnText,
                  cleanedPgnText: pgnText,
                  removedLinesCount,
                  removedLines,
                });
                console.info(singleOkLog.message);
                batchLogs.push(singleOkLog);
                options?.onBatchLog?.(singleOkLog);

                results.push({
                  pageNumber: pNum,
                  pgnText,
                  rawPgnText,
                  sourcePages: [pNum],
                  wasFallback: true,
                  attempts: singleAttempts.length || 1,
                  removedLinesCount,
                });
                if (pgnText) {
                  succeededCount += 1;
                  bodyChunks.push(normalizeVisionChunkWithPageMarker(pgnText, singleLabel));
                }
              }
            } catch (singleErrObj) {
              const singleErr =
                singleErrObj instanceof Error
                  ? singleErrObj.message
                  : `Error de red al transcribir ${singleLabel}.`;
              const singleNetLog: VisionBatchLogEntry = {
                batchNumber,
                pageNumbers: [pNum],
                pageLabel: `${singleShort} (fallback)`,
                durationMs: Math.round(performance.now() - tSingleStart),
                error: singleErr,
                isFallback: true,
                message: `[Vision] Reintento individual (${singleShort}) error de red: ${singleErr}`,
              };
              rawBatchOutputs.push({
                batchNumber,
                pageNumbers: [pNum],
                isFallback: true,
                attempts: [],
                rawPgnText: '',
                cleanedPgnText: '',
                removedLinesCount: 0,
                removedLines: [],
                error: singleErr,
              });
              console.warn(singleNetLog.message);
              batchLogs.push(singleNetLog);
              options?.onBatchLog?.(singleNetLog);

              results.push({
                pageNumber: pNum,
                pgnText: '',
                error: singleErr,
                sourcePages: [pNum],
                wasFallback: true,
              });
              bodyChunks.push(
                `{[%page ${singleLabel}] Pendiente de reintentar: ${singleErr.replace(/[{}]/g, '')}}`
              );
            }
          }
        }
      }

      // Release large base64 strings immediately after each batch finishes
      renderedPages.length = 0;

      completed += batchPages.length;
      options?.onProgress?.(completed, total, batchPages[batchPages.length - 1]);
    }
  } finally {
    await pdfDoc.cleanup().catch(() => {});
    await loadingTask.destroy().catch(() => {});
  }

  const failedPages = results.filter((r) => Boolean(r.error));

  const startPage = pageNumbers[0] ?? 1;
  const endPage = pageNumbers[pageNumbers.length - 1] ?? startPage;
  const pdfRange =
    startPage === endPage ? `PDF p. ${startPage}` : `PDF pp. ${startPage}–${endPage}`;

  const combinedBody = bodyChunks.join('\n\n').trim();
  const bodyStartsWithHeader = /^\[\s*[A-Za-z0-9_]+\s+"(?:\\.|[^"\\])*"\s*\]/.test(combinedBody);

  const headers: string[] = [];
  if (!bodyStartsWithHeader) {
    headers.push(
      `[Event "${escapePgnHeaderValue(`${options?.chapterNumber || 'Cap.'}: ${options?.chapterTitle || 'Importación con Visión'}`)}"]`
    );
  }
  headers.push(
    `[Book "${escapePgnHeaderValue(options?.bookTitle || 'Libro de ajedrez')}"]`,
    `[Volume "${escapePgnHeaderValue(options?.bookVolume || '')}"]`,
    `[Author "${escapePgnHeaderValue(options?.bookAuthor || 'Mihail Marin')}"]`,
    `[Chapter "${escapePgnHeaderValue(`${options?.chapterNumber || 'Cap.'} — ${options?.chapterTitle || 'Importación con Visión'}`)}"]`,
    `[Page "${escapePgnHeaderValue(pdfRange)}"]`,
    `[PdfPages "${escapePgnHeaderValue(pdfRange)}"]`,
    `[SourceFormat "pdf_vision"]`,
    `[ExtractionMethod "Gemini Vision (scale ${effectiveScale}, JPEG q=${effectiveQuality}${effectiveGrayscale ? ', grayscale' : ''}, OCR ignored)"]`
  );
  if (options?.sourceFileName) {
    headers.push(`[SourceFile "${escapePgnHeaderValue(options.sourceFileName)}"]`);
  }
  if (!bodyStartsWithHeader) {
    headers.push('[Result "*"]');
  }

  const hasResultToken = /(?:1-0|0-1|1\/2-1\/2|\*)\s*$/.test(combinedBody);
  const headerBlock = headers.join('\n');
  const combinedPgn = bodyStartsWithHeader
    ? `${headerBlock}\n${combinedBody}${combinedBody && !hasResultToken ? ' *' : combinedBody ? '' : '*'}\n`
    : `${headerBlock}\n\n${combinedBody}${combinedBody && !hasResultToken ? ' *' : combinedBody ? '' : '*'}\n`;

  return {
    pages: results,
    combinedPgn,
    failedPages,
    succeededCount,
    batchLogs,
    trace: {
      rawBatchOutputs,
    },
  };
}
