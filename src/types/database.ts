export interface BookSource {
  id: string;
  shortLabel: string; // e.g., "Vol. 1", "Vol. 2", "Vol. 3", "Prueba"
  title: string;
  author: string;
  volume: string;
  subtitle?: string;
  accentColor: string; // muted color hex used strictly paired with text label
  isDemo?: boolean;
  isBuiltinMarin?: boolean;
}

export interface Provenance {
  sourceId: string;
  chapter: string;
  page: string;
  section?: string;
  gameTitle?: string;
  importedAt: string;
  pgnHeaders: Record<string, string>;
}

export interface VariationNode {
  id: string;
  parentId: string | null;
  lineId: string;
  sourceId: string;
  san: string;
  uci: string;
  from: string;
  to: string;
  promotion?: string;
  fenBefore: string; // normalized 4-field FEN (transposition key)
  fenAfter: string;  // normalized 4-field FEN
  fullFenAfter: string;
  ply: number;
  moveNumber: number;
  turn: 'w' | 'b';
  nags: string[];
  commentBefore: string[];
  commentAfter: string[];
  children: VariationNode[]; // children[0] = main continuation; children[1..] = RAV subvariations
  variations?: VariationNode[]; // optional explicit recursive subvariations list (defaults to children.slice(1))
  isMainLineOfParent: boolean;
  chapterOverride?: string;
  pageOverride?: string;
  sectionOverride?: string;
}

export type LineReviewStatus = 'verified' | 'pending_review';

export type ParseWarningCategory =
  | 'illegal_move'
  | 'invalid_fen'
  | 'unclosed_comment'
  | 'unclosed_variation'
  | 'unexpected_close_paren'
  | 'empty_variation'
  | 'invalid_nag'
  | 'orphan_comment'
  | 'duplicate_node'
  | 'broken_parent'
  | 'fen_mismatch'
  | 'empty_game'
  | 'unexpected_result'
  | 'unknown_token';

export interface ImportedLine {
  id: string;
  sourceId: string;
  title: string;
  startingFen: string; // full FEN
  normalizedStartingFen: string;
  rootComments: string[];
  rootNodes: VariationNode[]; // rootNodes[0] = main first move; rootNodes[1..] = alternative first moves
  result: string;
  headers: Record<string, string>;
  provenance: Provenance;
  rawPgn: string;
  stats: LineStats;
  reviewStatus?: LineReviewStatus;
  integrityIssues?: ParseWarning[];
}

export interface LineStats {
  totalMoves: number;
  totalVariations: number; // number of non-empty RAV variation branches
  maxDepth: number;        // max nested variation depth (0 = main line only)
  totalComments: number;
  totalNags: number;
}

export interface ParseWarning {
  gameIndex: number;
  severity: 'error' | 'warning';
  category: ParseWarningCategory;
  message: string;
  token?: string;
}

export interface IntegrityReport {
  status: LineReviewStatus;
  needsReview: boolean;
  totalGames: number;
  totalMoves: number;
  totalVariations: number;
  maxDepth: number;
  illegalMoves: number;
  warningsCount: number;
  errorsCount: number;
  duplicateNodes: number;
  commentsPreserved: number;
  nagsPreserved: number;
  invalidFens: number;
  structuralIssues: number;
  issues: ParseWarning[];
}

export interface PgnParseResult {
  lines: ImportedLine[];
  warnings: ParseWarning[];
  totalMoves: number;
  totalVariations: number;
  maxDepth: number;
  totalComments: number;
  totalNags: number;
  integrityReport: IntegrityReport;
}

export interface ContinuationEntry {
  node: VariationNode;
  line: ImportedLine;
  source: BookSource;
  effectiveChapter: string;
  effectivePage: string;
  effectiveSection?: string;
}

export interface ContinuationGroup {
  san: string;
  uci: string;
  from: string;
  to: string;
  promotion?: string;
  fenAfter: string;
  entries: ContinuationEntry[];
  sourceIds: string[];
  hasComments: boolean;
  isTranspositionTarget: boolean;
  nags: string[];
}

export interface PositionEntry {
  node: VariationNode | null; // null if this is the starting root of an imported line
  line: ImportedLine;
  source: BookSource;
  effectiveChapter: string;
  effectivePage: string;
  effectiveSection?: string;
  isRootComment?: boolean;
  comments: string[];
}

export interface PositionRecord {
  normalizedFen: string;
  isDocumented: boolean;
  arrivingEntries: PositionEntry[];
  continuations: ContinuationGroup[];
  sourceIds: string[];
  isTransposition: boolean;
  distinctMoveOrders: number;
}

export interface TrainingProgressEntry {
  lineId: string;
  side: 'w' | 'b';
  lastPracticedAt: string;
  bestAccuracy: number; // 0..100 integer
  lastAccuracy: number; // 0..100 integer
  attempts: number;
}

export type Sm2Result = 'fail' | 'hint' | 'pass';

export type Sm2Grade = 'again' | 'hard' | 'good' | 'easy';

export type ChapterWaveState = 'active' | 'maintenance' | 'paused';

export interface Sm2Record {
  key: string; // Unique key: 4-field normalized FEN for position cards
  kind: 'line' | 'position';
  lineId: string; // Primary line ID (kept for backwards compatibility)
  lineIds?: string[]; // All line IDs where this position appears
  chapterLabels?: string[]; // All chapter labels where this position appears
  normalizedFen?: string; // 4-field normalized FEN (piece placement, turn, castling, en passant)
  side: 'w' | 'b';
  minPly?: number; // Shallowest ply (1-indexed) reaching this position
  interval: number; // days until next review
  repetitions: number; // consecutive successful reviews
  easeFactor: number; // starts at 2.5, min 1.3
  nextReview: string; // ISO date string
  failCount: number;
  consecutiveLapses?: number; // consecutive 'again' lapses (resets on good/easy)
  lastFailedAt?: string; // ISO date string of most recent lapse
  isCritical?: boolean; // auto-flagged at >= 4 consecutive lapses
  suspended?: boolean; // excluded permanently from SM-2 queue ("Ya la sé")
  lastResult: Sm2Result;
  updatedAt: string;
}

export type BoardThemeId = 'slate' | 'wood' | 'green';

export type CommentFontSizeId = 'sm' | 'md' | 'lg';

export type MasteryStatus = 'unseen' | 'learning' | 'mastered';

export interface LineStudyMeta {
  mastery?: MasteryStatus;
  favorite?: boolean;
  notes?: string;
  updatedAt?: string;
}

export interface StudyPreferences {
  boardTheme?: BoardThemeId;
  commentFontSize?: CommentFontSizeId;
  myGamesUsername?: string;
}

export interface OutlineKeyMove {
  jugada: string;
  razon: string;
  cita: string;
}

export interface OutlineSheetData {
  resumen: string;
  jugadasClave: OutlineKeyMove[];
  planesBlancas: string[];
  planesNegras: string[];
  erroresATenerEnCuenta: string[];
  transposicionesMencionadas: string[];
}

export interface OutlineSheet extends OutlineSheetData {
  lineId: string;
  manualNotes: string;
  generatedAt: string;
  updatedAt: string;
  model?: string;
}

export type MyGameColor = 'w' | 'b';

export interface MyGameMove {
  plyIndex: number;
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

export interface MyGameRecord {
  id: string;
  event: string;
  site?: string;
  date: string;
  white: string;
  black: string;
  result: string;
  eco?: string;
  opening?: string;
  startingFen: string;
  userColor: MyGameColor | null;
  pgn: string;
  moves: MyGameMove[];
  importedAt: string;
}

export interface LastOpenedState {
  lineId: string;
  nodeId?: string | null;
  openedAt: string;
}

export interface DatabaseState {
  version: number;
  sources: BookSource[];
  lines: ImportedLine[];
  chapters?: ChapterRecord[];
  bookMeta?: Record<string, BookProcessingMeta>;
  trainingProgress?: Record<string, TrainingProgressEntry>;
  lineMeta?: Record<string, LineStudyMeta>;
  outlineSheets?: Record<string, OutlineSheet>;
  sm2Records?: Record<string, Sm2Record>;
  chapterTrainingStates?: Record<string, ChapterWaveState>;
  preferences?: StudyPreferences;
  lastOpened?: LastOpenedState;
}

export type DocumentFormat = 'pdf_text' | 'pdf_scanned' | 'epub' | 'manual_text' | 'unknown';

export type BookProcessingStatus =
  | 'empty'
  | 'pending'
  | 'processing'
  | 'pending_review'
  | 'verified'
  | 'error';

export type ChapterProcessingStatus =
  | 'pending'
  | 'extracted'
  | 'converted'
  | 'pending_review'
  | 'verified';

export interface BookProcessingMeta {
  status: BookProcessingStatus;
  documentFileName?: string;
  documentFormat?: DocumentFormat;
  totalPages?: number;
  textPagesCount?: number;
  scannedPagesCount?: number;
  lastProcessedAt?: string;
  lastError?: string;
}

export type ExtractedSegmentKind =
  | 'heading'
  | 'explanatory_text'
  | 'move_sequence'
  | 'variation'
  | 'diagram'
  | 'caption'
  | 'ambiguous';

export interface PdfTextRun {
  text: string;
  fontName: string;
  fontFamily?: string;
  fontSize: number;
  x: number;
  y: number;
  width: number;
  isFigurineFont: boolean;
  hasInvalidGlyph: boolean;
}

export interface PdfRawTextItem {
  index: number;
  str: string;
  charCodesHex: string[];
  fontName: string;
  fontFamily?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  hasEOL: boolean;
  isFigurineFont: boolean;
  hasInvalidGlyph: boolean;
  lineIndex: number | null;
  status: 'kept' | 'whitespace' | 'empty' | 'margin_marker' | 'recovered';
  note?: string;
}

export interface PdfExtractionAudit {
  rawItemCount: number;
  nonEmptyItemCount: number;
  reconstructedLineCount: number;
  whitespaceOnlyItemCount: number;
  emptyItemCount: number;
  marginMarkerCount: number;
  marginMarkers: Array<{
    text: string;
    y: number;
    xMin: number;
    xMax: number;
    reason: string;
  }>;
  missingTokens: string[];
  recoveredBlocksCount: number;
  pageHasTextBelowOcrThreshold: boolean;
  ocrThreshold: number;
}

export interface PdfExtractedLine {
  text: string;
  y: number;
  yMin?: number;
  yMax?: number;
  xMin: number;
  xMax: number;
  fontSize: number;
  fontNames: string[];
  isBold: boolean;
  isInTopMargin: boolean;
  isInBottomMargin: boolean;
  hasFigurineFont: boolean;
  hasInvalidGlyph: boolean;
  lineIndex?: number;
  sourceItemIndices?: number[];
  runs: PdfTextRun[];
}

export interface PdfFontStat {
  fontName: string;
  fontFamily?: string;
  isFigurine: boolean;
  hasInvalidGlyphs: boolean;
  count: number;
}

export interface ExtractedSegment {
  id: string;
  kind: ExtractedSegmentKind;
  rawText: string;
  pageNumber: number; // physical PDF page number (kept for compatibility)
  pdfPageNumber: number;
  printedPageNumber: string | null;
  orderIndex: number;
  reason?: string;
  imageDataUrl?: string;
  fenCandidate?: string;
  fontNames?: string[];
  unresolvedGlyphs?: string[];
  hasFigurineFont?: boolean;
  nestingDepth?: number;
  isRunningHeader?: boolean;
  sourceBounds?: { xMin: number; xMax: number; yMin: number; yMax: number };
  sourceLineIndices?: number[];
  sourceItemIndices?: number[];
}

export interface ExtractedImageAsset {
  id: string;
  alt: string;
  dataUrl: string;
}

export interface ExtractedPage {
  pageNumber: number; // physical PDF page number
  pdfPageNumber: number;
  printedPageNumber: string | null;
  rawText: string;
  charCount: number;
  hasImages: boolean;
  imageCount: number;
  needsOcr: boolean;
  epubHref?: string;
  title?: string;
  embeddedImages?: ExtractedImageAsset[];
  fontInventory?: PdfFontStat[];
  unresolvedGlyphCount?: number;
  medianFontSize?: number;
  pageHeight?: number;
  rawItems?: PdfRawTextItem[];
  reconstructedLines?: Array<{
    lineIndex: number;
    text: string;
    y: number;
    yMin: number;
    yMax: number;
    xMin: number;
    xMax: number;
    fontNames: string[];
    sourceItemIndices: number[];
    isInTopMargin: boolean;
    isInBottomMargin: boolean;
  }>;
  extractionAudit?: PdfExtractionAudit;
  segments: ExtractedSegment[];
}

export interface ExtractionStats {
  pagesProcessed: number;
  textBlocks: number;
  explanatoryBlocks: number;
  headingBlocks: number;
  captionBlocks: number;
  moveSequences: number;
  variations: number;
  diagrams: number;
  ambiguousFragments: number;
  ocrPendingPages: number;
  printedPagesDetected: number;
  pagesWithGlyphIssues: number;
}

export interface ChapterRecord {
  id: string;
  bookId: string;
  number: string;
  title: string;
  startPage: number; // physical start page
  endPage: number;   // physical end page
  printedStartPage?: string | null;
  printedEndPage?: string | null;
  status: ChapterProcessingStatus;
  sourceFormat: DocumentFormat;
  sourceFileName?: string;
  detectedDiagrams: number;
  extractedMovesCount: number;
  unparsedItemsCount: number;
  ocrPendingPagesCount: number;
  extractionStats?: ExtractionStats;
  extractionReviewed?: boolean;
  pages: ExtractedPage[];
  convertedPgn: string;
  mainlineSelections?: Record<string, string>;
  validationReport?: IntegrityReport;
  manualNotes?: string;
  extractionMethod?: 'ocr' | 'vision';
  importedLineIds: string[];
  updatedAt: string;
}

export interface PathStep {
  san: string;
  uci: string;
  from: string;
  to: string;
  promotion?: string;
  fenBefore: string;
  fenAfter: string;
  fullFenAfter: string;
  ply: number;
  moveNumber: number;
  turn: 'w' | 'b';
  nodeId?: string;
  isDocumented: boolean;
}

export type AppView = 'home' | 'study' | 'search' | 'train' | 'practice' | 'my-games' | 'library' | 'sources' | 'import';
