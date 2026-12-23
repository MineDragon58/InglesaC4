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

  return {
    fileName: file.name,
    fileSize: file.size,
    format,
    formatLabel: getDocumentFormatLabel(format),
    formatDescription: isMostlyScanned
      ? `Se detectaron ${scannedPagesCount} de ${pageLimit} páginas sin texto seleccionable suficiente. Se requiere OCR antes de extraer variantes.`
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
