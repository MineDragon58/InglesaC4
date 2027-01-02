import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  FileCode2,
  FileText,
  Image as ImageIcon,
  Layers,
  ListOrdered,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  BookProcessingMeta,
  BookSource,
  ChapterRecord,
  DocumentFormat,
  ExtractedPage,
  ExtractedSegmentKind,
  ExtractionStats,
  ImportedLine,
} from '../types/database';
import { createSimpleId } from '../lib/chessUtils';
import { compareByVolumeAndChapter } from '../lib/studyHelpers';
import {
  computeExtractionStats,
  convertChapterToPgn,
  createSampleChapterPages,
  validateChapterRecord,
} from '../lib/chapterExtractor';
import {
  getDocumentFormatLabel,
  inspectDocumentFile,
  renderPdfPageToCanvas,
  transcribePdfPagesWithVision,
  type DocumentInspectionResult,
  type VisionBatchLogEntry,
} from '../lib/documentPipeline';
import { parsePgnText } from '../lib/pgnParser';
import { checkPgnSyntax, normalizePgnOcrDraft } from '../lib/pgnSanitizer';
import { mergeLinesByChapter } from '../lib/chapterTreeMerger';

interface MarinLibraryViewProps {
  sources: BookSource[];
  chapters: ChapterRecord[];
  bookMeta: Record<string, BookProcessingMeta>;
  storageBackend?: 'indexeddb' | 'localstorage' | 'memory';
  onAddBook: (book: BookSource) => void;
  onDeleteBook: (bookId: string) => void;
  onReprocessBook: (bookId: string) => void;
  onSaveChapter: (chapter: ChapterRecord, metaUpdate?: BookProcessingMeta) => void;
  onUpdateChapterMeta: (
    chapterId: string,
    patch: {
      bookId: string;
      number: string;
      title: string;
      startPage: number;
      endPage: number;
      printedStartPage: string | null;
      printedEndPage: string | null;
    }
  ) => void;
  onDeleteChapter: (chapterId: string) => void;
  onCommitChapterToDatabase: (
    chapter: ChapterRecord,
    lines: ImportedLine[]
  ) => void;
  onExportBackup: () => void;
  onImportBackup: (file: File) => Promise<{ ok: boolean; message: string }>;
}

type ChapterStage = 'extraction' | 'pgn';
type SegmentFilter = 'all' | ExtractedSegmentKind;

const BOOK_STATUS_LABELS: Record<
  BookProcessingMeta['status'],
  { label: string; colorClass: string }
> = {
  empty: { label: 'Sin capítulos', colorClass: 'text-[#7C8699]' },
  pending: { label: 'Pendiente', colorClass: 'text-[#9BA3B4]' },
  processing: { label: 'Procesando', colorClass: 'text-[#7DA2D6]' },
  pending_review: { label: 'Pendiente de revisión', colorClass: 'text-[#E5A780]' },
  verified: { label: 'Verificado', colorClass: 'text-[#8ED0AC]' },
  error: { label: 'Error', colorClass: 'text-[#E58A8A]' },
};

const CHAPTER_STATUS_LABELS: Record<
  ChapterRecord['status'],
  { label: string; colorClass: string }
> = {
  pending: { label: 'Pendiente', colorClass: 'text-[#9BA3B4]' },
  extracted: { label: 'Extracción por revisar', colorClass: 'text-[#7DA2D6]' },
  converted: { label: 'Borrador PGN', colorClass: 'text-[#C9A462]' },
  pending_review: { label: 'Pendiente de revisión', colorClass: 'text-[#E5A780]' },
  verified: { label: 'Verificado', colorClass: 'text-[#8ED0AC]' },
};

const SEGMENT_META: Record<
  ExtractedSegmentKind,
  { label: string; shortLabel: string; cardClass: string; textClass: string; mono: boolean }
> = {
  heading: {
    label: 'Encabezado',
    shortLabel: 'Encabezados',
    cardClass: 'border-[#B398B8]/30 bg-[#B398B8]/[0.06]',
    textClass: 'text-[#C9B3CE]',
    mono: false,
  },
  explanatory_text: {
    label: 'Texto explicativo',
    shortLabel: 'Texto',
    cardClass: 'border-white/[0.08] bg-[#15181E]',
    textClass: 'text-[#9BA3B4]',
    mono: false,
  },
  move_sequence: {
    label: 'Secuencia de jugadas',
    shortLabel: 'Jugadas',
    cardClass: 'border-[#C9A462]/30 bg-[#C9A462]/[0.05]',
    textClass: 'text-[#D8B779]',
    mono: true,
  },
  variation: {
    label: 'Variante',
    shortLabel: 'Variantes',
    cardClass: 'border-[#8FB996]/30 bg-[#8FB996]/[0.05]',
    textClass: 'text-[#9EC6A5]',
    mono: true,
  },
  diagram: {
    label: 'Diagrama / posición',
    shortLabel: 'Diagramas',
    cardClass: 'border-[#7DA2D6]/30 bg-[#7DA2D6]/[0.06]',
    textClass: 'text-[#8BB0E0]',
    mono: true,
  },
  caption: {
    label: 'Pie de imagen / diagrama',
    shortLabel: 'Pies',
    cardClass: 'border-[#6E778A]/35 bg-[#6E778A]/[0.08]',
    textClass: 'text-[#AAB3C5]',
    mono: false,
  },
  ambiguous: {
    label: 'Fragmento ambiguo (revisión manual)',
    shortLabel: 'Ambiguos',
    cardClass: 'border-[#D98C5F]/40 bg-[#D98C5F]/[0.08]',
    textClass: 'text-[#E5A780]',
    mono: true,
  },
};

const SEGMENT_FILTER_ORDER: SegmentFilter[] = [
  'all',
  'heading',
  'explanatory_text',
  'move_sequence',
  'variation',
  'diagram',
  'caption',
  'ambiguous',
];

const ACCENT_PALETTE = ['#C9A462', '#7DA2D6', '#8FB996', '#B398B8', '#C98F73'];

function getPrintedBounds(pages: ExtractedPage[]): {
  printedStartPage: string | null;
  printedEndPage: string | null;
} {
  const printedStartPage = pages.find((p) => p.printedPageNumber)?.printedPageNumber ?? null;
  const printedEndPage =
    [...pages].reverse().find((p) => p.printedPageNumber)?.printedPageNumber ?? null;
  return { printedStartPage, printedEndPage };
}

function formatPdfRange(startPage: number, endPage: number): string {
  return startPage === endPage ? `PDF p. ${startPage}` : `PDF pp. ${startPage}–${endPage}`;
}

function formatPrintedRange(
  printedStartPage?: string | null,
  printedEndPage?: string | null
): string | null {
  if (!printedStartPage && !printedEndPage) return null;
  if (printedStartPage && printedEndPage) {
    return printedStartPage === printedEndPage
      ? `Libro p. ${printedStartPage}`
      : `Libro pp. ${printedStartPage}–${printedEndPage}`;
  }
  return `Libro p. ${printedStartPage ?? printedEndPage}`;
}

function formatDualPageLabel(pdfPage: number, printedPage: string | null): string {
  return printedPage
    ? `PDF p. ${pdfPage} · Libro p. ${printedPage}`
    : `PDF p. ${pdfPage} · Libro s/d`;
}

function getEffectiveStats(chapter: ChapterRecord): ExtractionStats {
  return chapter.extractionStats ?? computeExtractionStats(chapter.pages);
}

export function MarinLibraryView({
  sources,
  chapters,
  bookMeta,
  storageBackend = 'indexeddb',
  onAddBook,
  onDeleteBook,
  onReprocessBook,
  onSaveChapter,
  onUpdateChapterMeta,
  onDeleteChapter,
  onCommitChapterToDatabase,
  onExportBackup,
  onImportBackup,
}: MarinLibraryViewProps) {
  const libraryBooks = useMemo(() => sources.filter((s) => !s.isDemo), [sources]);

  const [selectedBookId, setSelectedBookId] = useState<string>(
    libraryBooks[0]?.id ?? 'marin-vol-1'
  );
  const selectedBook = libraryBooks.find((b) => b.id === selectedBookId) ?? libraryBooks[0];

  // Add book inline form
  const [showAddBookForm, setShowAddBookForm] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newAuthor, setNewAuthor] = useState('Mihail Marin');
  const [newVolume, setNewVolume] = useState('');
  const [newShortLabel, setNewShortLabel] = useState('');

  // Document ingestion / chapter editor state
  const [activeChapter, setActiveChapter] = useState<ChapterRecord | null>(null);
  const [activePdfBuffer, setActivePdfBuffer] = useState<ArrayBuffer | null>(null);
  const [lastInspection, setLastInspection] = useState<DocumentInspectionResult | null>(null);
  const [isInspecting, setIsInspecting] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [pdfExtractionMode, setPdfExtractionMode] = useState<'auto' | 'vision' | 'ocr'>('auto');
  const [isTranscribingVision, setIsTranscribingVision] = useState(false);
  const [visionProgress, setVisionProgress] = useState<{
    completed: number;
    total: number;
    currentPage: number;
  } | null>(null);
  const [visionError, setVisionError] = useState<string | null>(null);
  const [visionBatchLogs, setVisionBatchLogs] = useState<VisionBatchLogEntry[]>([]);

  // Chapter metadata fields when starting an import
  const [draftChapterNumber, setDraftChapterNumber] = useState('Cap. 1');
  const [draftChapterTitle, setDraftChapterTitle] = useState('');
  const [draftStartPage, setDraftStartPage] = useState(1);
  const [draftEndPage, setDraftEndPage] = useState(2);

  // Two-stage review controls
  const [stage, setStage] = useState<ChapterStage>('extraction');
  const [rightPaneTab, setRightPaneTab] = useState<'blocks' | 'diagnostics'>('blocks');
  const [diagSearch, setDiagSearch] = useState('');
  const [segmentFilter, setSegmentFilter] = useState<SegmentFilter>('all');
  const [showFontInventory, setShowFontInventory] = useState(false);
  const [reviewPageIdx, setReviewPageIdx] = useState(0);
  const [pdfZoom, setPdfZoom] = useState(1.0);
  const [isRenderingPdf, setIsRenderingPdf] = useState(false);
  const [printedPageInput, setPrintedPageInput] = useState('');
  const [pgnDraft, setPgnDraft] = useState('');
  const [pgnCleanNotice, setPgnCleanNotice] = useState<{
    changed: boolean;
    message: string;
  } | null>(null);
  const [manualNotes, setManualNotes] = useState('');

  const pgnSyntax = useMemo(() => checkPgnSyntax(pgnDraft), [pgnDraft]);

  // Backup & chapter organization state
  const [backupNotice, setBackupNotice] = useState<{ ok: boolean; message: string } | null>(null);
  const [isImportingBackup, setIsImportingBackup] = useState(false);
  const [editingChapterId, setEditingChapterId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<{
    bookId: string;
    number: string;
    title: string;
    startPage: string;
    endPage: string;
    printedStartPage: string;
    printedEndPage: string;
  } | null>(null);
  const [confirmDeleteChapterId, setConfirmDeleteChapterId] = useState<string | null>(null);
  const [confirmDeleteDraft, setConfirmDeleteDraft] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const backupFileInputRef = useRef<HTMLInputElement | null>(null);

  const bookChapters = useMemo(
    () => chapters.filter((c) => c.bookId === selectedBookId),
    [chapters, selectedBookId]
  );

  // Fixed 3-volume Marin groups + optional custom books section
  const volumeGroups = useMemo(() => {
    const fixedIds = ['marin-vol-1', 'marin-vol-2', 'marin-vol-3'];
    const defaultLabels: Record<string, { label: string; title: string; accent: string }> = {
      'marin-vol-1': { label: 'Volumen 1', title: 'The English Opening — Vol. 1', accent: '#C9A462' },
      'marin-vol-2': { label: 'Volumen 2', title: 'The English Opening — Vol. 2', accent: '#7DA2D6' },
      'marin-vol-3': { label: 'Volumen 3', title: 'The English Opening — Vol. 3', accent: '#8FB996' },
    };

    const groups = fixedIds.map((id) => {
      const src = sources.find((s) => s.id === id);
      const list = chapters
        .filter((c) => c.bookId === id)
        .slice()
        .sort((a, b) =>
          compareByVolumeAndChapter(
            {
              volume: a.bookId,
              chapterLabel: `${a.number} — ${a.title}`,
              title: a.title,
              sourceFile: a.sourceFileName,
            },
            {
              volume: b.bookId,
              chapterLabel: `${b.number} — ${b.title}`,
              title: b.title,
              sourceFile: b.sourceFileName,
            }
          )
        );
      return {
        id,
        label: defaultLabels[id].label,
        title: src?.title ?? defaultLabels[id].title,
        accentColor: src?.accentColor ?? defaultLabels[id].accent,
        chapters: list,
      };
    });

    const extraBooks = libraryBooks.filter((b) => !fixedIds.includes(b.id));
    for (const book of extraBooks) {
      const list = chapters
        .filter((c) => c.bookId === book.id)
        .slice()
        .sort((a, b) =>
          compareByVolumeAndChapter(
            {
              volume: a.bookId,
              chapterLabel: `${a.number} — ${a.title}`,
              title: a.title,
              sourceFile: a.sourceFileName,
            },
            {
              volume: b.bookId,
              chapterLabel: `${b.number} — ${b.title}`,
              title: b.title,
              sourceFile: b.sourceFileName,
            }
          )
        );
      groups.push({
        id: book.id,
        label: book.shortLabel || book.volume || book.title,
        title: book.title,
        accentColor: book.accentColor,
        chapters: list,
      });
    }

    return groups;
  }, [sources, chapters, libraryBooks]);

  const handleStartEditChapter = (ch: ChapterRecord) => {
    setConfirmDeleteChapterId(null);
    setEditingChapterId(ch.id);
    setEditDraft({
      bookId: ch.bookId,
      number: ch.number,
      title: ch.title,
      startPage: String(ch.startPage),
      endPage: String(ch.endPage),
      printedStartPage: ch.printedStartPage ?? '',
      printedEndPage: ch.printedEndPage ?? '',
    });
  };

  const handleSaveChapterEdit = () => {
    if (!editingChapterId || !editDraft) return;
    const parsedStart = Number.parseInt(editDraft.startPage, 10);
    const parsedEnd = Number.parseInt(editDraft.endPage, 10);
    const safeStart = Number.isFinite(parsedStart) && parsedStart >= 1 ? parsedStart : 1;
    const safeEnd = Number.isFinite(parsedEnd) && parsedEnd >= safeStart ? parsedEnd : safeStart;
    const pStart = editDraft.printedStartPage.trim() || null;
    const pEnd = editDraft.printedEndPage.trim() || pStart;

    onUpdateChapterMeta(editingChapterId, {
      bookId: editDraft.bookId,
      number: editDraft.number.trim() || 'Cap.',
      title: editDraft.title.trim() || 'Capítulo sin título',
      startPage: safeStart,
      endPage: safeEnd,
      printedStartPage: pStart,
      printedEndPage: pEnd,
    });

    if (activeChapter?.id === editingChapterId) {
      setActiveChapter((prev) =>
        prev
          ? {
              ...prev,
              bookId: editDraft.bookId,
              number: editDraft.number.trim() || prev.number,
              title: editDraft.title.trim() || prev.title,
              startPage: safeStart,
              endPage: safeEnd,
              printedStartPage: pStart,
              printedEndPage: pEnd,
            }
          : prev
      );
      setSelectedBookId(editDraft.bookId);
    }

    setBackupNotice({
      ok: true,
      message: `Capítulo «${editDraft.number.trim() || 'Cap.'} — ${editDraft.title.trim()}» actualizado y guardado.`,
    });
    setEditingChapterId(null);
    setEditDraft(null);
  };

  const handleConfirmDeleteChapter = (ch: ChapterRecord) => {
    onDeleteChapter(ch.id);
    if (activeChapter?.id === ch.id) {
      setActiveChapter(null);
    }
    if (editingChapterId === ch.id) {
      setEditingChapterId(null);
      setEditDraft(null);
    }
    setConfirmDeleteChapterId(null);
    setConfirmDeleteDraft(false);
    setBackupNotice({
      ok: true,
      message: `Capítulo «${ch.number} — ${ch.title}» eliminado de la biblioteca.`,
    });
  };

  const handleTriggerBackupExport = () => {
    onExportBackup();
    setBackupNotice({
      ok: true,
      message: `Copia de seguridad descargada (${chapters.length} capítulo(s) guardados).`,
    });
  };

  const handleBackupFileChange = async (file: File) => {
    setIsImportingBackup(true);
    setBackupNotice(null);
    try {
      const result = await onImportBackup(file);
      setBackupNotice(result);
    } finally {
      setIsImportingBackup(false);
    }
  };

  const currentReviewPage = activeChapter?.pages[reviewPageIdx] ?? null;

  // Keep printed page input synchronized when navigating between pages
  useEffect(() => {
    setPrintedPageInput(currentReviewPage?.printedPageNumber ?? '');
  }, [currentReviewPage?.pdfPageNumber, currentReviewPage?.printedPageNumber, activeChapter?.id]);

  // Compute live book processing status from meta + chapters
  const getEffectiveBookStatus = (bookId: string): BookProcessingMeta['status'] => {
    const meta = bookMeta[bookId];
    if (meta?.status === 'error' || meta?.status === 'processing') return meta.status;
    const chs = chapters.filter((c) => c.bookId === bookId);
    if (chs.length === 0) return 'empty';
    if (
      chs.some(
        (c) =>
          c.status === 'pending_review' ||
          c.status === 'pending' ||
          c.status === 'extracted' ||
          c.status === 'converted'
      )
    ) {
      return 'pending_review';
    }
    return 'verified';
  };

  // Render original PDF page on canvas during Stage 1 side-by-side comparison
  useEffect(() => {
    if (
      stage !== 'extraction' ||
      !activeChapter ||
      !activePdfBuffer ||
      !canvasRef.current
    ) {
      return;
    }
    const page = activeChapter.pages[reviewPageIdx];
    if (!page) return;

    let cancelled = false;
    setIsRenderingPdf(true);
    renderPdfPageToCanvas(
      activePdfBuffer,
      page.pdfPageNumber ?? page.pageNumber,
      canvasRef.current,
      pdfZoom
    )
      .catch(() => {
        // Ignore render cancellation errors
      })
      .finally(() => {
        if (!cancelled) setIsRenderingPdf(false);
      });

    return () => {
      cancelled = true;
    };
  }, [stage, activeChapter, activePdfBuffer, reviewPageIdx, pdfZoom]);

  const activeStats = useMemo(
    () => (activeChapter ? getEffectiveStats(activeChapter) : null),
    [activeChapter]
  );

  const pageSegmentCounts = useMemo(() => {
    const counts: Record<SegmentFilter, number> = {
      all: 0,
      heading: 0,
      explanatory_text: 0,
      move_sequence: 0,
      variation: 0,
      diagram: 0,
      caption: 0,
      ambiguous: 0,
    };
    if (!currentReviewPage) return counts;
    counts.all = currentReviewPage.segments.length;
    for (const seg of currentReviewPage.segments) {
      counts[seg.kind] = (counts[seg.kind] ?? 0) + 1;
    }
    return counts;
  }, [currentReviewPage]);

  const filteredPageSegments = useMemo(() => {
    if (!currentReviewPage) return [];
    if (segmentFilter === 'all') return currentReviewPage.segments;
    return currentReviewPage.segments.filter((s) => s.kind === segmentFilter);
  }, [currentReviewPage, segmentFilter]);

  const filteredRawItems = useMemo(() => {
    const items = currentReviewPage?.rawItems ?? [];
    const q = diagSearch.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (it) =>
        it.str.toLowerCase().includes(q) ||
        it.fontName.toLowerCase().includes(q) ||
        (it.fontFamily ?? '').toLowerCase().includes(q) ||
        it.charCodesHex.some((h) => h.toLowerCase().includes(q)) ||
        it.status.toLowerCase().includes(q)
    );
  }, [currentReviewPage, diagSearch]);

  const handleCreateBook = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    const id = createSimpleId('book');
    const color = ACCENT_PALETTE[libraryBooks.length % ACCENT_PALETTE.length];
    const book: BookSource = {
      id,
      shortLabel: newShortLabel.trim() || `Libro ${libraryBooks.length + 1}`,
      title: newTitle.trim(),
      author: newAuthor.trim() || 'Mihail Marin',
      volume: newVolume.trim() || 'Volumen sin especificar',
      accentColor: color,
    };
    onAddBook(book);
    setSelectedBookId(id);
    setNewTitle('');
    setNewVolume('');
    setNewShortLabel('');
    setShowAddBookForm(false);
  };

  const handleFileUpload = async (file: File) => {
    if (!selectedBook) return;
    setIsInspecting(true);
    setInspectError(null);
    setVisionError(null);
    setVisionProgress(null);
    setActiveChapter(null);
    try {
      const inspection = await inspectDocumentFile(file, { maxPreviewPages: 24 });
      setLastInspection(inspection);
      setActivePdfBuffer(inspection.pdfBuffer ?? null);
      setDraftChapterTitle(inspection.detectedTitle || file.name.replace(/\.(pdf|epub)$/i, ''));
      setDraftStartPage(1);
      setDraftEndPage(Math.min(inspection.pages.length, 8));
      setInspectError(null);
    } catch (err) {
      setInspectError(
        err instanceof Error ? err.message : 'No se pudo analizar el archivo seleccionado.'
      );
      setLastInspection(null);
      setActivePdfBuffer(null);
    } finally {
      setIsInspecting(false);
    }
  };

  const buildInitialChapter = (params: {
    number: string;
    title: string;
    startPage: number;
    endPage: number;
    sourceFormat: DocumentFormat;
    sourceFileName: string;
    pages: ExtractedPage[];
  }): ChapterRecord => {
    const stats = computeExtractionStats(params.pages);
    const { printedStartPage, printedEndPage } = getPrintedBounds(params.pages);
    const conversion = convertChapterToPgn(params, selectedBook!);

    const chapter: ChapterRecord = {
      id: createSimpleId('chap'),
      bookId: selectedBook!.id,
      number: params.number,
      title: params.title,
      startPage: params.startPage,
      endPage: params.endPage,
      printedStartPage,
      printedEndPage,
      status: 'extracted',
      sourceFormat: params.sourceFormat,
      sourceFileName: params.sourceFileName,
      detectedDiagrams: stats.diagrams,
      extractedMovesCount: conversion.extractedMovesCount,
      unparsedItemsCount: stats.ambiguousFragments,
      ocrPendingPagesCount: stats.ocrPendingPages,
      extractionStats: stats,
      extractionReviewed: false,
      pages: params.pages,
      convertedPgn: conversion.pgn,
      manualNotes: '',
      importedLineIds: [],
      updatedAt: new Date().toISOString(),
    };

    const validation = validateChapterRecord(chapter, selectedBook!);
    chapter.validationReport = validation.report;
    // Start in 'extracted' until user explicitly reviews extraction & moves to PGN
    chapter.status =
      stats.ambiguousFragments > 0 || stats.ocrPendingPages > 0 || validation.report.needsReview
        ? 'pending_review'
        : 'extracted';
    chapter.extractedMovesCount = validation.extractedMovesCount;
    return chapter;
  };

  const shouldRecommendVision = Boolean(
    lastInspection &&
      lastInspection.format !== 'epub' &&
      (lastInspection.hasGlyphOrFigurineIssues ||
        lastInspection.hasFigurineFonts ||
        lastInspection.pagesWithGlyphIssues > 0 ||
        lastInspection.ocrRequired)
  );

  const willUseVision = Boolean(
    lastInspection &&
      lastInspection.format !== 'epub' &&
      activePdfBuffer &&
      (pdfExtractionMode === 'vision' || (pdfExtractionMode === 'auto' && shouldRecommendVision))
  );

  const validateVisionChapter = (
    chapter: ChapterRecord,
    book: BookSource,
    pgnText: string,
    failedOrManualCount: number
  ) => {
    const pageRange =
      formatPrintedRange(chapter.printedStartPage, chapter.printedEndPage) ??
      formatPdfRange(chapter.startPage, chapter.endPage);
    const tParseStart = performance.now();
    const parsed = parsePgnText(pgnText, {
      sourceId: book.id,
      defaultChapter: `${chapter.number} — ${chapter.title}`,
      defaultPage: pageRange,
    });
    console.info(
      `[Vision] Limpieza + parser local: ${Math.round(performance.now() - tParseStart)} ms`
    );
    const report = parsed.integrityReport;
    const hasBlockers =
      report.needsReview ||
      failedOrManualCount > 0 ||
      report.totalMoves === 0;
    return {
      parsed,
      report: {
        ...report,
        needsReview: hasBlockers,
        status: hasBlockers ? ('pending_review' as const) : ('verified' as const),
      },
      status: hasBlockers ? ('pending_review' as const) : ('verified' as const),
      extractedMovesCount: report.totalMoves,
    };
  };

  const handleTranscribeWithVision = async (
    startOverride?: number,
    endOverride?: number,
    chapterOverride?: ChapterRecord
  ) => {
    if (!selectedBook || !activePdfBuffer) {
      setVisionError('Carga el archivo PDF original para poder leer las páginas con Visión.');
      return;
    }
    const maxPage = chapterOverride
      ? chapterOverride.endPage
      : (lastInspection?.pages.length ?? endOverride ?? draftEndPage);
    const rawStart = startOverride ?? chapterOverride?.startPage ?? draftStartPage;
    const rawEnd = endOverride ?? chapterOverride?.endPage ?? draftEndPage;
    const start = Math.max(1, rawStart);
    const end = Math.max(start, Math.min(rawEnd, maxPage));
    const pageNumbers: number[] = [];
    for (let p = start; p <= end; p++) {
      pageNumbers.push(p);
    }
    if (pageNumbers.length === 0) {
      setVisionError('El rango de páginas seleccionado no es válido.');
      return;
    }

    const chapterNum = chapterOverride?.number ?? (draftChapterNumber.trim() || 'Cap. 1');
    const chapterTitle =
      chapterOverride?.title ??
      (draftChapterTitle.trim() || lastInspection?.fileName || 'Importación con Visión');
    const sourceFileName =
      chapterOverride?.sourceFileName ?? lastInspection?.fileName ?? 'documento.pdf';
    const slice = chapterOverride
      ? chapterOverride.pages
      : (lastInspection?.pages.filter(
          (p) => (p.pdfPageNumber ?? p.pageNumber) >= start && (p.pdfPageNumber ?? p.pageNumber) <= end
        ) ?? []);

    setIsTranscribingVision(true);
    setVisionError(null);
    setInspectError(null);
    setVisionBatchLogs([]);
    setVisionProgress({ completed: 0, total: pageNumbers.length, currentPage: pageNumbers[0] });

    try {
      const result = await transcribePdfPagesWithVision(activePdfBuffer, pageNumbers, {
        mimeType: 'image/jpeg',
        bookTitle: selectedBook.title,
        bookVolume: selectedBook.volume,
        bookAuthor: selectedBook.author,
        chapterNumber: chapterNum,
        chapterTitle,
        sourceFileName,
        onProgress: (completed, total, currentPage) => {
          setVisionProgress({ completed, total, currentPage });
        },
        onBatchLog: (entry) => {
          setVisionBatchLogs((prev) => [...prev, entry]);
        },
      });

      if (result.succeededCount === 0 && result.failedPages.length > 0) {
        const firstErr = result.failedPages[0]?.error || 'Error desconocido al transcribir.';
        setVisionError(
          `No se pudo transcribir ninguna página con Visión (${result.failedPages.length} error(es)). Detalle: ${firstErr}`
        );
        return;
      }

      if (result.failedPages.length > 0) {
        const failedNums = result.failedPages.map((p) => p.pageNumber).join(', ');
        const firstErr = result.failedPages[0]?.error || 'Error inesperado.';
        setVisionError(
          `Transcripción parcial guardada (${result.succeededCount} pág. completadas). Pendientes de reintentar: pág. ${failedNums}. Detalle: ${firstErr}`
        );
      }

      const stats = computeExtractionStats(slice);
      const { printedStartPage, printedEndPage } = getPrintedBounds(slice);
      const now = new Date().toISOString();

      const chapter: ChapterRecord = {
        id: chapterOverride?.id ?? createSimpleId('ch'),
        bookId: selectedBook.id,
        number: chapterNum,
        title: chapterTitle,
        startPage: start,
        endPage: end,
        printedStartPage,
        printedEndPage,
        sourceFormat: lastInspection?.format ?? chapterOverride?.sourceFormat ?? 'pdf_scanned',
        sourceFileName,
        extractionMethod: 'vision',
        status: 'pending_review',
        extractionReviewed: true,
        extractionStats: stats,
        extractedMovesCount: 0,
        detectedDiagrams: stats.diagrams,
        unparsedItemsCount: result.failedPages.length,
        ocrPendingPagesCount: 0,
        pages: slice,
        convertedPgn: result.combinedPgn,
        manualNotes: chapterOverride?.manualNotes ?? '',
        importedLineIds: chapterOverride?.importedLineIds ?? [],
        updatedAt: now,
      };

      const validation = validateVisionChapter(
        chapter,
        selectedBook,
        result.combinedPgn,
        result.failedPages.length
      );
      chapter.validationReport = validation.report;
      chapter.status = validation.status;
      chapter.extractedMovesCount = validation.extractedMovesCount;

      setActiveChapter(chapter);
      setPgnDraft(result.combinedPgn);
      setManualNotes(chapter.manualNotes ?? '');
      setReviewPageIdx(0);
      setSegmentFilter('all');
      setShowFontInventory(false);
      setStage('pgn');

      onSaveChapter(
        chapter,
        lastInspection
          ? {
              status: chapter.status === 'verified' ? 'verified' : 'pending_review',
              documentFileName: lastInspection.fileName,
              documentFormat: lastInspection.format,
              totalPages: lastInspection.totalPages,
              textPagesCount: lastInspection.textPagesCount,
              scannedPagesCount: lastInspection.scannedPagesCount,
              lastProcessedAt: now,
            }
          : undefined
      );
    } catch (err) {
      setVisionError(
        err instanceof Error
          ? err.message
          : 'Error inesperado al ejecutar la extracción por Visión.'
      );
    } finally {
      setIsTranscribingVision(false);
      setVisionProgress(null);
    }
  };

  const handleExtractChapterFromInspection = () => {
    if (!selectedBook || !lastInspection) return;
    if (willUseVision) {
      void handleTranscribeWithVision();
      return;
    }
    const start = Math.max(1, draftStartPage);
    const end = Math.max(start, Math.min(draftEndPage, lastInspection.pages.length));
    const slice = lastInspection.pages.filter(
      (p) => (p.pdfPageNumber ?? p.pageNumber) >= start && (p.pdfPageNumber ?? p.pageNumber) <= end
    );
    if (slice.length === 0) {
      setInspectError('El rango de páginas seleccionado no contiene páginas extraídas.');
      return;
    }

    const chapter = buildInitialChapter({
      number: draftChapterNumber.trim() || 'Cap. 1',
      title: draftChapterTitle.trim() || lastInspection.fileName,
      startPage: start,
      endPage: end,
      sourceFormat: lastInspection.format,
      sourceFileName: lastInspection.fileName,
      pages: slice,
    });

    setActiveChapter(chapter);
    setPgnDraft(chapter.convertedPgn);
    setManualNotes('');
    setReviewPageIdx(0);
    setSegmentFilter('all');
    setShowFontInventory(false);
    setStage('extraction');

    onSaveChapter(chapter, {
      status: 'pending_review',
      documentFileName: lastInspection.fileName,
      documentFormat: lastInspection.format,
      totalPages: lastInspection.totalPages,
      textPagesCount: lastInspection.textPagesCount,
      scannedPagesCount: lastInspection.scannedPagesCount,
      lastProcessedAt: new Date().toISOString(),
    });
  };

  const handleLoadSampleChapter = () => {
    if (!selectedBook) return;
    const sample = createSampleChapterPages();
    const chapter = buildInitialChapter({
      number: sample.number,
      title: sample.title,
      startPage: 1,
      endPage: sample.pages.length,
      sourceFormat: 'manual_text',
      sourceFileName: 'capitulo-prueba-extraccion.txt',
      pages: sample.pages,
    });

    setLastInspection(null);
    setActivePdfBuffer(null);
    setActiveChapter(chapter);
    setPgnDraft(chapter.convertedPgn);
    setManualNotes('');
    setReviewPageIdx(0);
    setSegmentFilter('all');
    setShowFontInventory(false);
    setStage('extraction');

    onSaveChapter(chapter, {
      status: 'pending_review',
      documentFileName: chapter.sourceFileName,
      documentFormat: 'manual_text',
      totalPages: sample.pages.length,
      textPagesCount: sample.pages.length,
      scannedPagesCount: 0,
      lastProcessedAt: new Date().toISOString(),
    });
  };

  const handleOpenSavedChapter = (ch: ChapterRecord) => {
    setSelectedBookId(ch.bookId);
    setActiveChapter(ch);
    setPgnDraft(ch.convertedPgn);
    setPgnCleanNotice(null);
    setManualNotes(ch.manualNotes ?? '');
    setReviewPageIdx(0);
    setSegmentFilter('all');
    setShowFontInventory(false);
    setConfirmDeleteDraft(false);
    setStage(ch.extractionMethod === 'vision' ? 'pgn' : 'extraction');
  };

  const persistUpdatedPages = (nextPages: ExtractedPage[], regeneratePgn = false) => {
    if (!activeChapter || !selectedBook) return;
    const stats = computeExtractionStats(nextPages);
    const { printedStartPage, printedEndPage } = getPrintedBounds(nextPages);

    let nextPgn = pgnDraft;
    let extractedMoves = activeChapter.extractedMovesCount;
    if (regeneratePgn) {
      const conversion = convertChapterToPgn(
        {
          number: activeChapter.number,
          title: activeChapter.title,
          startPage: activeChapter.startPage,
          endPage: activeChapter.endPage,
          sourceFormat: activeChapter.sourceFormat,
          sourceFileName: activeChapter.sourceFileName,
          pages: nextPages,
        },
        selectedBook
      );
      nextPgn = conversion.pgn;
      extractedMoves = conversion.extractedMovesCount;
      setPgnDraft(nextPgn);
    }

    const updated: ChapterRecord = {
      ...activeChapter,
      pages: nextPages,
      printedStartPage,
      printedEndPage,
      extractionStats: stats,
      detectedDiagrams: stats.diagrams,
      unparsedItemsCount: stats.ambiguousFragments,
      ocrPendingPagesCount: stats.ocrPendingPages,
      extractedMovesCount: extractedMoves,
      convertedPgn: nextPgn,
      updatedAt: new Date().toISOString(),
    };

    const validation = validateChapterRecord(updated, selectedBook);
    updated.validationReport = validation.report;
    updated.status = validation.status;
    updated.extractedMovesCount = validation.extractedMovesCount;

    setActiveChapter(updated);
    onSaveChapter(updated);
  };

  const handleUpdateSegmentKind = (segmentId: string, newKind: ExtractedSegmentKind) => {
    if (!activeChapter || !currentReviewPage) return;
    const nextPages = activeChapter.pages.map((page, pIdx) => {
      if (pIdx !== reviewPageIdx) return page;
      return {
        ...page,
        segments: page.segments.map((seg) =>
          seg.id === segmentId
            ? {
                ...seg,
                kind: newKind,
                isRunningHeader: newKind === 'heading' ? seg.isRunningHeader : false,
              }
            : seg
        ),
      };
    });
    persistUpdatedPages(nextPages);
  };

  const handleSaveCurrentPrintedPage = (value: string) => {
    if (!activeChapter || !currentReviewPage) return;
    const normalized = value.trim() || null;
    const nextPages = activeChapter.pages.map((page, pIdx) => {
      if (pIdx !== reviewPageIdx) return page;
      return {
        ...page,
        printedPageNumber: normalized,
        title: normalized
          ? `PDF p. ${page.pdfPageNumber ?? page.pageNumber} · Libro p. ${normalized}`
          : `PDF p. ${page.pdfPageNumber ?? page.pageNumber}`,
        segments: page.segments.map((s) => ({ ...s, printedPageNumber: normalized })),
      };
    });
    persistUpdatedPages(nextPages);
  };

  const handleApplyPrintedPageOffset = () => {
    if (!activeChapter || !currentReviewPage) return;
    const baseNum = Number.parseInt(printedPageInput.trim(), 10);
    if (!Number.isFinite(baseNum) || baseNum < 1) return;
    const anchorPdf = currentReviewPage.pdfPageNumber ?? currentReviewPage.pageNumber;

    const nextPages = activeChapter.pages.map((page) => {
      const pdfNum = page.pdfPageNumber ?? page.pageNumber;
      const computed = baseNum + (pdfNum - anchorPdf);
      const val = computed >= 1 ? String(computed) : null;
      return {
        ...page,
        printedPageNumber: val,
        title: val ? `PDF p. ${pdfNum} · Libro p. ${val}` : `PDF p. ${pdfNum}`,
        segments: page.segments.map((s) => ({ ...s, printedPageNumber: val })),
      };
    });
    persistUpdatedPages(nextPages);
  };

  const activePgnConversion = useMemo(() => {
    if (!activeChapter || !selectedBook) return null;
    if (activeChapter.extractionMethod === 'vision') return null;
    return convertChapterToPgn(
      {
        number: activeChapter.number,
        title: activeChapter.title,
        startPage: activeChapter.startPage,
        endPage: activeChapter.endPage,
        sourceFormat: activeChapter.sourceFormat,
        sourceFileName: activeChapter.sourceFileName,
        pages: activeChapter.pages,
        mainlineSelections: activeChapter.mainlineSelections,
      },
      selectedBook,
      { mainlineSelections: activeChapter.mainlineSelections }
    );
  }, [activeChapter, selectedBook]);

  const handleGeneratePgnDraft = () => {
    if (!activeChapter || !selectedBook) return;
    const stats = computeExtractionStats(activeChapter.pages);
    const { printedStartPage, printedEndPage } = getPrintedBounds(activeChapter.pages);
    const conversion = convertChapterToPgn(
      {
        number: activeChapter.number,
        title: activeChapter.title,
        startPage: activeChapter.startPage,
        endPage: activeChapter.endPage,
        sourceFormat: activeChapter.sourceFormat,
        sourceFileName: activeChapter.sourceFileName,
        pages: activeChapter.pages,
        mainlineSelections: activeChapter.mainlineSelections,
      },
      selectedBook,
      { mainlineSelections: activeChapter.mainlineSelections }
    );

    const hasUndecidedChoice = conversion.siblingChoices.some((c) => c.selectedSan === null);
    const updated: ChapterRecord = {
      ...activeChapter,
      printedStartPage,
      printedEndPage,
      extractionStats: stats,
      extractionReviewed: true,
      detectedDiagrams: stats.diagrams,
      unparsedItemsCount: conversion.unparsedItemsCount,
      ocrPendingPagesCount: stats.ocrPendingPages,
      convertedPgn: conversion.pgn,
      extractedMovesCount: conversion.extractedMovesCount,
      updatedAt: new Date().toISOString(),
    };
    const validation = validateChapterRecord(updated, selectedBook);
    updated.validationReport = hasUndecidedChoice
      ? { ...validation.report, needsReview: true, status: 'pending_review' }
      : validation.report;
    updated.status = hasUndecidedChoice ? 'pending_review' : validation.status;
    updated.extractedMovesCount = validation.extractedMovesCount;

    setActiveChapter(updated);
    setPgnDraft(conversion.pgn);
    setStage('pgn');
    onSaveChapter(updated);
  };

  const handleSelectMainlineBranch = (choiceKey: string, san: string) => {
    if (!activeChapter || !selectedBook) return;
    const nextSelections = {
      ...(activeChapter.mainlineSelections ?? {}),
      [choiceKey]: san,
    };
    const stats = computeExtractionStats(activeChapter.pages);
    const { printedStartPage, printedEndPage } = getPrintedBounds(activeChapter.pages);
    const conversion = convertChapterToPgn(
      {
        number: activeChapter.number,
        title: activeChapter.title,
        startPage: activeChapter.startPage,
        endPage: activeChapter.endPage,
        sourceFormat: activeChapter.sourceFormat,
        sourceFileName: activeChapter.sourceFileName,
        pages: activeChapter.pages,
        mainlineSelections: nextSelections,
      },
      selectedBook,
      { mainlineSelections: nextSelections }
    );

    const hasUndecidedChoice = conversion.siblingChoices.some((c) => c.selectedSan === null);
    const updated: ChapterRecord = {
      ...activeChapter,
      printedStartPage,
      printedEndPage,
      mainlineSelections: nextSelections,
      extractionStats: stats,
      detectedDiagrams: stats.diagrams,
      unparsedItemsCount: conversion.unparsedItemsCount,
      ocrPendingPagesCount: stats.ocrPendingPages,
      convertedPgn: conversion.pgn,
      extractedMovesCount: conversion.extractedMovesCount,
      updatedAt: new Date().toISOString(),
    };
    const validation = validateChapterRecord(updated, selectedBook);
    updated.validationReport = hasUndecidedChoice
      ? { ...validation.report, needsReview: true, status: 'pending_review' }
      : validation.report;
    updated.status = hasUndecidedChoice ? 'pending_review' : validation.status;
    updated.extractedMovesCount = validation.extractedMovesCount;

    setActiveChapter(updated);
    setPgnDraft(conversion.pgn);
    onSaveChapter(updated);
  };

  const handleAutoCleanPgnDraft = () => {
    const res = normalizePgnOcrDraft(pgnDraft);
    if (res.stats.totalChanges > 0) {
      setPgnDraft(res.pgn);
    }
    setPgnCleanNotice({
      changed: res.stats.totalChanges > 0,
      message: res.summary,
    });
  };

  const handleRevalidateActiveChapter = () => {
    if (!activeChapter || !selectedBook) return;
    const normalized = normalizePgnOcrDraft(pgnDraft);
    const cleanedPgn = normalized.pgn;
    if (normalized.stats.totalChanges > 0) {
      setPgnDraft(cleanedPgn);
      setPgnCleanNotice({
        changed: true,
        message: normalized.summary,
      });
    }
    const stats = computeExtractionStats(activeChapter.pages);
    const stillHasManualMarker = cleanedPgn.includes('[REVISIÓN MANUAL');
    const isVision = activeChapter.extractionMethod === 'vision';
    const manualCount = stillHasManualMarker
      ? (cleanedPgn.match(/\[REVISIÓN MANUAL/g) ?? []).length
      : 0;
    const updated: ChapterRecord = {
      ...activeChapter,
      convertedPgn: cleanedPgn,
      manualNotes,
      extractionStats: stats,
      unparsedItemsCount: isVision
        ? manualCount
        : Math.max(stats.ambiguousFragments, manualCount),
      ocrPendingPagesCount: isVision ? 0 : stats.ocrPendingPages,
      updatedAt: new Date().toISOString(),
    };
    const validation = isVision
      ? validateVisionChapter(updated, selectedBook, cleanedPgn, updated.unparsedItemsCount)
      : validateChapterRecord(updated, selectedBook);
    updated.validationReport = validation.report;
    updated.status = validation.status;
    updated.extractedMovesCount = validation.extractedMovesCount;

    setActiveChapter(updated);
    onSaveChapter(updated);
  };

  const handleCommitToDatabase = () => {
    if (!activeChapter || !selectedBook) return;
    const normalized = normalizePgnOcrDraft(pgnDraft);
    const cleanedPgn = normalized.pgn;
    if (normalized.stats.totalChanges > 0) {
      setPgnDraft(cleanedPgn);
      setPgnCleanNotice({
        changed: true,
        message: normalized.summary,
      });
    }
    const stats = computeExtractionStats(activeChapter.pages);
    const { printedStartPage, printedEndPage } = getPrintedBounds(activeChapter.pages);
    const stillHasManualMarker = cleanedPgn.includes('[REVISIÓN MANUAL');
    const isVision = activeChapter.extractionMethod === 'vision';
    const manualCount = stillHasManualMarker
      ? (cleanedPgn.match(/\[REVISIÓN MANUAL/g) ?? []).length
      : 0;
    const updated: ChapterRecord = {
      ...activeChapter,
      convertedPgn: cleanedPgn,
      manualNotes,
      printedStartPage,
      printedEndPage,
      extractionStats: stats,
      unparsedItemsCount: isVision
        ? manualCount
        : Math.max(stats.ambiguousFragments, manualCount),
      ocrPendingPagesCount: isVision ? 0 : stats.ocrPendingPages,
      updatedAt: new Date().toISOString(),
    };

    const pageRange =
      formatPrintedRange(printedStartPage, printedEndPage) ??
      formatPdfRange(updated.startPage, updated.endPage);

    const chapterLabel = `${updated.number} — ${updated.title}`;
    const parsed = parsePgnText(cleanedPgn, {
      sourceId: selectedBook.id,
      defaultChapter: chapterLabel,
      defaultPage: pageRange,
    });
    const unifiedLines = mergeLinesByChapter(parsed.lines, {
      forceSingleChapterLabel: chapterLabel,
    });

    const validation = isVision
      ? validateVisionChapter(updated, selectedBook, cleanedPgn, updated.unparsedItemsCount)
      : validateChapterRecord(updated, selectedBook);
    updated.validationReport = validation.report;
    updated.status = validation.status;
    updated.extractedMovesCount = validation.extractedMovesCount;
    updated.importedLineIds = unifiedLines.map((l) => l.id);

    setActiveChapter(updated);
    onCommitChapterToDatabase(updated, unifiedLines);
  };

  const hasExtractionBlockers =
    activeChapter?.extractionMethod === 'vision'
      ? false
      : (activeStats?.ambiguousFragments ?? 0) > 0 || (activeStats?.ocrPendingPages ?? 0) > 0;

  return (
    <div className="study-scroll min-h-0 flex-1 overflow-y-auto px-5 py-8 lg:px-10 max-md:overflow-x-hidden max-md:px-3 max-md:py-4">
      <div className="mx-auto max-w-[1360px] space-y-8">
        {/* Header */}
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-white/[0.08] pb-5">
          <div>
            <h1 className="font-serif text-[26px] font-semibold tracking-tight text-[#ECEEF2]">
              Biblioteca de Marin
            </h1>
            <p className="mt-1.5 max-w-3xl text-[13.5px] leading-relaxed text-[#8F98AB]">
              Extracción documental verificable por fases: primero separa encabezados, texto explicativo, secuencias de jugadas, variantes, diagramas, pies y fragmentos ambiguos conservando la numeración física del PDF y la impresa del libro. Solo después permite generar un borrador PGN sin mezclar prosa ni inventar jugadas.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={backupFileInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void handleBackupFileChange(f);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={handleTriggerBackupExport}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-white/[0.12] bg-[#161920] px-3 py-2 text-[12px] font-medium text-[#ECEEF2] transition-colors hover:border-[#C9A462]/50 hover:bg-[#20242E]"
            >
              <Download className="h-3.5 w-3.5 text-[#C9A462]" aria-hidden="true" />
              Exportar copia de seguridad
            </button>
            <button
              type="button"
              disabled={isImportingBackup}
              onClick={() => backupFileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-white/[0.12] bg-[#161920] px-3 py-2 text-[12px] font-medium text-[#ECEEF2] transition-colors hover:border-[#C9A462]/50 hover:bg-[#20242E] disabled:opacity-50"
            >
              {isImportingBackup ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Upload className="h-3.5 w-3.5 text-[#7DA2D6]" aria-hidden="true" />
              )}
              Importar copia de seguridad
            </button>
            <button
              type="button"
              onClick={() => setShowAddBookForm((v) => !v)}
              className="inline-flex items-center gap-2 whitespace-nowrap rounded-md border border-white/[0.12] bg-[#161920] px-3.5 py-2 text-[12.5px] font-medium text-[#ECEEF2] transition-colors hover:border-[#C9A462]/50 hover:bg-[#20242E]"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Añadir libro
            </button>
          </div>
        </div>

        {backupNotice && (
          <div
            className={`flex items-center justify-between gap-3 rounded-md border px-4 py-2.5 text-[12.5px] ${
              backupNotice.ok
                ? 'border-[#5FB88A]/35 bg-[#5FB88A]/[0.08] text-[#9ED8B9]'
                : 'border-[#D98C5F]/40 bg-[#D98C5F]/[0.08] text-[#E8B28F]'
            }`}
            role="status"
          >
            <div className="flex items-center gap-2">
              {backupNotice.ok ? (
                <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              ) : (
                <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
              )}
              <span>{backupNotice.message}</span>
            </div>
            <button
              type="button"
              onClick={() => setBackupNotice(null)}
              aria-label="Cerrar aviso"
              className="rounded p-1 opacity-80 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Add Book Inline Form */}
        {showAddBookForm && (
          <form
            onSubmit={handleCreateBook}
            className="grid gap-4 rounded-lg border border-white/[0.1] bg-[#15181E] p-5 sm:grid-cols-2 lg:grid-cols-4"
          >
            <div>
              <label className="mb-1 block text-[11.5px] text-[#9BA3B4]">
                Título del libro
              </label>
              <input
                type="text"
                required
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="Ej: The English Opening — Vol. 4"
                className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2.5 py-1.5 text-[12.5px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11.5px] text-[#9BA3B4]">
                Autor
              </label>
              <input
                type="text"
                value={newAuthor}
                onChange={(e) => setNewAuthor(e.target.value)}
                className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2.5 py-1.5 text-[12.5px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11.5px] text-[#9BA3B4]">
                Volumen
              </label>
              <input
                type="text"
                value={newVolume}
                onChange={(e) => setNewVolume(e.target.value)}
                placeholder="Ej: Volumen 4"
                className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2.5 py-1.5 text-[12.5px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11.5px] text-[#9BA3B4]">
                Etiqueta corta
              </label>
              <input
                type="text"
                value={newShortLabel}
                onChange={(e) => setNewShortLabel(e.target.value)}
                placeholder="Ej: Vol. 4"
                className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2.5 py-1.5 text-[12.5px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
              />
            </div>
            <div className="flex items-center justify-end gap-2 sm:col-span-2 lg:col-span-4">
              <button
                type="button"
                onClick={() => setShowAddBookForm(false)}
                className="rounded px-3 py-1.5 text-[12px] text-[#9BA3B4] hover:text-[#ECEEF2]"
              >
                Cancelar
              </button>
              <button
                type="submit"
                className="rounded bg-[#C9A462] px-3.5 py-1.5 text-[12px] font-semibold text-[#111317] hover:bg-[#D8B779]"
              >
                Guardar libro
              </button>
            </div>
          </form>
        )}

        {/* Phase 1: Book Shelves */}
        <section className="grid gap-4 md:grid-cols-3">
          {libraryBooks.map((book) => {
            const isSelected = book.id === selectedBookId;
            const meta = bookMeta[book.id];
            const status = getEffectiveBookStatus(book.id);
            const statusInfo = BOOK_STATUS_LABELS[status];
            const chs = chapters.filter((c) => c.bookId === book.id);

            return (
              <div
                key={book.id}
                onClick={() => setSelectedBookId(book.id)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setSelectedBookId(book.id);
                  }
                }}
                className={`flex cursor-pointer flex-col justify-between rounded-lg border p-5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A462]/60 ${
                  isSelected
                    ? 'border-[#C9A462]/55 bg-[#181C24]'
                    : 'border-white/[0.08] bg-[#15181E] hover:border-white/[0.16]'
                }`}
              >
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <span
                      className="text-[12px] font-semibold"
                      style={{ color: book.accentColor }}
                    >
                      {book.shortLabel} · {book.volume}
                    </span>
                    <BookOpen
                      className="h-4 w-4 shrink-0 text-[#4F5666]"
                      aria-hidden="true"
                    />
                  </div>
                  <h2 className="mt-1 font-serif text-[17px] font-semibold leading-snug text-[#ECEEF2]">
                    {book.title}
                  </h2>
                  <p className="mt-0.5 text-[12px] text-[#7C8699]">{book.author}</p>

                  <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-white/[0.06] pt-2.5 text-[11.5px]">
                    <span className={`font-medium ${statusInfo.colorClass}`}>
                      {statusInfo.label}
                    </span>
                    <span className="text-[#4F5666]" aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums text-[#9BA3B4]">
                      {chs.length} {chs.length === 1 ? 'capítulo' : 'capítulos'}
                    </span>
                    {meta?.documentFormat && (
                      <>
                        <span className="text-[#4F5666]" aria-hidden="true">·</span>
                        <span className="text-[#7C8699]">
                          {getDocumentFormatLabel(meta.documentFormat)}
                        </span>
                      </>
                    )}
                  </div>
                </div>

                <div
                  className="mt-4 flex items-center gap-2 pt-1"
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedBookId(book.id);
                      onReprocessBook(book.id);
                    }}
                    title="Marcar capítulos de este libro para reprocesar"
                    className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11.5px] text-[#9BA3B4] hover:bg-white/[0.05] hover:text-[#ECEEF2]"
                  >
                    <RefreshCw className="h-3 w-3" aria-hidden="true" />
                    Reprocesar
                  </button>
                  <button
                    type="button"
                    onClick={() => onDeleteBook(book.id)}
                    title={
                      book.isBuiltinMarin
                        ? 'Vaciar capítulos y metadatos de este volumen'
                        : 'Eliminar libro'
                    }
                    className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11.5px] text-[#9BA3B4] hover:bg-[#D98C5F]/15 hover:text-[#E5A780]"
                  >
                    <Trash2 className="h-3 w-3" aria-hidden="true" />
                    {book.isBuiltinMarin ? 'Vaciar' : 'Eliminar'}
                  </button>
                </div>
              </div>
            );
          })}
        </section>

        {/* Phase 2: Document Import for Selected Book */}
        {selectedBook && (
          <section className="rounded-lg border border-white/[0.08] bg-[#15181E] p-5 lg:p-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <p
                  className="text-[12px] font-semibold"
                  style={{ color: selectedBook.accentColor }}
                >
                  Importación documental · {selectedBook.shortLabel}
                </p>
                <h2 className="mt-0.5 font-serif text-[20px] font-semibold text-[#ECEEF2]">
                  {selectedBook.title}
                </h2>
                <p className="mt-1 text-[12.5px] text-[#8F98AB]">
                  Inspecciona el PDF o EPUB conservando fuentes y símbolos originales, revisa los bloques tipados página a página y genera el borrador PGN solo cuando hayas verificado la extracción.
                </p>
              </div>
              <button
                type="button"
                onClick={handleLoadSampleChapter}
                className="inline-flex items-center gap-2 whitespace-nowrap rounded-md border border-[#C9A462]/45 bg-[#C9A462]/12 px-3.5 py-2 text-[12.5px] font-medium text-[#E8D2A7] transition-colors hover:bg-[#C9A462]/20"
              >
                <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                Cargar muestra de revisión
              </button>
            </div>

            <div className="mt-5 grid gap-5 lg:grid-cols-[1fr_1.15fr]">
              {/* File picker */}
              <div className="rounded-md border border-dashed border-white/[0.16] bg-[#111419] p-5 text-center">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".pdf,.epub,application/pdf,application/epub+zip"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleFileUpload(f);
                    e.target.value = '';
                  }}
                />
                <Upload className="mx-auto h-5 w-5 text-[#9BA3B4]" aria-hidden="true" />
                <p className="mt-2 text-[13px] font-medium text-[#ECEEF2]">
                  {isInspecting
                    ? 'Analizando documento y fuentes...'
                    : lastInspection
                      ? `Archivo analizado: ${lastInspection.fileName}`
                      : 'Seleccionar archivo PDF o EPUB'}
                </p>
                <p className="mt-1 text-[11.5px] text-[#7C8699]">
                  Analiza fuentes figurativas, coordenadas de diagramas, encabezados corridos y numeración impresa vs física.
                </p>
                <button
                  type="button"
                  disabled={isInspecting}
                  onClick={() => fileInputRef.current?.click()}
                  className="mt-3 inline-flex items-center gap-1.5 rounded-md border border-white/[0.12] bg-[#1D212A] px-3.5 py-1.5 text-[12px] font-medium text-[#ECEEF2] transition-colors hover:border-[#C9A462]/50 hover:bg-[#252A36] disabled:opacity-45"
                >
                  <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                  Elegir archivo (.pdf / .epub)
                </button>
                {inspectError && (
                  <p className="mt-3 text-[12px] text-[#E5A780]" role="alert">
                    {inspectError}
                  </p>
                )}
              </div>

              {/* Inspection summary & chapter range picker */}
              <div className="flex flex-col justify-between rounded-md border border-white/[0.08] bg-[#111419] p-4">
                {!lastInspection ? (
                  <p className="my-auto text-center text-[12.5px] text-[#7C8699]">
                    Sube un archivo PDF/EPUB o pulsa «Cargar muestra de revisión» para comprobar la separación de bloques y la revisión previa al PGN.
                  </p>
                ) : (
                  <div className="space-y-3">
                    <div className="flex items-start gap-2">
                      {lastInspection.ocrRequired || lastInspection.pagesWithGlyphIssues > 0 ? (
                        <AlertTriangle
                          className="mt-0.5 h-4 w-4 shrink-0 text-[#D98C5F]"
                          aria-hidden="true"
                        />
                      ) : (
                        <CheckCircle2
                          className="mt-0.5 h-4 w-4 shrink-0 text-[#5FB88A]"
                          aria-hidden="true"
                        />
                      )}
                      <div>
                        <p className="text-[13px] font-semibold text-[#ECEEF2]">
                          {lastInspection.formatLabel}
                        </p>
                        <p className="mt-0.5 text-[12px] leading-relaxed text-[#9BA3B4]">
                          {lastInspection.formatDescription}
                        </p>
                        {lastInspection.pagesWithGlyphIssues > 0 && (
                          <p className="mt-1 text-[11.5px] text-[#E5A780]">
                            Se detectaron glifos sin decodificar o posibles fuentes figurativas en{' '}
                            <span className="font-mono tabular-nums">
                              {lastInspection.pagesWithGlyphIssues}
                            </span>{' '}
                            página(s). Se conservarán literales en la revisión.
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-3 border-t border-white/[0.06] pt-3 sm:grid-cols-4">
                      <div>
                        <label className="mb-1 block text-[11px] text-[#7C8699]">
                          Nº capítulo
                        </label>
                        <input
                          type="text"
                          value={draftChapterNumber}
                          onChange={(e) => setDraftChapterNumber(e.target.value)}
                          className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2 py-1 text-[12px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                        />
                      </div>
                      <div className="sm:col-span-3">
                        <label className="mb-1 block text-[11px] text-[#7C8699]">
                          Título del capítulo
                        </label>
                        <input
                          type="text"
                          value={draftChapterTitle}
                          onChange={(e) => setDraftChapterTitle(e.target.value)}
                          className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2 py-1 text-[12px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-[11px] text-[#7C8699]">
                          PDF pág. inicio
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={lastInspection.pages.length}
                          value={draftStartPage}
                          onChange={(e) =>
                            setDraftStartPage(Number.parseInt(e.target.value, 10) || 1)
                          }
                          className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2 py-1 font-mono text-[12px] tabular-nums text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-[11px] text-[#7C8699]">
                          PDF pág. fin (máx. {lastInspection.pages.length})
                        </label>
                        <input
                          type="number"
                          min={draftStartPage}
                          max={lastInspection.pages.length}
                          value={draftEndPage}
                          onChange={(e) =>
                            setDraftEndPage(
                              Number.parseInt(e.target.value, 10) || draftStartPage
                            )
                          }
                          className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2 py-1 font-mono text-[12px] tabular-nums text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                        />
                      </div>
                      {lastInspection.format !== 'epub' && (
                        <div className="col-span-2 sm:col-span-4">
                          <label
                            htmlFor="pdf-extraction-mode"
                            className="mb-1 block text-[11px] text-[#7C8699]"
                          >
                            Modo de lectura del PDF
                          </label>
                          <select
                            id="pdf-extraction-mode"
                            value={pdfExtractionMode}
                            disabled={isTranscribingVision}
                            onChange={(e) =>
                              setPdfExtractionMode(e.target.value as 'auto' | 'vision' | 'ocr')
                            }
                            className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2.5 py-1.5 text-[12px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none disabled:opacity-50"
                          >
                            <option value="auto">
                              Automático (usar Visión si hay figurillas/glifos rotos o escaneo)
                            </option>
                            <option value="vision">
                              Leer con Visión (ignorar OCR)
                            </option>
                            <option value="ocr">
                              Solo texto oculto del PDF (OCR)
                            </option>
                          </select>
                          {shouldRecommendVision && pdfExtractionMode === 'auto' && (
                            <p className="mt-1 text-[11px] text-[#D8B779]">
                              Se detectaron figurillas, glifos sin decodificar o páginas escaneadas: se usará Gemini Vision en lotes de 4 páginas (sin enviar texto OCR).
                            </p>
                          )}
                        </div>
                      )}
                      {visionProgress && (
                        <div className="col-span-2 flex items-center gap-2 rounded border border-[#C9A462]/30 bg-[#C9A462]/[0.08] px-3 py-2 text-[12px] text-[#E8D2A7] sm:col-span-4">
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
                          <span>
                            Transcribiendo con Visión (pág. {visionProgress.currentPage}) ·{' '}
                            <span className="font-mono tabular-nums">
                              {visionProgress.completed}/{visionProgress.total}
                            </span>{' '}
                            completada(s)...
                          </span>
                        </div>
                      )}
                      {visionBatchLogs.length > 0 && (
                        <div className="col-span-2 space-y-1 rounded border border-white/[0.08] bg-[#0F1115] px-3 py-2 font-mono text-[11px] text-[#B8C0D0] sm:col-span-4">
                          {visionBatchLogs.map((log, idx) => (
                            <div
                              key={`${log.batchNumber}-${idx}`}
                              className={log.error ? 'text-[#E8B28F]' : 'text-[#A9D1B3]'}
                            >
                              {log.message}
                            </div>
                          ))}
                        </div>
                      )}
                      {visionError && (
                        <div
                          className="col-span-2 flex items-start gap-2 rounded border border-[#D98C5F]/40 bg-[#D98C5F]/[0.08] px-3 py-2 text-[12px] text-[#E8B28F] sm:col-span-4"
                          role="alert"
                        >
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          <span>{visionError}</span>
                        </div>
                      )}
                      <div className="col-span-2 flex flex-wrap items-end justify-end gap-2 sm:col-span-4">
                        {lastInspection.format !== 'epub' && activePdfBuffer && !willUseVision && (
                          <button
                            type="button"
                            disabled={isTranscribingVision}
                            onClick={() => void handleTranscribeWithVision()}
                            className="inline-flex items-center gap-1.5 rounded-md border border-[#C9A462]/45 bg-[#C9A462]/12 px-3 py-1.5 text-[12px] font-medium text-[#E8D2A7] transition-colors hover:bg-[#C9A462]/20 disabled:opacity-45"
                          >
                            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Leer con Visión (ignorar OCR)</span>
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={isTranscribingVision}
                          onClick={handleExtractChapterFromInspection}
                          className="inline-flex items-center gap-2 rounded-md bg-[#C9A462] px-3.5 py-1.5 text-[12.5px] font-semibold text-[#111317] transition-colors hover:bg-[#D8B779] disabled:opacity-45"
                        >
                          {isTranscribingVision ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          ) : willUseVision ? (
                            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                          ) : null}
                          <span>
                            {isTranscribingVision
                              ? 'Transcribiendo...'
                              : willUseVision
                                ? 'Leer con Visión (ignorar OCR)'
                                : 'Extraer y revisar páginas'}
                          </span>
                          {!isTranscribingVision && (
                            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                          )}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </section>
        )}

        {/* Active Chapter Two-Stage Inspector */}
        {activeChapter && selectedBook && activeStats && (
          <section className="rounded-lg border border-white/[0.1] bg-[#15181E]">
            {/* Chapter Header + Dual Stage Switcher */}
            <div className="flex flex-wrap items-start justify-between gap-4 border-b border-white/[0.08] px-5 py-4">
              <div>
                <div className="flex flex-wrap items-center gap-2 text-[12px]">
                  <span style={{ color: selectedBook.accentColor }} className="font-semibold">
                    {selectedBook.shortLabel}
                  </span>
                  <span className="text-[#4F5666]" aria-hidden="true">·</span>
                  <span className="font-mono text-[#9BA3B4]">
                    {formatPdfRange(activeChapter.startPage, activeChapter.endPage)}
                  </span>
                  {formatPrintedRange(
                    activeChapter.printedStartPage,
                    activeChapter.printedEndPage
                  ) && (
                    <>
                      <span className="text-[#4F5666]" aria-hidden="true">·</span>
                      <span className="font-mono text-[#D8B779]">
                        {formatPrintedRange(
                          activeChapter.printedStartPage,
                          activeChapter.printedEndPage
                        )}
                      </span>
                    </>
                  )}
                  <span className="text-[#4F5666]" aria-hidden="true">·</span>
                  <span className="text-[#7C8699]">
                    {getDocumentFormatLabel(activeChapter.sourceFormat as DocumentFormat)}
                  </span>
                  <span className="text-[#4F5666]" aria-hidden="true">·</span>
                  <span
                    className={`font-medium ${CHAPTER_STATUS_LABELS[activeChapter.status].colorClass}`}
                  >
                    {CHAPTER_STATUS_LABELS[activeChapter.status].label}
                  </span>
                </div>
                <h3 className="mt-1 font-serif text-[19px] font-semibold text-[#ECEEF2]">
                  {activeChapter.number} — {activeChapter.title}
                </h3>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-1 rounded border border-white/[0.08] bg-[#0F1115] p-0.5">
                  <button
                    type="button"
                    onClick={() => setStage('extraction')}
                    className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded px-3 py-1.5 text-[12px] font-medium transition-colors ${
                      stage === 'extraction'
                        ? 'bg-[#20242E] text-[#ECEEF2]'
                        : 'text-[#7C8699] hover:text-[#C8D0DF]'
                    }`}
                  >
                    <Layers className="h-3.5 w-3.5" aria-hidden="true" />
                    1. Revisión de extracción
                  </button>
                  <button
                    type="button"
                    onClick={() => setStage('pgn')}
                    className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded px-3 py-1.5 text-[12px] font-medium transition-colors ${
                      stage === 'pgn'
                        ? 'bg-[#20242E] text-[#ECEEF2]'
                        : 'text-[#7C8699] hover:text-[#C8D0DF]'
                    }`}
                  >
                    <FileCode2 className="h-3.5 w-3.5" aria-hidden="true" />
                    2. Borrador PGN
                  </button>
                </div>

                {confirmDeleteDraft ? (
                  <div className="flex items-center gap-1.5 rounded border border-[#D98C5F]/40 bg-[#D98C5F]/[0.08] px-2.5 py-1 text-[11.5px] text-[#E8B28F]">
                    <span>¿Eliminar este borrador?</span>
                    <button
                      type="button"
                      onClick={() => handleConfirmDeleteChapter(activeChapter)}
                      className="rounded bg-[#D98C5F] px-2 py-0.5 font-semibold text-[#111317] hover:bg-[#E5A780]"
                    >
                      Confirmar
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteDraft(false)}
                      className="rounded px-1.5 py-0.5 text-[#C8D0DF] hover:text-[#ECEEF2]"
                    >
                      Cancelar
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteDraft(true)}
                    className="inline-flex items-center gap-1 text-[12px] text-[#E5A780]/90 hover:text-[#E5A780]"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    Eliminar borrador
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setConfirmDeleteDraft(false);
                    setActiveChapter(null);
                  }}
                  className="text-[12px] text-[#8F98AB] hover:text-[#ECEEF2]"
                >
                  Cerrar inspector
                </button>
              </div>
            </div>

            {/* 6-Metric Extraction Statistics Strip */}
            <div className="border-b border-white/[0.08] bg-[#111419] px-5 py-3">
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
                <div className="rounded border border-white/[0.06] bg-[#15181E] px-3 py-2">
                  <p className="text-[11px] text-[#7C8699]">Páginas procesadas</p>
                  <p className="mt-0.5 font-mono text-[16px] font-semibold tabular-nums text-[#ECEEF2]">
                    {activeStats.pagesProcessed}
                  </p>
                </div>
                <div className="rounded border border-white/[0.06] bg-[#15181E] px-3 py-2">
                  <p className="text-[11px] text-[#7C8699]">Bloques de texto</p>
                  <p className="mt-0.5 font-mono text-[16px] font-semibold tabular-nums text-[#ECEEF2]">
                    {activeStats.textBlocks}
                  </p>
                </div>
                <div className="rounded border border-white/[0.06] bg-[#15181E] px-3 py-2">
                  <p className="text-[11px] text-[#7C8699]">Secuencias de jugadas</p>
                  <p className="mt-0.5 font-mono text-[16px] font-semibold tabular-nums text-[#D8B779]">
                    {activeStats.moveSequences}
                  </p>
                </div>
                <div className="rounded border border-white/[0.06] bg-[#15181E] px-3 py-2">
                  <p className="text-[11px] text-[#7C8699]">Variantes</p>
                  <p className="mt-0.5 font-mono text-[16px] font-semibold tabular-nums text-[#9EC6A5]">
                    {activeStats.variations}
                  </p>
                </div>
                <div className="rounded border border-white/[0.06] bg-[#15181E] px-3 py-2">
                  <p className="text-[11px] text-[#7C8699]">Diagramas</p>
                  <p className="mt-0.5 font-mono text-[16px] font-semibold tabular-nums text-[#8BB0E0]">
                    {activeStats.diagrams}
                  </p>
                </div>
                <div
                  className={`rounded border px-3 py-2 ${
                    activeStats.ambiguousFragments > 0
                      ? 'border-[#D98C5F]/40 bg-[#D98C5F]/[0.08]'
                      : 'border-white/[0.06] bg-[#15181E]'
                  }`}
                >
                  <p
                    className={`text-[11px] ${
                      activeStats.ambiguousFragments > 0 ? 'text-[#E8B28F]' : 'text-[#7C8699]'
                    }`}
                  >
                    Ambiguos / pendientes
                  </p>
                  <p
                    className={`mt-0.5 font-mono text-[16px] font-semibold tabular-nums ${
                      activeStats.ambiguousFragments > 0 ? 'text-[#E5A780]' : 'text-[#ECEEF2]'
                    }`}
                  >
                    {activeStats.ambiguousFragments}
                  </p>
                </div>
              </div>

              {(activeStats.ocrPendingPages > 0 || activeStats.pagesWithGlyphIssues > 0) && (
                <p className="mt-2.5 text-[11.5px] text-[#E5A780]">
                  {activeStats.ocrPendingPages > 0 &&
                    `${activeStats.ocrPendingPages} página(s) requieren OCR. `}
                  {activeStats.pagesWithGlyphIssues > 0 &&
                    `${activeStats.pagesWithGlyphIssues} página(s) presentan glifos sin decodificar o fuentes figurativas (conservados sin sustituir).`}
                </p>
              )}
            </div>

            {/* STAGE 1: Page-by-Page Extraction Review BEFORE PGN */}
            {stage === 'extraction' && currentReviewPage && (
              <div className="space-y-0">
                {/* Page Navigation & Dual Numbering Controls */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] bg-[#13161C] px-5 py-2.5">
                  <div className="flex items-center gap-1.5 text-[12px]">
                    <button
                      type="button"
                      disabled={reviewPageIdx <= 0}
                      onClick={() => setReviewPageIdx((i) => Math.max(0, i - 1))}
                      className="rounded border border-white/[0.08] p-1 text-[#9BA3B4] hover:bg-white/[0.06] disabled:opacity-35"
                      title="Página anterior"
                    >
                      <ChevronLeft className="h-4 w-4" />
                    </button>
                    <span className="font-mono tabular-nums text-[#ECEEF2]">
                      {formatDualPageLabel(
                        currentReviewPage.pdfPageNumber ?? currentReviewPage.pageNumber,
                        currentReviewPage.printedPageNumber
                      )}
                    </span>
                    <span className="font-mono text-[11px] tabular-nums text-[#6E778A]">
                      ({reviewPageIdx + 1}/{activeChapter.pages.length})
                    </span>
                    <button
                      type="button"
                      disabled={reviewPageIdx >= activeChapter.pages.length - 1}
                      onClick={() =>
                        setReviewPageIdx((i) =>
                          Math.min(activeChapter.pages.length - 1, i + 1)
                        )
                      }
                      className="rounded border border-white/[0.08] p-1 text-[#9BA3B4] hover:bg-white/[0.06] disabled:opacity-35"
                      title="Página siguiente"
                    >
                      <ChevronRight className="h-4 w-4" />
                    </button>
                  </div>

                  {/* Manual printed book page input */}
                  <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                    <label
                      htmlFor="printed-page-input"
                      className="text-[#8F98AB]"
                    >
                      Página impresa del libro:
                    </label>
                    <input
                      id="printed-page-input"
                      type="text"
                      value={printedPageInput}
                      onChange={(e) => setPrintedPageInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') handleSaveCurrentPrintedPage(printedPageInput);
                      }}
                      placeholder="Ej: 12 o xii"
                      className="w-20 rounded border border-white/[0.12] bg-[#0F1115] px-2 py-1 font-mono text-[11.5px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => handleSaveCurrentPrintedPage(printedPageInput)}
                      className="rounded border border-white/[0.12] bg-[#1D212A] px-2 py-1 text-[11.5px] text-[#DFE3EC] hover:border-[#C9A462]/50"
                    >
                      Guardar
                    </button>
                    <button
                      type="button"
                      disabled={!Number.isFinite(Number.parseInt(printedPageInput.trim(), 10))}
                      onClick={handleApplyPrintedPageOffset}
                      title="Numerar consecutivamente todas las páginas del capítulo tomando esta como referencia"
                      className="rounded border border-white/[0.12] bg-[#1D212A] px-2 py-1 text-[11.5px] text-[#C8D0DF] hover:border-[#C9A462]/50 disabled:opacity-40"
                    >
                      Aplicar secuencia
                    </button>
                  </div>
                </div>

                {/* Side-by-Side Comparison: Original Page vs Typed Blocks */}
                <div className="grid gap-0 lg:grid-cols-2">
                  {/* Left: Original PDF / EPUB Page */}
                  <div className="flex min-h-[540px] flex-col border-b border-white/[0.08] lg:border-b-0 lg:border-r">
                    <div className="flex items-center justify-between gap-2 border-b border-white/[0.08] px-4 py-2">
                      <span className="text-[12px] font-medium text-[#C8D0DF]">
                        Página original · PDF p.{' '}
                        {currentReviewPage.pdfPageNumber ?? currentReviewPage.pageNumber}
                      </span>
                      {activePdfBuffer &&
                        (activeChapter.sourceFormat === 'pdf_text' ||
                          activeChapter.sourceFormat === 'pdf_scanned') && (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                setPdfZoom((z) => Math.max(0.6, +(z - 0.15).toFixed(2)))
                              }
                              className="rounded border border-white/[0.1] bg-[#161920] p-1 text-[#9BA3B4] hover:text-[#ECEEF2]"
                              title="Reducir zoom"
                            >
                              <ZoomOut className="h-3.5 w-3.5" />
                            </button>
                            <span className="font-mono text-[11px] tabular-nums text-[#7C8699]">
                              {Math.round(pdfZoom * 100)}%
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                setPdfZoom((z) => Math.min(2.0, +(z + 0.15).toFixed(2)))
                              }
                              className="rounded border border-white/[0.1] bg-[#161920] p-1 text-[#9BA3B4] hover:text-[#ECEEF2]"
                              title="Aumentar zoom"
                            >
                              <ZoomIn className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        )}
                    </div>

                    <div className="study-scroll max-h-[600px] flex-1 overflow-auto bg-[#0F1115] p-4">
                      {currentReviewPage.needsOcr && (
                        <div className="mb-3 rounded-md border border-[#D98C5F]/35 bg-[#D98C5F]/[0.08] p-3 text-[12px] text-[#E8B28F]">
                          Esta página no contiene suficiente texto seleccionable y se marcó como pendiente de OCR.
                        </div>
                      )}

                      {activePdfBuffer &&
                      (activeChapter.sourceFormat === 'pdf_text' ||
                        activeChapter.sourceFormat === 'pdf_scanned') ? (
                        <div className="overflow-auto rounded border border-white/[0.1] bg-white p-1">
                          {isRenderingPdf && (
                            <p className="p-4 text-center text-[12px] text-[#555]">
                              Renderizando página original...
                            </p>
                          )}
                          <canvas ref={canvasRef} className="mx-auto block max-w-full" />
                        </div>
                      ) : (
                        <>
                          {currentReviewPage.embeddedImages &&
                            currentReviewPage.embeddedImages.length > 0 && (
                              <div className="mb-3 grid gap-3 sm:grid-cols-2">
                                {currentReviewPage.embeddedImages.map((img) => (
                                  <figure
                                    key={img.id}
                                    className="rounded border border-white/[0.08] bg-[#15181E] p-2"
                                  >
                                    <img
                                      src={img.dataUrl}
                                      alt={img.alt}
                                      referrerPolicy="no-referrer"
                                      className="mx-auto max-h-48 rounded object-contain"
                                    />
                                    <figcaption className="mt-1.5 text-center text-[11px] text-[#8F98AB]">
                                      {img.alt}
                                    </figcaption>
                                  </figure>
                                ))}
                              </div>
                            )}
                          <p className="mb-2 text-[11.5px] text-[#7C8699]">
                            {activeChapter.sourceFormat === 'pdf_text' ||
                            activeChapter.sourceFormat === 'pdf_scanned'
                              ? 'Texto bruto extraído (el PDF binario no se almacena entre sesiones; vuelve a cargar el archivo para ver la imagen original).'
                              : 'Texto original de referencia:'}
                          </p>
                          <pre className="whitespace-pre-wrap rounded-md border border-white/[0.08] bg-[#15181E] p-4 font-serif text-[14px] leading-[1.7] text-[#DFE3EC]">
                            {currentReviewPage.rawText || '(Página sin texto seleccionable)'}
                          </pre>
                        </>
                      )}

                      {/* Optional Font Inventory Disclosure */}
                      {currentReviewPage.fontInventory &&
                        currentReviewPage.fontInventory.length > 0 && (
                          <div className="mt-4 rounded border border-white/[0.08] bg-[#15181E]">
                            <button
                              type="button"
                              onClick={() => setShowFontInventory((v) => !v)}
                              className="flex w-full items-center justify-between px-3 py-2 text-left text-[11.5px] text-[#9BA3B4] hover:text-[#ECEEF2]"
                            >
                              <span>
                                Fuentes detectadas en esta página (
                                {currentReviewPage.fontInventory.length})
                              </span>
                              <ChevronDown
                                className={`h-3.5 w-3.5 transition-transform ${
                                  showFontInventory ? 'rotate-180' : ''
                                }`}
                              />
                            </button>
                            {showFontInventory && (
                              <div className="border-t border-white/[0.06] px-3 py-2">
                                <ul className="space-y-1 text-[11px]">
                                  {currentReviewPage.fontInventory.map((f) => (
                                    <li
                                      key={f.fontName}
                                      className="flex flex-wrap items-center justify-between gap-2 font-mono"
                                    >
                                      <span className="text-[#C8D0DF]">
                                        {f.fontFamily || f.fontName}
                                        {f.fontFamily && f.fontFamily !== f.fontName && (
                                          <span className="text-[#6E778A]"> ({f.fontName})</span>
                                        )}
                                      </span>
                                      <span className="flex items-center gap-2">
                                        {f.isFigurine && (
                                          <span className="text-[#D8B779]">Figurativa</span>
                                        )}
                                        {f.hasInvalidGlyphs && (
                                          <span className="text-[#E5A780]">Glifos inválidos</span>
                                        )}
                                        <span className="tabular-nums text-[#6E778A]">
                                          ×{f.count}
                                        </span>
                                      </span>
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}
                          </div>
                        )}
                    </div>
                  </div>

                  {/* Right: Extracted Typed Blocks / Raw PDF Diagnostics */}
                  <div className="flex min-h-[540px] flex-col">
                    <div className="space-y-2 border-b border-white/[0.08] px-4 py-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1 rounded border border-white/[0.08] bg-[#0F1115] p-0.5">
                          <button
                            type="button"
                            onClick={() => setRightPaneTab('blocks')}
                            className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                              rightPaneTab === 'blocks'
                                ? 'bg-[#20242E] text-[#ECEEF2]'
                                : 'text-[#7C8699] hover:text-[#C8D0DF]'
                            }`}
                          >
                            <ListOrdered className="h-3.5 w-3.5 text-[#C9A462]" />
                            Bloques tipados ({filteredPageSegments.length}/
                            {currentReviewPage.segments.length})
                          </button>
                          <button
                            type="button"
                            onClick={() => setRightPaneTab('diagnostics')}
                            className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                              rightPaneTab === 'diagnostics'
                                ? 'bg-[#20242E] text-[#ECEEF2]'
                                : 'text-[#7C8699] hover:text-[#C8D0DF]'
                            }`}
                          >
                            <FileText className="h-3.5 w-3.5 text-[#8BB0E0]" />
                            Diagnóstico PDF ({currentReviewPage.rawItems?.length ?? 0})
                          </button>
                        </div>
                        <span className="text-[11px] text-[#7C8699]">
                          {rightPaneTab === 'blocks'
                            ? 'Puedes reclasificar sin alterar el texto'
                            : 'Elementos originales de pdfjs-dist'}
                        </span>
                      </div>

                      {rightPaneTab === 'blocks' ? (
                        <div className="flex flex-wrap items-center gap-1">
                          {SEGMENT_FILTER_ORDER.map((filterKey) => {
                            const count = pageSegmentCounts[filterKey];
                            if (filterKey !== 'all' && count === 0) return null;
                            const label =
                              filterKey === 'all' ? 'Todos' : SEGMENT_META[filterKey].shortLabel;
                            const active = segmentFilter === filterKey;
                            return (
                              <button
                                key={filterKey}
                                type="button"
                                onClick={() => setSegmentFilter(filterKey)}
                                className={`whitespace-nowrap rounded border px-2 py-0.5 text-[11px] transition-colors ${
                                  active
                                    ? 'border-[#C9A462]/55 bg-[#C9A462]/15 text-[#F4EBD7]'
                                    : filterKey === 'ambiguous' && count > 0
                                      ? 'border-[#D98C5F]/35 bg-[#D98C5F]/[0.07] text-[#E5A780] hover:border-[#D98C5F]/60'
                                      : 'border-white/[0.08] bg-[#111419] text-[#9BA3B4] hover:text-[#ECEEF2]'
                                }`}
                              >
                                {label} <span className="font-mono tabular-nums">({count})</span>
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            type="text"
                            value={diagSearch}
                            onChange={(e) => setDiagSearch(e.target.value)}
                            placeholder="Buscar en elementos originales (ej: 2.g3, g3, U+FFFD, fuente)..."
                            className="min-w-[220px] flex-1 rounded border border-white/[0.12] bg-[#0F1115] px-2.5 py-1 font-mono text-[11.5px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                          />
                          {diagSearch && (
                            <button
                              type="button"
                              onClick={() => setDiagSearch('')}
                              className="text-[11px] text-[#9BA3B4] hover:text-[#ECEEF2]"
                            >
                              Limpiar
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    {rightPaneTab === 'blocks' ? (
                      <div className="study-scroll max-h-[600px] flex-1 space-y-2.5 overflow-auto bg-[#0F1115] p-4">
                        {filteredPageSegments.length === 0 ? (
                          <p className="py-8 text-center text-[12.5px] text-[#7C8699]">
                            No hay bloques de este tipo en la página actual.
                          </p>
                        ) : (
                          filteredPageSegments.map((seg) => {
                            const meta = SEGMENT_META[seg.kind];
                            const displayLabel =
                              seg.kind === 'heading' && seg.isRunningHeader
                                ? 'Encabezado corrido'
                                : meta.label;
                            return (
                              <div
                                key={seg.id}
                                className={`rounded-md border p-3 ${meta.cardClass}`}
                              >
                                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className={`font-semibold ${meta.textClass}`}>
                                      {displayLabel}
                                    </span>
                                    {seg.nestingDepth && seg.nestingDepth > 1 && (
                                      <span className="font-mono text-[#7C8699]">
                                        niv. {seg.nestingDepth}
                                      </span>
                                    )}
                                    {seg.hasFigurineFont && (
                                      <span className="text-[#D8B779]">fuente figurativa</span>
                                    )}
                                  </div>
                                  <div className="flex items-center gap-2">
                                    <span className="font-mono tabular-nums text-[#6E778A]">
                                      {formatDualPageLabel(
                                        seg.pdfPageNumber ?? seg.pageNumber,
                                        seg.printedPageNumber
                                      )}{' '}
                                      · #{seg.orderIndex + 1}
                                    </span>
                                    <select
                                      aria-label={`Reclasificar bloque ${seg.orderIndex + 1}`}
                                      value={seg.kind}
                                      onChange={(e) =>
                                        handleUpdateSegmentKind(
                                          seg.id,
                                          e.target.value as ExtractedSegmentKind
                                        )
                                      }
                                      className="rounded border border-white/[0.12] bg-[#0F1115] px-1.5 py-0.5 text-[10.5px] text-[#C8D0DF] focus:border-[#C9A462]/60 focus:outline-none"
                                    >
                                      <option value="heading">Encabezado</option>
                                      <option value="explanatory_text">Texto explicativo</option>
                                      <option value="move_sequence">Secuencia de jugadas</option>
                                      <option value="variation">Variante</option>
                                      <option value="diagram">Diagrama</option>
                                      <option value="caption">Pie de imagen</option>
                                      <option value="ambiguous">Ambiguo</option>
                                    </select>
                                  </div>
                                </div>

                                {seg.imageDataUrl && (
                                  <img
                                    src={seg.imageDataUrl}
                                    alt={seg.rawText}
                                    referrerPolicy="no-referrer"
                                    className="mb-2 max-h-40 rounded border border-white/[0.08]"
                                  />
                                )}

                                <p
                                  className={`whitespace-pre-wrap break-words text-[13px] leading-relaxed ${
                                    meta.mono
                                      ? 'font-mono text-[#ECEEF2]'
                                      : 'font-serif text-[#DFE3EC]'
                                  }`}
                                >
                                  {seg.rawText}
                                </p>

                                {seg.unresolvedGlyphs && seg.unresolvedGlyphs.length > 0 && (
                                  <p className="mt-1.5 font-mono text-[11px] text-[#E5A780]">
                                    Glifos sin resolver: {seg.unresolvedGlyphs.join(' · ')}
                                  </p>
                                )}

                                {seg.reason && (
                                  <p className="mt-1 text-[11.5px] text-[#C8B2A4]">{seg.reason}</p>
                                )}

                                {seg.fenCandidate && (
                                  <p className="mt-1 font-mono text-[11px] text-[#8BB0E0]">
                                    FEN: {seg.fenCandidate}
                                  </p>
                                )}

                                {(seg.sourceBounds || (seg.fontNames && seg.fontNames.length > 0)) && (
                                  <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10.5px] text-[#6E778A]">
                                    {seg.sourceBounds && (
                                      <span className="tabular-nums">
                                        X[{seg.sourceBounds.xMin}–{seg.sourceBounds.xMax}] · Y[
                                        {seg.sourceBounds.yMin}–{seg.sourceBounds.yMax}]
                                      </span>
                                    )}
                                    {seg.sourceLineIndices && seg.sourceLineIndices.length > 0 && (
                                      <span className="tabular-nums">
                                        · L{seg.sourceLineIndices.join(', L')}
                                      </span>
                                    )}
                                    {seg.sourceItemIndices && seg.sourceItemIndices.length > 0 && (
                                      <span className="tabular-nums">
                                        · {seg.sourceItemIndices.length} elem.
                                      </span>
                                    )}
                                    {seg.fontNames && seg.fontNames.length > 0 && (
                                      <span className="truncate">
                                        · {seg.fontNames.join(', ')}
                                      </span>
                                    )}
                                  </p>
                                )}
                              </div>
                            );
                          })
                        )}
                      </div>
                    ) : (
                      <div className="study-scroll max-h-[600px] flex-1 space-y-4 overflow-auto bg-[#0F1115] p-4">
                        {!currentReviewPage.rawItems ? (
                          <p className="py-8 text-center text-[12.5px] text-[#7C8699]">
                            Esta página no tiene diagnóstico de elementos individuales de pdfjs-dist (por ejemplo, es una muestra manual, un EPUB o un capítulo guardado antes de esta actualización). Vuelve a cargar el PDF para registrar los elementos originales.
                          </p>
                        ) : (
                          <>
                            {currentReviewPage.extractionAudit && (
                              <div className="space-y-2">
                                <div className="grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-3">
                                  <div className="rounded border border-white/[0.08] bg-[#15181E] px-2.5 py-1.5">
                                    <span className="text-[#7C8699]">Elementos pdfjs</span>
                                    <p className="font-mono text-[13px] font-semibold tabular-nums text-[#ECEEF2]">
                                      {currentReviewPage.extractionAudit.rawItemCount}
                                    </p>
                                  </div>
                                  <div className="rounded border border-white/[0.08] bg-[#15181E] px-2.5 py-1.5">
                                    <span className="text-[#7C8699]">Con texto</span>
                                    <p className="font-mono text-[13px] font-semibold tabular-nums text-[#ECEEF2]">
                                      {currentReviewPage.extractionAudit.nonEmptyItemCount}
                                    </p>
                                  </div>
                                  <div className="rounded border border-white/[0.08] bg-[#15181E] px-2.5 py-1.5">
                                    <span className="text-[#7C8699]">Líneas reconstr.</span>
                                    <p className="font-mono text-[13px] font-semibold tabular-nums text-[#D8B779]">
                                      {currentReviewPage.extractionAudit.reconstructedLineCount}
                                    </p>
                                  </div>
                                  <div className="rounded border border-white/[0.08] bg-[#15181E] px-2.5 py-1.5">
                                    <span className="text-[#7C8699]">Espacios / vacíos</span>
                                    <p className="font-mono text-[13px] font-semibold tabular-nums text-[#9BA3B4]">
                                      {currentReviewPage.extractionAudit.whitespaceOnlyItemCount} /{' '}
                                      {currentReviewPage.extractionAudit.emptyItemCount}
                                    </p>
                                  </div>
                                  <div className="rounded border border-white/[0.08] bg-[#15181E] px-2.5 py-1.5">
                                    <span className="text-[#7C8699]">Marcadores margen</span>
                                    <p className="font-mono text-[13px] font-semibold tabular-nums text-[#8BB0E0]">
                                      {currentReviewPage.extractionAudit.marginMarkerCount}
                                    </p>
                                  </div>
                                  <div
                                    className={`rounded border px-2.5 py-1.5 ${
                                      currentReviewPage.extractionAudit.recoveredBlocksCount > 0 ||
                                      currentReviewPage.extractionAudit.missingTokens.length > 0
                                        ? 'border-[#D98C5F]/40 bg-[#D98C5F]/[0.08]'
                                        : 'border-white/[0.08] bg-[#15181E]'
                                    }`}
                                  >
                                    <span className="text-[#7C8699]">Recuperados / ausentes</span>
                                    <p
                                      className={`font-mono text-[13px] font-semibold tabular-nums ${
                                        currentReviewPage.extractionAudit.recoveredBlocksCount > 0 ||
                                        currentReviewPage.extractionAudit.missingTokens.length > 0
                                          ? 'text-[#E5A780]'
                                          : 'text-[#8ED0AC]'
                                      }`}
                                    >
                                      {currentReviewPage.extractionAudit.recoveredBlocksCount} /{' '}
                                      {currentReviewPage.extractionAudit.missingTokens.length}
                                    </p>
                                  </div>
                                </div>

                                {currentReviewPage.extractionAudit.pageHasTextBelowOcrThreshold && (
                                  <p className="rounded border border-[#D98C5F]/35 bg-[#D98C5F]/[0.08] px-3 py-2 text-[11.5px] text-[#E8B28F]">
                                    Esta página tiene menos de{' '}
                                    {currentReviewPage.extractionAudit.ocrThreshold} caracteres no vacíos, pero sus elementos extraídos se han conservado íntegros.
                                  </p>
                                )}

                                {currentReviewPage.extractionAudit.marginMarkers.length > 0 && (
                                  <div className="rounded border border-white/[0.08] bg-[#15181E] px-3 py-2 text-[11px] text-[#9BA3B4]">
                                    <span className="font-semibold text-[#8BB0E0]">
                                      Marcadores de margen registrados:{' '}
                                    </span>
                                    {currentReviewPage.extractionAudit.marginMarkers
                                      .map((m) => `"${m.text}" (Y=${m.y}, X=${m.xMin})`)
                                      .join(' · ')}
                                  </div>
                                )}
                              </div>
                            )}

                            {/* Raw pdfjs-dist items table */}
                            <div className="overflow-x-auto rounded border border-white/[0.08] bg-[#15181E]">
                              <table className="w-full min-w-[640px] border-collapse text-left font-mono text-[10.5px]">
                                <thead>
                                  <tr className="border-b border-white/[0.08] text-[#7C8699]">
                                    <th className="px-2 py-1.5 font-medium">#</th>
                                    <th className="px-2 py-1.5 font-medium">Texto literal</th>
                                    <th className="px-2 py-1.5 font-medium">Códigos hex</th>
                                    <th className="px-2 py-1.5 font-medium">Fuente</th>
                                    <th className="px-2 py-1.5 font-medium">X / Y</th>
                                    <th className="px-2 py-1.5 font-medium">Línea</th>
                                    <th className="px-2 py-1.5 font-medium">Estado</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-white/[0.05]">
                                  {filteredRawItems.length === 0 ? (
                                    <tr>
                                      <td
                                        colSpan={7}
                                        className="px-3 py-4 text-center font-sans text-[12px] text-[#7C8699]"
                                      >
                                        Ningún elemento original coincide con «{diagSearch}». Si la jugada no aparece aquí, pdfjs-dist no la devolvió en la capa de texto de esta página (p. ej. puede estar vectorizada o incrustada en una imagen).
                                      </td>
                                    </tr>
                                  ) : (
                                    filteredRawItems.map((it) => {
                                      const statusText =
                                        it.status === 'kept'
                                          ? 'Conservado'
                                          : it.status === 'margin_marker'
                                            ? 'Margen'
                                            : it.status === 'recovered'
                                              ? 'Recuperado'
                                              : it.status === 'whitespace'
                                                ? 'Espacio'
                                                : 'Vacío';
                                      const statusColor =
                                        it.status === 'recovered' || it.hasInvalidGlyph
                                          ? 'text-[#E5A780]'
                                          : it.status === 'margin_marker'
                                            ? 'text-[#8BB0E0]'
                                            : it.status === 'kept'
                                              ? 'text-[#8ED0AC]'
                                              : 'text-[#6E778A]';
                                      return (
                                        <tr key={it.index} className="hover:bg-white/[0.025]">
                                          <td className="px-2 py-1 tabular-nums text-[#6E778A]">
                                            {it.index}
                                          </td>
                                          <td className="px-2 py-1 whitespace-pre text-[#ECEEF2]">
                                            {it.str === ''
                                              ? '∅'
                                              : it.str.replace(/ /g, '·')}
                                          </td>
                                          <td className="max-w-[140px] truncate px-2 py-1 text-[#8F98AB]">
                                            {it.charCodesHex.join(' ')}
                                          </td>
                                          <td className="max-w-[120px] truncate px-2 py-1 text-[#9BA3B4]">
                                            {it.fontName}
                                            {it.isFigurineFont && (
                                              <span className="ml-1 text-[#D8B779]">[fig]</span>
                                            )}
                                          </td>
                                          <td className="whitespace-nowrap px-2 py-1 tabular-nums text-[#8F98AB]">
                                            {it.x} / {it.y}
                                          </td>
                                          <td className="px-2 py-1 tabular-nums text-[#9BA3B4]">
                                            {it.lineIndex !== null ? `L${it.lineIndex}` : '—'}
                                          </td>
                                          <td className={`whitespace-nowrap px-2 py-1 ${statusColor}`}>
                                            {statusText}
                                          </td>
                                        </tr>
                                      );
                                    })
                                  )}
                                </tbody>
                              </table>
                            </div>

                            {/* Reconstructed lines comparison */}
                            {currentReviewPage.reconstructedLines &&
                              currentReviewPage.reconstructedLines.length > 0 && (
                                <div className="space-y-1.5">
                                  <h5 className="text-[11.5px] font-medium text-[#C8D0DF]">
                                    Líneas reconstruidas (
                                    {currentReviewPage.reconstructedLines.length})
                                  </h5>
                                  <div className="space-y-1 rounded border border-white/[0.08] bg-[#15181E] p-2.5 font-mono text-[11px]">
                                    {currentReviewPage.reconstructedLines.map((rl) => (
                                      <div
                                        key={rl.lineIndex}
                                        className="border-b border-white/[0.04] pb-1 last:border-b-0 last:pb-0"
                                      >
                                        <div className="flex flex-wrap items-center gap-x-2 text-[10px] text-[#6E778A]">
                                          <span className="font-semibold text-[#D8B779]">
                                            L{rl.lineIndex}
                                          </span>
                                          <span className="tabular-nums">
                                            Y={rl.y} [{rl.yMin}–{rl.yMax}] · X[{rl.xMin}–{rl.xMax}]
                                          </span>
                                          <span className="tabular-nums">
                                            · elem: [{rl.sourceItemIndices.slice(0, 8).join(',')}
                                            {rl.sourceItemIndices.length > 8 ? '…' : ''}]
                                          </span>
                                          {rl.isInTopMargin && (
                                            <span className="text-[#8BB0E0]">margen sup.</span>
                                          )}
                                          {rl.isInBottomMargin && (
                                            <span className="text-[#8BB0E0]">margen inf.</span>
                                          )}
                                        </div>
                                        <p className="mt-0.5 whitespace-pre-wrap break-words text-[#ECEEF2]">
                                          {rl.text}
                                        </p>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* Stage 1 Footer CTA */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.08] bg-[#13161C] px-5 py-3.5">
                  <p className="max-w-2xl text-[12px] text-[#8F98AB]">
                    Al generar el borrador PGN solo se incluyen bloques clasificados como{' '}
                    <span className="text-[#D8B779]">Secuencia de jugadas</span> y{' '}
                    <span className="text-[#9EC6A5]">Variante</span>. Los encabezados, el texto explicativo general, los diagramas y los pies quedan fuera de los comentarios PGN, y los fragmentos ambiguos no se interpretan.
                  </p>
                  <button
                    type="button"
                    onClick={handleGeneratePgnDraft}
                    className="inline-flex items-center gap-2 whitespace-nowrap rounded-md bg-[#C9A462] px-4 py-2 text-[12.5px] font-semibold text-[#111317] transition-colors hover:bg-[#D8B779]"
                  >
                    <span>Generar borrador PGN</span>
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}

            {/* STAGE 2: PGN Draft & Strict Validation */}
            {stage === 'pgn' && (
              <div className="space-y-4 p-5 lg:p-6">
                {hasExtractionBlockers && (
                  <div className="flex items-start gap-2.5 rounded-md border border-[#D98C5F]/40 bg-[#D98C5F]/[0.08] px-4 py-3 text-[12.5px] text-[#E8B28F]">
                    <AlertTriangle
                      className="mt-0.5 h-4 w-4 shrink-0 text-[#D98C5F]"
                      aria-hidden="true"
                    />
                    <div>
                      <p className="font-semibold">
                        No se puede generar un PGN definitivo todavía
                      </p>
                      <p className="mt-0.5 text-[12px] opacity-90">
                        Hay{' '}
                        <span className="font-mono tabular-nums">
                          {activeStats.ambiguousFragments}
                        </span>{' '}
                        fragmento(s) ambiguo(s) y{' '}
                        <span className="font-mono tabular-nums">
                          {activeStats.ocrPendingPages}
                        </span>{' '}
                        página(s) OCR pendientes. El borrador inferior omite dichos fragmentos y no incluye texto explicativo general en los comentarios para evitar corromper partidas.
                      </p>
                    </div>
                  </div>
                )}

                {activeChapter.extractionMethod === 'vision' && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#C9A462]/30 bg-[#C9A462]/[0.06] px-4 py-2.5 text-[12px] text-[#E8D2A7]">
                    <div className="flex items-center gap-2">
                      <Eye className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span>
                        Origen: Visión a partir de imágenes de página (escala 1.4, JPEG 0.75, texto OCR del PDF ignorado). Revisa las jugadas y comentarios antes de incorporar.
                      </span>
                    </div>
                    {visionProgress && (
                      <span className="font-mono tabular-nums">
                        {visionProgress.completed}/{visionProgress.total}
                      </span>
                    )}
                  </div>
                )}

                {activeChapter.extractionMethod === 'vision' && visionBatchLogs.length > 0 && (
                  <div className="space-y-1 rounded-md border border-white/[0.08] bg-[#0F1115] px-4 py-2.5 font-mono text-[11px] text-[#B8C0D0]">
                    {visionBatchLogs.map((log, idx) => (
                      <div
                        key={`pgn-${log.batchNumber}-${idx}`}
                        className={log.error ? 'text-[#E8B28F]' : 'text-[#A9D1B3]'}
                      >
                        {log.message}
                      </div>
                    ))}
                  </div>
                )}

                {activeChapter.extractionMethod === 'vision' && visionError && (
                  <div
                    className="flex items-start gap-2 rounded-md border border-[#D98C5F]/40 bg-[#D98C5F]/[0.08] px-4 py-2.5 text-[12px] text-[#E8B28F]"
                    role="alert"
                  >
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>{visionError}</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <FileCode2 className="h-4 w-4 text-[#C9A462]" aria-hidden="true" />
                    <h4 className="text-[13.5px] font-semibold text-[#ECEEF2]">
                      {activeChapter.extractionMethod === 'vision'
                        ? 'Borrador PGN transcrito con Visión'
                        : 'Borrador PGN generado únicamente con jugadas y variantes'}
                    </h4>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setStage('extraction')}
                      className="inline-flex items-center gap-1.5 rounded border border-white/[0.12] bg-[#1D212A] px-2.5 py-1 text-[11.5px] font-medium text-[#C8D0DF] hover:text-[#ECEEF2]"
                    >
                      <ArrowLeft className="h-3 w-3" aria-hidden="true" />
                      Volver a extracción
                    </button>
                    {activeChapter.extractionMethod === 'vision' ? (
                      activePdfBuffer && (
                        <button
                          type="button"
                          disabled={isTranscribingVision}
                          onClick={() =>
                            void handleTranscribeWithVision(
                              activeChapter.startPage,
                              activeChapter.endPage,
                              activeChapter
                            )
                          }
                          className="inline-flex items-center gap-1.5 rounded border border-[#C9A462]/40 bg-[#C9A462]/10 px-2.5 py-1 text-[11.5px] font-medium text-[#E8D2A7] hover:bg-[#C9A462]/20 disabled:opacity-45"
                        >
                          {isTranscribingVision ? (
                            <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                          ) : (
                            <Eye className="h-3 w-3" aria-hidden="true" />
                          )}
                          Releer con Visión
                        </button>
                      )
                    ) : (
                      <button
                        type="button"
                        onClick={handleGeneratePgnDraft}
                        className="rounded border border-white/[0.12] bg-[#1D212A] px-2.5 py-1 text-[11.5px] font-medium text-[#C8D0DF] hover:border-[#C9A462]/50"
                      >
                        Regenerar desde bloques
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={handleAutoCleanPgnDraft}
                      className="inline-flex items-center gap-1.5 rounded border border-[#C9A462]/40 bg-[#C9A462]/10 px-2.5 py-1 text-[11.5px] font-medium text-[#E8D2A7] hover:bg-[#C9A462]/20"
                    >
                      <Sparkles className="h-3 w-3" aria-hidden="true" />
                      Auto-limpiar PGN
                    </button>
                    <button
                      type="button"
                      onClick={handleRevalidateActiveChapter}
                      className="inline-flex items-center gap-1.5 rounded border border-white/[0.12] bg-[#1D212A] px-2.5 py-1 text-[11.5px] font-medium text-[#ECEEF2] hover:border-[#C9A462]/50 hover:bg-[#252A36]"
                    >
                      <RefreshCw className="h-3 w-3" aria-hidden="true" />
                      Revalidar PGN
                    </button>
                  </div>
                </div>

                {activePgnConversion && activePgnConversion.siblingChoices.length > 0 && (
                  <div className="space-y-2.5 rounded-md border border-[#C9A462]/30 bg-[#151821] p-3">
                    <div className="flex items-center gap-2">
                      <Layers className="h-4 w-4 text-[#C9A462]" aria-hidden="true" />
                      <h5 className="text-[12.5px] font-semibold text-[#ECEEF2]">
                        Elegir línea principal en variantes hermanas
                      </h5>
                    </div>
                    <p className="text-[11.5px] text-[#9BA3B4]">
                      No se asume que la primera variante sea la principal. Marca manualmente qué jugada encabeza cada bifurcación:
                    </p>
                    <div className="space-y-2">
                      {activePgnConversion.siblingChoices.map((choice) => (
                        <div
                          key={choice.choiceKey}
                          className="rounded border border-white/[0.08] bg-[#0F1115] p-2.5"
                        >
                          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                            <span className="font-medium text-[#DFE3EC]">
                              Jugada {choice.moveNumber}
                              {choice.turn === 'w' ? '. blancas' : '... negras'} · tras{' '}
                              <span className="font-mono text-[#C9A462]">
                                {choice.afterMoveLabel}
                              </span>
                            </span>
                            <span
                              className={
                                choice.selectedSan
                                  ? 'text-[#9ED8B9]'
                                  : 'text-[#E8B28F]'
                              }
                            >
                              {choice.selectedSan
                                ? `Principal: ${choice.moveNumber}${choice.turn === 'w' ? '.' : '...'}${choice.selectedSan}`
                                : 'Sin elegir'}
                            </span>
                          </div>
                          <div className="flex flex-wrap gap-2">
                            {choice.branches.map((branch) => {
                              const isSelected = choice.selectedSan === branch.san;
                              return (
                                <button
                                  key={branch.san}
                                  type="button"
                                  onClick={() =>
                                    handleSelectMainlineBranch(choice.choiceKey, branch.san)
                                  }
                                  className={`rounded border px-2.5 py-1.5 text-left text-[11.5px] transition-colors ${
                                    isSelected
                                      ? 'border-[#C9A462] bg-[#C9A462]/20 text-[#F5E6C8]'
                                      : 'border-white/[0.12] bg-[#1A1E27] text-[#C8D0DF] hover:border-[#C9A462]/60 hover:text-[#ECEEF2]'
                                  }`}
                                >
                                  <span className="font-mono font-semibold">
                                    {branch.label}
                                  </span>
                                  {isSelected && (
                                    <span className="ml-1.5 text-[10.5px] text-[#C9A462]">
                                      (principal)
                                    </span>
                                  )}
                                  <span className="mt-0.5 block font-mono text-[10.5px] text-[#8E96A8]">
                                    {branch.preview}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {activePgnConversion && activePgnConversion.pendingItems.length > 0 && (
                  <div className="rounded-md border border-[#D98C5F]/30 bg-[#D98C5F]/[0.06] p-3 text-[11.5px]">
                    <p className="font-semibold text-[#E8B28F]">
                      Pendiente de ubicar ({activePgnConversion.pendingItems.length})
                    </p>
                    <ul className="mt-1.5 space-y-1 font-mono text-[#DFE3EC]">
                      {activePgnConversion.pendingItems.map((item, idx) => (
                        <li key={`${idx}-${item.pdfPageNumber}`}>
                          <span className="text-[#9BA3B4]">PDF p. {item.pdfPageNumber}: </span>
                          <span>{item.rawText}</span>
                          <span className="ml-2 font-sans text-[#C8D0DF] opacity-80">
                            — {item.reason}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* Auto-clean summary notice */}
                {pgnCleanNotice && (
                  <div
                    role="status"
                    className={`flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-[12px] ${
                      pgnCleanNotice.changed
                        ? 'border-[#5FB88A]/35 bg-[#5FB88A]/10 text-[#9ED8B9]'
                        : 'border-white/[0.1] bg-[#161A22] text-[#C8D0DF]'
                    }`}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      {pgnCleanNotice.message}
                    </span>
                    <button
                      type="button"
                      onClick={() => setPgnCleanNotice(null)}
                      aria-label="Cerrar aviso"
                      className="rounded p-0.5 text-current opacity-70 hover:opacity-100"
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                )}

                {/* Real-time () and {} syntax balance indicator */}
                <div
                  className={`flex flex-col gap-1.5 rounded-md border px-3 py-2 text-[11.5px] ${
                    !pgnSyntax.isBalanced
                      ? 'border-[#E06C75]/45 bg-[#E06C75]/10 text-[#F29AA1]'
                      : pgnSyntax.issues.length > 0
                        ? 'border-[#E6C26B]/35 bg-[#E6C26B]/[0.08] text-[#F3D891]'
                        : 'border-[#5FB88A]/25 bg-[#5FB88A]/[0.07] text-[#9ED8B9]'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-medium">
                      {pgnSyntax.isBalanced && pgnSyntax.issues.length === 0 ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      ) : (
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      )}
                      {pgnSyntax.summary}
                    </span>
                    {pgnSyntax.issues.length > 0 && (
                      <span className="font-mono text-[10.5px] opacity-80">
                        {pgnSyntax.issues.length}{' '}
                        {pgnSyntax.issues.length === 1 ? 'incidencia' : 'incidencias'}
                      </span>
                    )}
                  </div>
                  {pgnSyntax.issues.length > 0 && (
                    <ul className="space-y-1 border-t border-white/[0.08] pt-1.5 text-[11px]">
                      {pgnSyntax.issues.slice(0, 6).map((issue, idx) => (
                        <li
                          key={`${issue.kind}-${issue.line}-${idx}`}
                          className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5"
                        >
                          <span className="font-semibold">{issue.message}</span>
                          <span className="font-mono text-[10.5px] opacity-80">
                            (línea {issue.line})
                          </span>
                          {issue.snippet && (
                            <span className="truncate font-mono text-[10.5px] text-[#DFE3EC]/85">
                              «{issue.snippet}»
                            </span>
                          )}
                        </li>
                      ))}
                      {pgnSyntax.issues.length > 6 && (
                        <li className="text-[10.5px] opacity-80">
                          y {pgnSyntax.issues.length - 6} más…
                        </li>
                      )}
                    </ul>
                  )}
                </div>

                <textarea
                  value={pgnDraft}
                  onChange={(e) => setPgnDraft(e.target.value)}
                  rows={12}
                  spellCheck={false}
                  className="study-scroll w-full rounded-md border border-white/[0.12] bg-[#0F1115] p-3.5 font-mono text-[12px] leading-relaxed text-[#DFE3EC] focus:border-[#C9A462]/70 focus:outline-none"
                />

                <div>
                  <label
                    htmlFor="chapter-manual-notes"
                    className="mb-1 block text-[11.5px] text-[#9BA3B4]"
                  >
                    Notas de revisión manual (separadas del PGN)
                  </label>
                  <textarea
                    id="chapter-manual-notes"
                    value={manualNotes}
                    onChange={(e) => setManualNotes(e.target.value)}
                    rows={2}
                    placeholder="Anota dudas sobre fuentes figurativas, diagramas o discrepancias con el libro impreso..."
                    className="w-full rounded-md border border-white/[0.1] bg-[#0F1115] px-3 py-2 text-[12px] text-[#DFE3EC] focus:border-[#C9A462]/60 focus:outline-none"
                  />
                </div>

                {/* Strict Validation Report */}
                {activeChapter.validationReport && (
                  <div className="space-y-3">
                    <div
                      className={`flex items-start gap-2.5 rounded-md border px-3 py-2.5 text-[12.5px] ${
                        activeChapter.validationReport.needsReview
                          ? 'border-[#D98C5F]/35 bg-[#D98C5F]/[0.08] text-[#E8B28F]'
                          : 'border-[#5FB88A]/30 bg-[#5FB88A]/[0.07] text-[#9ED8B9]'
                      }`}
                    >
                      {activeChapter.validationReport.needsReview ? (
                        <AlertTriangle
                          className="mt-0.5 h-4 w-4 shrink-0 text-[#D98C5F]"
                          aria-hidden="true"
                        />
                      ) : (
                        <CheckCircle2
                          className="mt-0.5 h-4 w-4 shrink-0 text-[#5FB88A]"
                          aria-hidden="true"
                        />
                      )}
                      <div>
                        <p className="font-semibold">
                          {activeChapter.validationReport.needsReview
                            ? 'Pendiente de revisión'
                            : 'Capítulo verificado'}
                        </p>
                        <p className="mt-0.5 text-[11.5px] opacity-90">
                          {activeChapter.validationReport.needsReview
                            ? 'No se marca como verificado mientras queden fragmentos ambiguos, páginas OCR pendientes, jugadas ilegales o advertencias.'
                            : 'Las jugadas, variantes y etiquetas de procedencia superaron la validación sin incidencias.'}
                        </p>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-x-6 gap-y-2 border-y border-white/[0.08] py-2.5 text-[12px] sm:grid-cols-3 lg:grid-cols-6">
                      <div className="flex justify-between">
                        <span className="text-[#7C8699]">Jugadas</span>
                        <span className="font-mono font-semibold tabular-nums text-[#ECEEF2]">
                          {activeChapter.validationReport.totalMoves}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[#7C8699]">Variantes</span>
                        <span className="font-mono font-semibold tabular-nums text-[#ECEEF2]">
                          {activeChapter.validationReport.totalVariations}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[#7C8699]">Etiquetas pág.</span>
                        <span className="font-mono font-semibold tabular-nums text-[#ECEEF2]">
                          {activeChapter.validationReport.commentsPreserved}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[#7C8699]">Ilegales</span>
                        <span
                          className={`font-mono font-semibold tabular-nums ${
                            activeChapter.validationReport.illegalMoves > 0
                              ? 'text-[#E5A780]'
                              : 'text-[#ECEEF2]'
                          }`}
                        >
                          {activeChapter.validationReport.illegalMoves}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[#7C8699]">Ambiguos</span>
                        <span
                          className={`font-mono font-semibold tabular-nums ${
                            activeStats.ambiguousFragments > 0
                              ? 'text-[#E5A780]'
                              : 'text-[#ECEEF2]'
                          }`}
                        >
                          {activeStats.ambiguousFragments}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[#7C8699]">OCR pend.</span>
                        <span
                          className={`font-mono font-semibold tabular-nums ${
                            activeStats.ocrPendingPages > 0
                              ? 'text-[#E5A780]'
                              : 'text-[#ECEEF2]'
                          }`}
                        >
                          {activeStats.ocrPendingPages}
                        </span>
                      </div>
                    </div>

                    {activeChapter.validationReport.issues.length > 0 && (
                      <ul className="study-scroll max-h-28 space-y-1 overflow-y-auto rounded border border-[#D98C5F]/25 bg-[#D98C5F]/[0.05] p-2.5 text-[11.5px] text-[#C8B2A4]">
                        {activeChapter.validationReport.issues.map((iss, i) => (
                          <li key={i}>
                            <span className="font-medium text-[#E5A780]">
                              [{iss.severity === 'error' ? 'Error' : 'Aviso'}]
                            </span>{' '}
                            {iss.message}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-end gap-2.5 pt-1">
                  <button
                    type="button"
                    onClick={handleRevalidateActiveChapter}
                    className="rounded-md border border-white/[0.12] bg-[#1D212A] px-3 py-2 text-[12.5px] font-medium text-[#ECEEF2] hover:bg-[#252A36]"
                  >
                    Guardar borrador
                  </button>
                  <button
                    type="button"
                    onClick={handleCommitToDatabase}
                    className="inline-flex items-center gap-2 rounded-md bg-[#C9A462] px-4 py-2 text-[12.5px] font-semibold text-[#111317] transition-colors hover:bg-[#D8B779]"
                  >
                    <span>
                      {activeChapter.validationReport?.needsReview
                        ? 'Incorporar para revisión'
                        : 'Incorporar a la base'}
                    </span>
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}
          </section>
        )}

        {/* Registered Chapters Grouped by Volume (Fixed Volumen 1 / 2 / 3) */}
        <section className="space-y-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h2 className="font-serif text-[20px] font-semibold text-[#ECEEF2]">
                Capítulos guardados por volumen ({chapters.length})
              </h2>
              <p className="mt-0.5 text-[12px] text-[#8F98AB]">
                {storageBackend === 'indexeddb'
                  ? 'Almacenamiento persistente activo en IndexedDB (conserva capítulos, comentarios y metadatos al recargar o cerrar el navegador).'
                  : 'Almacenamiento local de respaldo activo.'}
              </p>
            </div>
          </div>

          <div className="space-y-4">
            {volumeGroups.map((group) => {
              const verifiedCount = group.chapters.filter((c) => c.status === 'verified').length;
              const pendingCount = group.chapters.length - verifiedCount;
              const totalMoves = group.chapters.reduce((sum, c) => sum + (c.extractedMovesCount || 0), 0);

              return (
                <div
                  key={group.id}
                  className="overflow-hidden rounded-lg border border-white/[0.08] bg-[#15181E]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] bg-[#111419] px-4 py-3">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <span
                        className="font-serif text-[16px] font-semibold"
                        style={{ color: group.accentColor }}
                      >
                        {group.label}
                      </span>
                      <span className="text-[#4F5666]" aria-hidden="true">·</span>
                      <span className="text-[12.5px] text-[#B8C0CF]">{group.title}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-3 text-[11.5px] text-[#8F98AB]">
                      <span>
                        <span className="font-mono tabular-nums text-[#ECEEF2]">
                          {group.chapters.length}
                        </span>{' '}
                        capítulo(s)
                      </span>
                      {group.chapters.length > 0 && (
                        <>
                          <span className="text-[#8ED0AC]">
                            {verifiedCount} verificado(s)
                          </span>
                          {pendingCount > 0 && (
                            <span className="text-[#E5A780]">
                              {pendingCount} pendiente(s)
                            </span>
                          )}
                          <span>
                            <span className="font-mono tabular-nums text-[#C8D0DF]">
                              {totalMoves}
                            </span>{' '}
                            jugadas
                          </span>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => setSelectedBookId(group.id)}
                        className="rounded border border-white/[0.12] bg-[#1D212A] px-2.5 py-1 text-[11px] font-medium text-[#C8D0DF] hover:border-[#C9A462]/50 hover:text-[#ECEEF2]"
                      >
                        Importar en {group.label}
                      </button>
                    </div>
                  </div>

                  {group.chapters.length === 0 ? (
                    <p className="px-4 py-5 text-center text-[12.5px] text-[#7C8699]">
                      Sin capítulos guardados en {group.label} todavía.
                    </p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[880px] border-collapse text-left text-[12.5px]">
                        <thead>
                          <tr className="border-b border-white/[0.06] text-[#7C8699]">
                            <th className="px-4 py-2 font-medium">Capítulo</th>
                            <th className="px-3 py-2 font-medium">Origen</th>
                            <th className="px-3 py-2 font-medium">Páginas PDF / Libro</th>
                            <th className="px-3 py-2 text-right font-medium">Jugadas</th>
                            <th className="px-3 py-2 text-right font-medium">Diagramas</th>
                            <th className="px-3 py-2 font-medium">Estado</th>
                            <th className="px-4 py-2 text-right font-medium">Acciones</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/[0.06]">
                          {group.chapters.map((ch) => {
                            const st = CHAPTER_STATUS_LABELS[ch.status];
                            const printed = formatPrintedRange(ch.printedStartPage, ch.printedEndPage);
                            const isEditing = editingChapterId === ch.id && editDraft !== null;
                            const isConfirmingDelete = confirmDeleteChapterId === ch.id;

                            if (isEditing && editDraft) {
                              return (
                                <tr key={ch.id} className="bg-[#1A1E27]">
                                  <td colSpan={7} className="px-4 py-3">
                                    <div className="grid gap-3 sm:grid-cols-6">
                                      <div>
                                        <label className="mb-1 block text-[10.5px] text-[#8F98AB]">
                                          Volumen
                                        </label>
                                        <select
                                          value={editDraft.bookId}
                                          onChange={(e) =>
                                            setEditDraft({ ...editDraft, bookId: e.target.value })
                                          }
                                          className="w-full rounded border border-white/[0.14] bg-[#0F1115] px-2 py-1 text-[12px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                                        >
                                          {libraryBooks.map((b) => (
                                            <option key={b.id} value={b.id}>
                                              {b.volume || b.shortLabel}
                                            </option>
                                          ))}
                                        </select>
                                      </div>
                                      <div>
                                        <label className="mb-1 block text-[10.5px] text-[#8F98AB]">
                                          Nº / Parte
                                        </label>
                                        <input
                                          type="text"
                                          value={editDraft.number}
                                          onChange={(e) =>
                                            setEditDraft({ ...editDraft, number: e.target.value })
                                          }
                                          className="w-full rounded border border-white/[0.14] bg-[#0F1115] px-2 py-1 text-[12px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                                        />
                                      </div>
                                      <div className="sm:col-span-2">
                                        <label className="mb-1 block text-[10.5px] text-[#8F98AB]">
                                          Título del capítulo
                                        </label>
                                        <input
                                          type="text"
                                          value={editDraft.title}
                                          onChange={(e) =>
                                            setEditDraft({ ...editDraft, title: e.target.value })
                                          }
                                          className="w-full rounded border border-white/[0.14] bg-[#0F1115] px-2 py-1 text-[12px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                                        />
                                      </div>
                                      <div>
                                        <label className="mb-1 block text-[10.5px] text-[#8F98AB]">
                                          PDF (ini–fin)
                                        </label>
                                        <div className="flex items-center gap-1">
                                          <input
                                            type="number"
                                            min={1}
                                            value={editDraft.startPage}
                                            onChange={(e) =>
                                              setEditDraft({ ...editDraft, startPage: e.target.value })
                                            }
                                            className="w-full rounded border border-white/[0.14] bg-[#0F1115] px-1.5 py-1 font-mono text-[12px] tabular-nums text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                                          />
                                          <span className="text-[#6E7789]">–</span>
                                          <input
                                            type="number"
                                            min={1}
                                            value={editDraft.endPage}
                                            onChange={(e) =>
                                              setEditDraft({ ...editDraft, endPage: e.target.value })
                                            }
                                            className="w-full rounded border border-white/[0.14] bg-[#0F1115] px-1.5 py-1 font-mono text-[12px] tabular-nums text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                                          />
                                        </div>
                                      </div>
                                      <div>
                                        <label className="mb-1 block text-[10.5px] text-[#8F98AB]">
                                          Libro (ini–fin)
                                        </label>
                                        <div className="flex items-center gap-1">
                                          <input
                                            type="text"
                                            placeholder="16"
                                            value={editDraft.printedStartPage}
                                            onChange={(e) =>
                                              setEditDraft({
                                                ...editDraft,
                                                printedStartPage: e.target.value,
                                              })
                                            }
                                            className="w-full rounded border border-white/[0.14] bg-[#0F1115] px-1.5 py-1 font-mono text-[12px] tabular-nums text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                                          />
                                          <span className="text-[#6E7789]">–</span>
                                          <input
                                            type="text"
                                            placeholder="23"
                                            value={editDraft.printedEndPage}
                                            onChange={(e) =>
                                              setEditDraft({
                                                ...editDraft,
                                                printedEndPage: e.target.value,
                                              })
                                            }
                                            className="w-full rounded border border-white/[0.14] bg-[#0F1115] px-1.5 py-1 font-mono text-[12px] tabular-nums text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                                          />
                                        </div>
                                      </div>
                                    </div>
                                    <div className="mt-3 flex items-center justify-end gap-2">
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setEditingChapterId(null);
                                          setEditDraft(null);
                                        }}
                                        className="rounded border border-white/[0.12] bg-[#14171D] px-3 py-1 text-[11.5px] text-[#C8D0DF] hover:text-[#ECEEF2]"
                                      >
                                        Cancelar
                                      </button>
                                      <button
                                        type="button"
                                        onClick={handleSaveChapterEdit}
                                        className="inline-flex items-center gap-1.5 rounded bg-[#C9A462] px-3 py-1 text-[11.5px] font-semibold text-[#111317] hover:bg-[#D8B779]"
                                      >
                                        <Check className="h-3.5 w-3.5" aria-hidden="true" />
                                        Guardar cambios
                                      </button>
                                    </div>
                                  </td>
                                </tr>
                              );
                            }

                            return (
                              <tr key={ch.id} className="transition-colors hover:bg-white/[0.025]">
                                <td className="px-4 py-2.5">
                                  <button
                                    type="button"
                                    onClick={() => handleOpenSavedChapter(ch)}
                                    className="text-left font-medium text-[#ECEEF2] hover:text-[#C9A462] hover:underline"
                                  >
                                    {ch.number} — {ch.title}
                                  </button>
                                  {ch.sourceFileName && (
                                    <div className="text-[11px] text-[#7C8699]">
                                      {ch.sourceFileName}
                                    </div>
                                  )}
                                </td>
                                <td className="px-3 py-2.5 text-[#9BA3B4]">
                                  {ch.extractionMethod === 'vision'
                                    ? 'Visión (sin OCR)'
                                    : getDocumentFormatLabel(ch.sourceFormat)}
                                </td>
                                <td className="px-3 py-2.5 font-mono text-[12px] tabular-nums text-[#9BA3B4]">
                                  <div>{formatPdfRange(ch.startPage, ch.endPage)}</div>
                                  {printed && (
                                    <div className="text-[11px] text-[#D8B779]">{printed}</div>
                                  )}
                                </td>
                                <td className="px-3 py-2.5 text-right font-mono tabular-nums text-[#C8D0DF]">
                                  {ch.extractedMovesCount}
                                </td>
                                <td className="px-3 py-2.5 text-right font-mono tabular-nums text-[#C8D0DF]">
                                  <span className="inline-flex items-center gap-1">
                                    {ch.detectedDiagrams > 0 && (
                                      <ImageIcon className="h-3 w-3 text-[#7DA2D6]" aria-hidden="true" />
                                    )}
                                    {ch.detectedDiagrams}
                                  </span>
                                </td>
                                <td className={`whitespace-nowrap px-3 py-2.5 font-medium ${st.colorClass}`}>
                                  {st.label}
                                </td>
                                <td className="px-4 py-2.5 text-right">
                                  {isConfirmingDelete ? (
                                    <div className="inline-flex items-center gap-1.5 rounded border border-[#D98C5F]/40 bg-[#D98C5F]/[0.08] px-2 py-1 text-[11px] text-[#E8B28F]">
                                      <span>¿Eliminar?</span>
                                      <button
                                        type="button"
                                        onClick={() => handleConfirmDeleteChapter(ch)}
                                        className="rounded bg-[#D98C5F] px-1.5 py-0.5 font-semibold text-[#111317] hover:bg-[#E5A780]"
                                      >
                                        Sí
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setConfirmDeleteChapterId(null)}
                                        className="px-1 text-[#C8D0DF] hover:text-[#ECEEF2]"
                                      >
                                        No
                                      </button>
                                    </div>
                                  ) : (
                                    <div className="inline-flex items-center gap-1">
                                      <button
                                        type="button"
                                        onClick={() => handleOpenSavedChapter(ch)}
                                        className="rounded px-2 py-1 text-[11.5px] text-[#C8D0DF] hover:bg-white/[0.06] hover:text-[#ECEEF2]"
                                      >
                                        Revisar
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => handleStartEditChapter(ch)}
                                        title="Editar volumen, título y páginas"
                                        className="rounded p-1.5 text-[#8F98AB] hover:bg-white/[0.06] hover:text-[#C9A462]"
                                      >
                                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setEditingChapterId(null);
                                          setEditDraft(null);
                                          setConfirmDeleteChapterId(ch.id);
                                        }}
                                        title="Eliminar capítulo"
                                        className="rounded p-1.5 text-[#8F98AB] hover:bg-[#D98C5F]/15 hover:text-[#E5A780]"
                                      >
                                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                                      </button>
                                    </div>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
}
