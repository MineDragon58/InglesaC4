import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  GitBranch,
  MessageSquareText,
  ChevronsDownUp,
  ChevronsUpDown,
} from 'lucide-react';
import type { BookSource, ImportedLine, VariationNode } from '../types/database';
import { formatNag } from '../lib/chessUtils';
import type { DatabaseIndex } from '../lib/databaseIndex';

interface VariationTreeProps {
  lines: ImportedLine[];
  sources: BookSource[];
  index: DatabaseIndex;
  activeNodeId: string | null;
  currentNormalizedFen: string;
  activeSourceFilter: Set<string>;
  onToggleSourceFilter: (sourceId: string) => void;
  onSelectAllSources: () => void;
  onSelectNode: (node: VariationNode, line: ImportedLine) => void;
  onSelectLineRoot: (line: ImportedLine) => void;
}

export function VariationTree({
  lines,
  sources,
  index,
  activeNodeId,
  currentNormalizedFen,
  activeSourceFilter,
  onToggleSourceFilter,
  onSelectAllSources,
  onSelectNode,
  onSelectLineRoot,
}: VariationTreeProps) {
  const [collapsedLines, setCollapsedLines] = useState<Set<string>>(new Set());
  const [collapsedNodes, setCollapsedNodes] = useState<Set<string>>(new Set());
  const activeRef = useRef<HTMLButtonElement | null>(null);

  const visibleLines = useMemo(
    () => lines.filter((l) => activeSourceFilter.has(l.sourceId)),
    [lines, activeSourceFilter]
  );

  const sourceMap = useMemo(() => {
    const map = new Map<string, BookSource>();
    for (const s of sources) map.set(s.id, s);
    return map;
  }, [sources]);

  useEffect(() => {
    if (activeRef.current) {
      activeRef.current.scrollIntoView({
        block: 'nearest',
        behavior: 'smooth',
      });
    }
  }, [activeNodeId]);

  const toggleLineCollapse = (lineId: string) => {
    setCollapsedLines((prev) => {
      const next = new Set(prev);
      if (next.has(lineId)) next.delete(lineId);
      else next.add(lineId);
      return next;
    });
  };

  const toggleBranchCollapse = (nodeId: string) => {
    setCollapsedNodes((prev) => {
      const next = new Set(prev);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  };

  const collapseAll = () => {
    const allBranchIds = new Set<string>();
    const visit = (nodes: VariationNode[]) => {
      for (const n of nodes) {
        if (n.children.length > 1) {
          for (const alt of n.children.slice(1)) {
            allBranchIds.add(alt.id);
          }
        }
        visit(n.children);
      }
    };
    for (const line of visibleLines) {
      visit(line.rootNodes);
    }
    setCollapsedNodes(allBranchIds);
  };

  const expandAll = () => {
    setCollapsedLines(new Set());
    setCollapsedNodes(new Set());
  };

  // Count lines per source
  const countBySource = useMemo(() => {
    const counts = new Map<string, number>();
    for (const l of lines) {
      counts.set(l.sourceId, (counts.get(l.sourceId) ?? 0) + 1);
    }
    return counts;
  }, [lines]);

  /**
   * Renders a linear chain of main-line nodes recursively, displaying every
   * nested RAV subvariation right below the move it branches from.
   */
  const renderChain = (
    firstNode: VariationNode,
    line: ImportedLine,
    depth: number,
    isFirstInLine: boolean
  ): React.ReactNode[] => {
    const rows: React.ReactNode[] = [];
    let current: VariationNode | undefined = firstNode;
    let isFirst = isFirstInLine;

    while (current) {
      const node: VariationNode = current;
      const isSelected = activeNodeId === node.id;
      const isSameFen =
        !isSelected && node.fenAfter === currentNormalizedFen;
      const hasComment =
        node.commentBefore.length > 0 || node.commentAfter.length > 0;
      const targetPos = index.positions.get(node.fenAfter);
      const isTransposition = Boolean(targetPos?.isTransposition);
      const mainChild: VariationNode | undefined = node.children[0];
      const altChildren: VariationNode[] = node.children.slice(1);
      const showMoveNum = node.turn === 'w' || isFirst;

      rows.push(
        <div key={node.id} className="select-none">
          <button
            ref={isSelected ? activeRef : undefined}
            type="button"
            onClick={() => onSelectNode(node, line)}
            className={`group flex w-full items-center gap-1.5 rounded px-2 py-1 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#C9A462]/70 ${
              isSelected
                ? 'bg-[#C9A462]/20 text-[#F4EBD7]'
                : isSameFen
                  ? 'bg-[#7DA2D6]/12 text-[#DCE6F5]'
                  : 'text-[#D4D9E4] hover:bg-white/[0.04]'
            }`}
          >
            <span className="min-w-[2.2rem] shrink-0 font-mono text-[11.5px] tabular-nums text-[#6E778A]">
              {showMoveNum
                ? node.turn === 'w'
                  ? `${node.moveNumber}.`
                  : `${node.moveNumber}...`
                : ''}
            </span>

            <span className="font-mono text-[13px] font-medium tabular-nums">
              {node.san}
            </span>

            {node.nags.length > 0 && (
              <span className="font-mono text-[12px] font-semibold text-[#C9A462]">
                {node.nags.map(formatNag).join('')}
              </span>
            )}

            <span className="ml-auto flex shrink-0 items-center gap-1.5">
              {isTransposition && (
                <span
                  title="Esta posición también se alcanza por otro orden de jugadas"
                  className="text-[#7DA2D6]"
                >
                  <GitBranch className="h-3 w-3" aria-label="Transposición" />
                </span>
              )}
              {hasComment && (
                <span
                  title="Tiene comentarios"
                  className={
                    isSelected ? 'text-[#C9A462]' : 'text-[#6E778A] group-hover:text-[#9BA3B4]'
                  }
                >
                  <MessageSquareText className="h-3 w-3" aria-label="Comentario" />
                </span>
              )}
            </span>
          </button>

          {altChildren.length > 0 && (
            <div className="ml-4 mt-0.5 space-y-1 border-l border-white/[0.1] pl-2.5">
              {altChildren.map((alt) => {
                const isCollapsed = collapsedNodes.has(alt.id);
                const altLabel = `${alt.moveNumber}${alt.turn === 'w' ? '.' : '...'} ${alt.san}`;
                return (
                  <div key={alt.id}>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => toggleBranchCollapse(alt.id)}
                        aria-label={isCollapsed ? `Expandir variante ${altLabel}` : `Contraer variante ${altLabel}`}
                        className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[#6E778A] hover:bg-white/[0.06] hover:text-[#ECEEF2]"
                      >
                        {isCollapsed ? (
                          <ChevronRight className="h-3 w-3" />
                        ) : (
                          <ChevronDown className="h-3 w-3" />
                        )}
                      </button>
                      <span className="text-[11px] font-medium text-[#7C8699]">
                        Subvariante · nivel {depth + 1}
                      </span>
                      {isCollapsed && (
                        <button
                          type="button"
                          onClick={() => onSelectNode(alt, line)}
                          className="ml-1 font-mono text-[11.5px] text-[#C9A462] hover:underline"
                        >
                          {altLabel}
                        </button>
                      )}
                    </div>
                    {!isCollapsed && (
                      <div className="mt-0.5">
                        {renderChain(alt, line, depth + 1, true)}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      );

      current = mainChild;
      isFirst = altChildren.length > 0;
    }

    return rows;
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Source filter segmented controls */}
      <div className="border-b border-white/[0.08] px-3.5 py-2.5">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="text-[12px] font-medium text-[#9BA3B4]">
            Filtrar fuentes
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={onSelectAllSources}
              className="whitespace-nowrap text-[11.5px] text-[#9BA3B4] transition-colors hover:text-[#ECEEF2]"
            >
              Todas
            </button>
            <span className="text-[#4F5666]" aria-hidden="true">·</span>
            <button
              type="button"
              onClick={expandAll}
              title="Expandir todas las variantes"
              className="rounded p-1 text-[#8F98AB] hover:bg-white/[0.06] hover:text-[#ECEEF2]"
            >
              <ChevronsUpDown className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={collapseAll}
              title="Contraer subvariantes"
              className="rounded p-1 text-[#8F98AB] hover:bg-white/[0.06] hover:text-[#ECEEF2]"
            >
              <ChevronsDownUp className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {sources.map((src) => {
            const active = activeSourceFilter.has(src.id);
            const count = countBySource.get(src.id) ?? 0;
            return (
              <button
                key={src.id}
                type="button"
                onClick={() => onToggleSourceFilter(src.id)}
                className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded px-2 py-1 text-[11.5px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#C9A462]/70 ${
                  active
                    ? 'bg-[#222731] text-[#ECEEF2]'
                    : 'bg-transparent text-[#6E778A] hover:bg-white/[0.04] hover:text-[#9BA3B4]'
                }`}
              >
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 rounded-full"
                  style={{
                    backgroundColor: active ? src.accentColor : '#454D5C',
                  }}
                />
                <span>{src.shortLabel}</span>
                <span className="font-mono text-[10.5px] tabular-nums text-[#6E778A]">
                  {count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Tree viewport */}
      <div className="study-scroll min-h-0 flex-1 overflow-y-auto px-2.5 py-3">
        {visibleLines.length === 0 ? (
          <div className="px-3 py-8 text-center">
            <p className="font-serif text-[15px] text-[#B8C0CF]">
              Sin líneas en las fuentes seleccionadas
            </p>
            <p className="mt-1.5 text-[12.5px] leading-relaxed text-[#6E778A]">
              Importa un archivo PGN desde los libros de Mihail Marin o activa una fuente en el filtro superior.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {visibleLines.map((line) => {
              const source = sourceMap.get(line.sourceId);
              const isCollapsed = collapsedLines.has(line.id);
              return (
                <section key={line.id} className="space-y-1">
                  <div className="flex items-start gap-1.5 px-1">
                    <button
                      type="button"
                      onClick={() => toggleLineCollapse(line.id)}
                      aria-label={isCollapsed ? `Expandir ${line.title}` : `Contraer ${line.title}`}
                      className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded text-[#6E778A] hover:bg-white/[0.06] hover:text-[#ECEEF2]"
                    >
                      {isCollapsed ? (
                        <ChevronRight className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => onSelectLineRoot(line)}
                      className="min-w-0 flex-1 text-left focus-visible:outline-none"
                    >
                      <div className="truncate text-[13px] font-semibold text-[#ECEEF2] hover:text-[#C9A462]">
                        {line.title}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-[#7C8699]">
                        <span style={{ color: source?.accentColor }}>
                          {source?.shortLabel ?? line.sourceId}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="truncate">{line.provenance.chapter}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">
                          {line.stats.totalMoves} jug.
                        </span>
                      </div>
                    </button>
                  </div>

                  {!isCollapsed && (
                    <div className="mt-1 space-y-0.5 pl-1">
                      {line.rootNodes.map((rootNode, idx) => (
                        <div key={rootNode.id}>
                          {idx > 0 && (
                            <div className="mb-0.5 mt-1.5 px-2 text-[11px] font-medium text-[#7C8699]">
                              Apertura alternativa · nivel 1
                            </div>
                          )}
                          {renderChain(rootNode, line, idx === 0 ? 0 : 1, true)}
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
