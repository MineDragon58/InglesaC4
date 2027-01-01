import { useMemo, useRef, useState } from 'react';
import { Upload, FileText, AlertTriangle, CheckCircle2, ArrowRight } from 'lucide-react';
import type { BookSource, ImportedLine } from '../types/database';
import { parsePgnText } from '../lib/pgnParser';
import { mergeLinesByChapter } from '../lib/chapterTreeMerger';

interface ImportViewProps {
  sources: BookSource[];
  initialSourceId?: string;
  onImportLines: (lines: ImportedLine[]) => void;
  onCancelToStudy: () => void;
}

export function ImportView({
  sources,
  initialSourceId,
  onImportLines,
  onCancelToStudy,
}: ImportViewProps) {
  const [sourceId, setSourceId] = useState(
    initialSourceId || sources[0]?.id || 'marin-vol-1'
  );
  const [chapter, setChapter] = useState('');
  const [page, setPage] = useState('');
  const [section, setSection] = useState('');
  const [rawPgn, setRawPgn] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const previewResult = useMemo(() => {
    if (!rawPgn.trim()) return null;
    return parsePgnText(rawPgn, {
      sourceId,
      defaultChapter: chapter,
      defaultPage: page,
      defaultSection: section,
    });
  }, [rawPgn, sourceId, chapter, page, section]);

  const handleReadFile = async (file: File) => {
    const text = await file.text();
    setRawPgn(text);
    setFileName(file.name);
  };

  const handleConfirmImport = () => {
    if (!previewResult || previewResult.lines.length === 0) return;
    const unified = mergeLinesByChapter(previewResult.lines, {
      forceSingleChapterLabel: chapter.trim() || undefined,
    });
    if (unified.length === 0) return;
    onImportLines(unified);
  };

  const selectedSource = sources.find((s) => s.id === sourceId);

  return (
    <div className="study-scroll min-h-0 flex-1 overflow-y-auto px-5 py-8 lg:px-10 max-md:overflow-x-hidden max-md:px-3 max-md:py-4">
      <div className="mx-auto max-w-[1040px] space-y-6">
        <div className="border-b border-white/[0.08] pb-5">
          <h1 className="font-serif text-[26px] font-semibold tracking-tight text-[#ECEEF2]">
            Importar archivos PGN
          </h1>
          <p className="mt-1.5 max-w-2xl text-[13.5px] leading-relaxed text-[#8F98AB]">
            El analizador conserva íntegramente todas las variantes y subvariantes anidadas, los comentarios antes y después de jugada y los glifos de anotación. Si el PGN incluye etiquetas <span className="font-mono text-[12.5px] text-[#C8D0DF]">[Chapter]</span> o <span className="font-mono text-[12.5px] text-[#C8D0DF]">[Page]</span>, se respetan automáticamente.
          </p>
        </div>

        <div className="grid gap-6 lg:grid-cols-[1.25fr_0.95fr]">
          {/* Left: Form + Dropzone */}
          <div className="space-y-5">
            {/* Provenance assignment */}
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label
                  htmlFor="import-source"
                  className="mb-1.5 block text-[12px] font-medium text-[#9BA3B4]"
                >
                  Libro / Volumen de destino
                </label>
                <select
                  id="import-source"
                  value={sourceId}
                  onChange={(e) => setSourceId(e.target.value)}
                  className="w-full rounded-md border border-white/[0.12] bg-[#15181E] px-3 py-2 text-[13px] text-[#ECEEF2] focus:border-[#C9A462]/70 focus:outline-none focus:ring-1 focus:ring-[#C9A462]/40"
                >
                  {sources.map((src) => (
                    <option key={src.id} value={src.id}>
                      {src.shortLabel} — {src.title}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label
                  htmlFor="import-chapter"
                  className="mb-1.5 block text-[12px] font-medium text-[#9BA3B4]"
                >
                  Capítulo por defecto
                </label>
                <input
                  id="import-chapter"
                  type="text"
                  value={chapter}
                  onChange={(e) => setChapter(e.target.value)}
                  placeholder="Ej: Capítulo 4"
                  className="w-full rounded-md border border-white/[0.12] bg-[#15181E] px-3 py-2 text-[13px] text-[#ECEEF2] placeholder:text-[#5E6778] focus:border-[#C9A462]/70 focus:outline-none focus:ring-1 focus:ring-[#C9A462]/40"
                />
              </div>
              <div>
                <label
                  htmlFor="import-page"
                  className="mb-1.5 block text-[12px] font-medium text-[#9BA3B4]"
                >
                  Página(s) por defecto
                </label>
                <input
                  id="import-page"
                  type="text"
                  value={page}
                  onChange={(e) => setPage(e.target.value)}
                  placeholder="Ej: pp. 84–92"
                  className="w-full rounded-md border border-white/[0.12] bg-[#15181E] px-3 py-2 font-mono text-[13px] text-[#ECEEF2] placeholder:font-sans placeholder:text-[#5E6778] focus:border-[#C9A462]/70 focus:outline-none focus:ring-1 focus:ring-[#C9A462]/40"
                />
              </div>
              <div className="sm:col-span-2">
                <label
                  htmlFor="import-section"
                  className="mb-1.5 block text-[12px] font-medium text-[#9BA3B4]"
                >
                  Sección o subcapítulo (opcional)
                </label>
                <input
                  id="import-section"
                  type="text"
                  value={section}
                  onChange={(e) => setSection(e.target.value)}
                  placeholder="Ej: Líneas con 4...Bb4"
                  className="w-full rounded-md border border-white/[0.12] bg-[#15181E] px-3 py-2 text-[13px] text-[#ECEEF2] placeholder:text-[#5E6778] focus:border-[#C9A462]/70 focus:outline-none focus:ring-1 focus:ring-[#C9A462]/40"
                />
              </div>
            </div>

            {/* File Dropzone */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                const file = e.dataTransfer.files?.[0];
                if (file) void handleReadFile(file);
              }}
              className={`rounded-lg border border-dashed p-5 text-center transition-colors ${
                isDragging
                  ? 'border-[#C9A462] bg-[#C9A462]/10'
                  : 'border-white/[0.16] bg-[#15181E]'
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".pgn,.txt,text/plain"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleReadFile(file);
                  e.target.value = '';
                }}
              />
              <Upload
                className="mx-auto h-5 w-5 text-[#9BA3B4]"
                aria-hidden="true"
              />
              <p className="mt-2 text-[13px] font-medium text-[#ECEEF2]">
                {fileName ? `Archivo cargado: ${fileName}` : 'Arrastra un archivo .pgn aquí'}
              </p>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="mt-2.5 inline-flex items-center gap-1.5 rounded-md border border-white/[0.12] bg-[#1D212A] px-3 py-1.5 text-[12px] font-medium text-[#ECEEF2] transition-colors hover:border-[#C9A462]/50 hover:bg-[#252A36]"
              >
                <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                Seleccionar archivo
              </button>
            </div>

            {/* Raw PGN Paste Area */}
            <div>
              <label
                htmlFor="import-pgn-text"
                className="mb-1.5 block text-[12px] font-medium text-[#9BA3B4]"
              >
                O pega el contenido PGN directamente
              </label>
              <textarea
                id="import-pgn-text"
                rows={10}
                value={rawPgn}
                onChange={(e) => setRawPgn(e.target.value)}
                spellCheck={false}
                placeholder={`[Event "Ejemplo"]\n[Chapter "Capítulo 1"]\n[Page "12"]\n\n1. c4 {Comentario} e5 (1... Nf6 2. Nc3 (2. g3 d5)) 2. Nc3 *`}
                className="study-scroll w-full rounded-md border border-white/[0.12] bg-[#0F1115] p-3 font-mono text-[12.5px] leading-relaxed text-[#DFE3EC] placeholder:text-[#555E70] focus:border-[#C9A462]/70 focus:outline-none focus:ring-1 focus:ring-[#C9A462]/40"
              />
            </div>
          </div>

          {/* Right: Live Verification Preview */}
          <div className="flex flex-col rounded-lg border border-white/[0.08] bg-[#15181E] p-5">
            <h2 className="font-serif text-[17px] font-semibold text-[#ECEEF2]">
              Vista previa de verificación
            </h2>
            <p className="mt-1 text-[12.5px] text-[#7C8699]">
              Revisa exactamente qué líneas, variantes y comentarios se importarán antes de incorporarlos a la base.
            </p>

            {!previewResult ? (
              <div className="flex flex-1 flex-col items-center justify-center py-12 text-center">
                <p className="text-[13px] text-[#7C8699]">
                  Carga un archivo <span className="font-mono">.pgn</span> o pega texto en el editor para inspeccionar su estructura.
                </p>
              </div>
            ) : (
              <div className="mt-4 flex flex-1 flex-col gap-4">
                {/* Integrity Status Banner */}
                <div
                  className={`flex items-start gap-2.5 rounded-md border px-3 py-2.5 text-[12.5px] ${
                    previewResult.integrityReport.needsReview
                      ? 'border-[#D98C5F]/35 bg-[#D98C5F]/[0.08] text-[#E8B28F]'
                      : 'border-[#5FB88A]/30 bg-[#5FB88A]/[0.07] text-[#9ED8B9]'
                  }`}
                >
                  {previewResult.integrityReport.needsReview ? (
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#D98C5F]" aria-hidden="true" />
                  ) : (
                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#5FB88A]" aria-hidden="true" />
                  )}
                  <div className="min-w-0">
                    <p className="font-semibold">
                      {previewResult.integrityReport.needsReview
                        ? 'Estado: Pendiente de revisión'
                        : 'Estado: Verificada sin errores'}
                    </p>
                    <p className="mt-0.5 text-[11.5px] opacity-85">
                      {previewResult.integrityReport.needsReview
                        ? 'Se detectaron errores o advertencias durante la lectura. Las entradas se marcarán para revisión si decides incorporarlas.'
                        : 'Todas las jugadas, variantes, comentarios, glifos y referencias de árbol superaron la validación.'}
                    </p>
                  </div>
                </div>

                {/* Informe de integridad */}
                <div className="grid grid-cols-2 gap-x-4 gap-y-2 border-y border-white/[0.08] py-3 text-[12.5px]">
                  <div className="flex justify-between">
                    <span className="text-[#7C8699]">Partidas</span>
                    <span className="font-mono font-semibold tabular-nums text-[#ECEEF2]">
                      {previewResult.integrityReport.totalGames}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#7C8699]">Movimientos</span>
                    <span className="font-mono font-semibold tabular-nums text-[#ECEEF2]">
                      {previewResult.integrityReport.totalMoves}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#7C8699]">Variantes</span>
                    <span className="font-mono font-semibold tabular-nums text-[#ECEEF2]">
                      {previewResult.integrityReport.totalVariations}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#7C8699]">Profundidad máx.</span>
                    <span className="font-mono font-semibold tabular-nums text-[#ECEEF2]">
                      {previewResult.integrityReport.maxDepth}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#7C8699]">Comentarios</span>
                    <span className="font-mono font-semibold tabular-nums text-[#ECEEF2]">
                      {previewResult.integrityReport.commentsPreserved}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#7C8699]">Glifos NAG</span>
                    <span className="font-mono font-semibold tabular-nums text-[#ECEEF2]">
                      {previewResult.integrityReport.nagsPreserved}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#7C8699]">Mov. ilegales</span>
                    <span
                      className={`font-mono font-semibold tabular-nums ${
                        previewResult.integrityReport.illegalMoves > 0
                          ? 'text-[#E5A780]'
                          : 'text-[#ECEEF2]'
                      }`}
                    >
                      {previewResult.integrityReport.illegalMoves}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#7C8699]">Nodos duplicados</span>
                    <span
                      className={`font-mono font-semibold tabular-nums ${
                        previewResult.integrityReport.duplicateNodes > 0
                          ? 'text-[#E5A780]'
                          : 'text-[#ECEEF2]'
                      }`}
                    >
                      {previewResult.integrityReport.duplicateNodes}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#7C8699]">Advertencias</span>
                    <span
                      className={`font-mono font-semibold tabular-nums ${
                        previewResult.integrityReport.warningsCount +
                          previewResult.integrityReport.errorsCount >
                        0
                          ? 'text-[#E5A780]'
                          : 'text-[#ECEEF2]'
                      }`}
                    >
                      {previewResult.integrityReport.issues.length}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#7C8699]">Destino</span>
                    <span
                      className="font-medium"
                      style={{ color: selectedSource?.accentColor }}
                    >
                      {selectedSource?.shortLabel}
                    </span>
                  </div>
                </div>

                {/* Parsed Games List */}
                <div className="study-scroll max-h-[220px] space-y-2 overflow-y-auto pr-1">
                  {previewResult.lines.map((line) => {
                    const lineNeedsReview = line.reviewStatus === 'pending_review';
                    return (
                      <div
                        key={line.id}
                        className="rounded-md border border-white/[0.06] bg-[#111419] p-3"
                      >
                        <div className="flex items-start gap-2">
                          {lineNeedsReview ? (
                            <AlertTriangle
                              className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#D98C5F]"
                              aria-hidden="true"
                            />
                          ) : (
                            <CheckCircle2
                              className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#5FB88A]"
                              aria-hidden="true"
                            />
                          )}
                          <div className="min-w-0">
                            <p className="truncate text-[13px] font-medium text-[#ECEEF2]">
                              {line.title}
                            </p>
                            <p className="mt-0.5 text-[11.5px] text-[#7C8699]">
                              {line.provenance.chapter} · {line.provenance.page} ·{' '}
                              <span className="font-mono tabular-nums">
                                {line.stats.totalMoves} jug. / {line.stats.totalVariations} var.
                              </span>
                              {lineNeedsReview && (
                                <span className="ml-1.5 text-[#E5A780]">
                                  · Pendiente de revisión
                                </span>
                              )}
                            </p>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Warnings & Errors List */}
                {previewResult.integrityReport.issues.length > 0 && (
                  <div className="rounded-md border border-[#D98C5F]/30 bg-[#D98C5F]/[0.08] p-3">
                    <div className="mb-1.5 flex items-center gap-1.5 text-[12px] font-medium text-[#E5A780]">
                      <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>
                        Incidencias detectadas ({previewResult.integrityReport.issues.length})
                      </span>
                    </div>
                    <ul className="study-scroll max-h-28 space-y-1 overflow-y-auto text-[11.5px] text-[#C8B2A4]">
                      {previewResult.integrityReport.issues.map((w, i) => (
                        <li key={i}>
                          <span className="font-medium text-[#E5A780]">
                            [{w.severity === 'error' ? 'Error' : 'Aviso'}]
                          </span>{' '}
                          Entrada #{w.gameIndex + 1}: {w.message}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* Confirm Action */}
                <div className="mt-auto flex items-center justify-end gap-2.5 pt-3">
                  <button
                    type="button"
                    onClick={onCancelToStudy}
                    className="rounded-md px-3 py-2 text-[12.5px] text-[#9BA3B4] transition-colors hover:text-[#ECEEF2]"
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    disabled={previewResult.lines.length === 0}
                    onClick={handleConfirmImport}
                    className="inline-flex items-center gap-2 rounded-md bg-[#C9A462] px-4 py-2 text-[13px] font-semibold text-[#111317] transition-colors hover:bg-[#D8B779] disabled:opacity-40"
                  >
                    <span>
                      {previewResult.integrityReport.needsReview
                        ? `Importar para revisión (${previewResult.lines.length})`
                        : `Incorporar ${
                            previewResult.lines.length === 1
                              ? '1 entrada'
                              : `${previewResult.lines.length} entradas`
                          }`}
                    </span>
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
