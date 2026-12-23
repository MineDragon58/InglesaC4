import { useRef } from 'react';
import { Download, Trash2, Upload, RotateCcw, BookOpen, FileDown } from 'lucide-react';
import type { BookSource, ImportedLine } from '../types/database';
import { exportLineToPgn } from '../lib/pgnParser';
import { downloadTextFile } from '../lib/storage';

interface SourcesViewProps {
  sources: BookSource[];
  lines: ImportedLine[];
  onOpenImportForSource: (sourceId: string) => void;
  onDeleteLine: (lineId: string) => void;
  onRemoveDemoLines: () => void;
  onRestoreDemoLines: () => void;
  onExportDatabaseJson: () => void;
  onImportDatabaseJson: (file: File) => void;
  onOpenLineInStudy: (line: ImportedLine) => void;
}

export function SourcesView({
  sources,
  lines,
  onOpenImportForSource,
  onDeleteLine,
  onRemoveDemoLines,
  onRestoreDemoLines,
  onExportDatabaseJson,
  onImportDatabaseJson,
  onOpenLineInStudy,
}: SourcesViewProps) {
  const jsonInputRef = useRef<HTMLInputElement | null>(null);
  const hasDemoLines = lines.some((l) => l.sourceId === 'demo-test');

  const handleExportLine = (line: ImportedLine) => {
    const src = sources.find((s) => s.id === line.sourceId);
    const pgn = exportLineToPgn(line, src?.title);
    const safeName = line.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/gi, '-')
      .replace(/(^-|-$)/g, '')
      .slice(0, 60);
    downloadTextFile(`${safeName || 'linea'}.pgn`, pgn);
  };

  return (
    <div className="study-scroll min-h-0 flex-1 overflow-y-auto px-5 py-8 lg:px-10">
      <div className="mx-auto max-w-[1120px] space-y-8">
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-white/[0.08] pb-5">
          <div>
            <h1 className="font-serif text-[26px] font-semibold tracking-tight text-[#ECEEF2]">
              Biblioteca de fuentes
            </h1>
            <p className="mt-1.5 max-w-2xl text-[13.5px] leading-relaxed text-[#8F98AB]">
              Los tres volúmenes de Mihail Marin se mantienen como contenedores independientes para conservar siempre el libro, volumen, capítulo y página de cada línea aunque coincidan en la misma posición.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={jsonInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) onImportDatabaseJson(file);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={() => jsonInputRef.current?.click()}
              className="inline-flex items-center gap-2 whitespace-nowrap rounded-md border border-white/[0.12] bg-[#161920] px-3 py-2 text-[12.5px] font-medium text-[#D4D9E4] transition-colors hover:bg-[#20242E]"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              Restaurar copia JSON
            </button>
            <button
              type="button"
              onClick={onExportDatabaseJson}
              className="inline-flex items-center gap-2 whitespace-nowrap rounded-md border border-white/[0.12] bg-[#161920] px-3 py-2 text-[12.5px] font-medium text-[#D4D9E4] transition-colors hover:bg-[#20242E]"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              Exportar base JSON
            </button>
          </div>
        </div>

        {/* Source Cards */}
        <div className="grid gap-4 md:grid-cols-2">
          {sources.map((src) => {
            const srcLines = lines.filter((l) => l.sourceId === src.id);
            const totalMoves = srcLines.reduce((sum, l) => sum + l.stats.totalMoves, 0);
            const totalVars = srcLines.reduce((sum, l) => sum + l.stats.totalVariations, 0);
            const maxDepth = srcLines.reduce((max, l) => Math.max(max, l.stats.maxDepth), 0);

            return (
              <div
                key={src.id}
                className="flex flex-col justify-between rounded-lg border border-white/[0.08] bg-[#15181E] p-5"
              >
                <div>
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p
                        className="text-[12px] font-semibold"
                        style={{ color: src.accentColor }}
                      >
                        {src.shortLabel} · {src.volume}
                      </p>
                      <h2 className="mt-1 font-serif text-[18px] font-semibold text-[#ECEEF2]">
                        {src.title}
                      </h2>
                      <p className="mt-0.5 text-[12.5px] text-[#7C8699]">
                        {src.author}
                      </p>
                    </div>
                    <BookOpen
                      className="h-4 w-4 shrink-0 text-[#4F5666]"
                      aria-hidden="true"
                    />
                  </div>

                  {src.subtitle && srcLines.length === 0 && (
                    <p className="mt-3 text-[12.5px] text-[#8F98AB]">
                      {src.subtitle}
                    </p>
                  )}

                  <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-white/[0.06] pt-3 text-[12px] text-[#9BA3B4]">
                    <span>
                      <strong className="font-mono tabular-nums text-[#ECEEF2]">
                        {srcLines.length}
                      </strong>{' '}
                      {srcLines.length === 1 ? 'entrada' : 'entradas'}
                    </span>
                    <span aria-hidden="true" className="text-[#4F5666]">·</span>
                    <span>
                      <strong className="font-mono tabular-nums text-[#ECEEF2]">
                        {totalMoves}
                      </strong>{' '}
                      jugadas
                    </span>
                    <span aria-hidden="true" className="text-[#4F5666]">·</span>
                    <span>
                      <strong className="font-mono tabular-nums text-[#ECEEF2]">
                        {totalVars}
                      </strong>{' '}
                      variantes
                    </span>
                    {maxDepth > 0 && (
                      <>
                        <span aria-hidden="true" className="text-[#4F5666]">·</span>
                        <span>
                          Prof. máx.{' '}
                          <strong className="font-mono tabular-nums text-[#ECEEF2]">
                            {maxDepth}
                          </strong>
                        </span>
                      </>
                    )}
                  </div>
                </div>

                <div className="mt-4 flex flex-wrap items-center gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => onOpenImportForSource(src.id)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.12] bg-[#1D212A] px-3 py-1.5 text-[12px] font-medium text-[#ECEEF2] transition-colors hover:border-[#C9A462]/50 hover:bg-[#252A36]"
                  >
                    <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                    Importar PGN aquí
                  </button>
                  {src.isDemo && hasDemoLines && (
                    <button
                      type="button"
                      onClick={onRemoveDemoLines}
                      className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[12px] text-[#9BA3B4] transition-colors hover:bg-white/[0.04] hover:text-[#E5A780]"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      Retirar prueba
                    </button>
                  )}
                  {src.isDemo && !hasDemoLines && (
                    <button
                      type="button"
                      onClick={onRestoreDemoLines}
                      className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[12px] text-[#9BA3B4] transition-colors hover:bg-white/[0.04] hover:text-[#ECEEF2]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                      Restaurar PGN de prueba
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* All Imported Lines Table */}
        <section className="space-y-3">
          <h2 className="font-serif text-[19px] font-semibold text-[#ECEEF2]">
            Entradas registradas ({lines.length})
          </h2>

          {lines.length === 0 ? (
            <div className="rounded-lg border border-white/[0.08] bg-[#15181E] p-8 text-center">
              <p className="font-serif text-[16px] text-[#B8C0CF]">
                Todavía no hay archivos PGN cargados
              </p>
              <p className="mt-1 text-[13px] text-[#7C8699]">
                Usa el botón «Cargar PGN» para incorporar capítulos de los libros de Mihail Marin.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-white/[0.08] bg-[#15181E]">
              <table className="w-full min-w-[720px] border-collapse text-left text-[12.5px]">
                <thead>
                  <tr className="border-b border-white/[0.08] text-[#7C8699]">
                    <th className="px-4 py-2.5 font-medium">Entrada / Partida</th>
                    <th className="px-3 py-2.5 font-medium">Fuente</th>
                    <th className="px-3 py-2.5 font-medium">Capítulo</th>
                    <th className="px-3 py-2.5 font-medium">Página</th>
                    <th className="px-3 py-2.5 text-right font-medium">Jugadas</th>
                    <th className="px-3 py-2.5 text-right font-medium">Variantes</th>
                    <th className="px-4 py-2.5 text-right font-medium">Acciones</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.06]">
                  {lines.map((line) => {
                    const src = sources.find((s) => s.id === line.sourceId);
                    return (
                      <tr
                        key={line.id}
                        className="transition-colors hover:bg-white/[0.025]"
                      >
                        <td className="px-4 py-2.5">
                          <button
                            type="button"
                            onClick={() => onOpenLineInStudy(line)}
                            className="font-medium text-[#ECEEF2] hover:text-[#C9A462] hover:underline"
                          >
                            {line.title}
                          </button>
                          {line.reviewStatus === 'pending_review' && (
                            <span className="ml-2 text-[11px] font-medium text-[#E5A780]">
                              · Pendiente de revisión ({line.integrityIssues?.length ?? 0})
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <span style={{ color: src?.accentColor }}>
                            {src?.shortLabel ?? line.sourceId}
                          </span>
                        </td>
                        <td className="px-3 py-2.5 text-[#B8C0CF]">
                          {line.provenance.chapter}
                        </td>
                        <td className="px-3 py-2.5 font-mono tabular-nums text-[#9BA3B4]">
                          {line.provenance.page}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono tabular-nums text-[#C8D0DF]">
                          {line.stats.totalMoves}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono tabular-nums text-[#C8D0DF]">
                          {line.stats.totalVariations}
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleExportLine(line)}
                              title="Exportar esta entrada como PGN con variantes y comentarios"
                              className="rounded p-1.5 text-[#8F98AB] hover:bg-white/[0.06] hover:text-[#ECEEF2]"
                            >
                              <FileDown className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => onDeleteLine(line.id)}
                              title="Eliminar esta entrada"
                              className="rounded p-1.5 text-[#8F98AB] hover:bg-[#D98C5F]/15 hover:text-[#E5A780]"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
