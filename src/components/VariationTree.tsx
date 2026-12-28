import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  GitBranch,
  MessageSquareText,
  SkipBack,
  SkipForward,
  Trash2,
} from 'lucide-react';
import type { BookSource, ImportedLine, VariationNode } from '../types/database';
import { formatNag } from '../lib/chessUtils';
import type { DatabaseIndex } from '../lib/databaseIndex';
import { getNodeVariations } from '../lib/chapterTreeMerger';
import { canPromoteNodeToMainLine, getMainLineNodeIds } from '../lib/promoteVariation';
import { countSubtreeMoves } from '../lib/deleteVariation';
import { LineHierarchySelector, type ChapterEntryRenamePatch } from './LineHierarchySelector';
import { SanFigurine, extractEvalTag, getNagColorClass } from './SanFigurine';

interface VariationTreeProps {
  lines: ImportedLine[];
  sources: BookSource[];
  index: DatabaseIndex;
  activeNodeId: string | null;
  activeLineId?: string | null;
  currentNormalizedFen: string;
  activeSourceFilter: Set<string>;
  canGoBack?: boolean;
  canGoForward?: boolean;
  canGoEnd?: boolean;
  onToggleSourceFilter: (sourceId: string) => void;
  onSelectAllSources: () => void;
  onSelectNode: (node: VariationNode, line: ImportedLine) => void;
  onSelectLineRoot: (line: ImportedLine) => void;
  onRenameLines?: (lines: ImportedLine[], patch: ChapterEntryRenamePatch) => void;
  onDeleteLines?: (lines: ImportedLine[], displayLabel: string) => void;
  onPromoteVariation?: (node: VariationNode, line: ImportedLine) => void;
  onRequestDeleteFromHere?: (node: VariationNode, line: ImportedLine) => void;
  onGoFirst?: () => void;
  onGoBack?: () => void;
  onGoForward?: () => void;
  onGoEnd?: () => void;
}

type TableRow =
  | {
      kind: 'pair';
      key: string;
      moveNumber: number;
      white: VariationNode | null;
      black: VariationNode | null;
    }
  | {
      kind: 'band';
      key: string;
      variations: VariationNode[];
    };

interface BranchSegment {
  moves: VariationNode[];
  forceFirstNumber: boolean;
  subBranches: VariationNode[];
}

/**
 * Splits a variation line into continuous horizontal move runs separated by
 * nested sub-branch blocks so subvariations render with Lichess-style tree guides.
 */
function splitBranchIntoSegments(startNode: VariationNode): BranchSegment[] {
  const segments: BranchSegment[] = [];
  let current: VariationNode | undefined = startNode;
  let moves: VariationNode[] = [];
  let forceFirstNumber = true;

  while (current) {
    moves.push(current);
    const alts = getNodeVariations(current);
    if (alts.length > 0) {
      segments.push({
        moves,
        forceFirstNumber,
        subBranches: alts,
      });
      moves = [];
      forceFirstNumber = true;
    }
    current = current.children[0];
  }

  if (moves.length > 0) {
    segments.push({
      moves,
      forceFirstNumber,
      subBranches: [],
    });
  }

  return segments;
}

/**
 * Converts a line's tree into classic 3-column Lichess move rows with
 * compact full-width horizontal bands strictly for alternative variations.
 * Comments are never rendered inline — only indicated with a subtle icon so
 * the full text is read exclusively in the right-hand panel.
 */
function buildMainlineTableRows(
  line: ImportedLine,
  showVariations: boolean
): TableRow[] {
  const rows: TableRow[] = [];

  const firstMain = line.rootNodes[0];
  const rootAlts = line.rootNodes.slice(1);

  let current: VariationNode | undefined = firstMain;
  let pendingWhite: VariationNode | null = null;
  let pendingWhiteMoveNum: number | null = null;

  const flushPendingWhite = (keySuffix: string) => {
    if (!pendingWhite || pendingWhiteMoveNum === null) return;
    rows.push({
      kind: 'pair',
      key: `pair-w-${pendingWhite.id}-${keySuffix}`,
      moveNumber: pendingWhiteMoveNum,
      white: pendingWhite,
      black: null,
    });
    pendingWhite = null;
    pendingWhiteMoveNum = null;
  };

  while (current) {
    const node: VariationNode = current;
    const isFirstMove = node === firstMain;
    // If this is the very first move and there are alternative first moves, attach them right after it
    const rawAlts = getNodeVariations(node);
    const altsForFirstMove = isFirstMove ? rootAlts : [];
    const interruptingVars = showVariations ? [...altsForFirstMove, ...rawAlts] : [];
    const hasInterrupt = interruptingVars.length > 0;

    if (node.turn === 'w') {
      if (pendingWhite) {
        flushPendingWhite('next-w');
      }
      if (hasInterrupt) {
        rows.push({
          kind: 'pair',
          key: `pair-${node.id}`,
          moveNumber: node.moveNumber,
          white: node,
          black: null,
        });
        rows.push({
          kind: 'band',
          key: `band-${node.id}`,
          variations: interruptingVars,
        });
      } else {
        pendingWhite = node;
        pendingWhiteMoveNum = node.moveNumber;
      }
    } else {
      // Black move
      if (pendingWhite && pendingWhiteMoveNum === node.moveNumber) {
        rows.push({
          kind: 'pair',
          key: `pair-${pendingWhite.id}-${node.id}`,
          moveNumber: node.moveNumber,
          white: pendingWhite,
          black: node,
        });
        pendingWhite = null;
        pendingWhiteMoveNum = null;
      } else {
        if (pendingWhite) {
          flushPendingWhite('mismatch');
        }
        rows.push({
          kind: 'pair',
          key: `pair-b-${node.id}`,
          moveNumber: node.moveNumber,
          white: null,
          black: node,
        });
      }

      if (hasInterrupt) {
        rows.push({
          kind: 'band',
          key: `band-${node.id}`,
          variations: interruptingVars,
        });
      }
    }

    current = node.children[0];
  }

  if (pendingWhite) {
    flushPendingWhite('end');
  }

  return rows;
}

export function VariationTree({
  lines,
  sources,
  index,
  activeNodeId,
  activeLineId,
  currentNormalizedFen,
  activeSourceFilter,
  canGoBack = false,
  canGoForward = false,
  canGoEnd = false,
  onToggleSourceFilter,
  onSelectAllSources,
  onSelectNode,
  onSelectLineRoot,
  onRenameLines,
  onDeleteLines,
  onPromoteVariation,
  onRequestDeleteFromHere,
  onGoFirst,
  onGoBack,
  onGoForward,
  onGoEnd,
}: VariationTreeProps) {
  const [selectedLineId, setSelectedLineId] = useState<string>('');
  const [showVariations, setShowVariations] = useState<boolean>(true);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    node: VariationNode;
    line: ImportedLine;
    isVariation: boolean;
    descendantsCount: number;
  } | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const activeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onPointerDown = (e: MouseEvent) => {
      if (contextMenuRef.current && contextMenuRef.current.contains(e.target as Node)) {
        return;
      }
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [contextMenu]);

  const visibleLines = useMemo(
    () =>
      lines.filter(
        (l) => activeSourceFilter.has(l.sourceId) && l.rootNodes.length > 0 && l.stats.totalMoves > 0
      ),
    [lines, activeSourceFilter]
  );

  // Keep selected line synced with external navigation (Buscar / Tu Repertorio / board moves)
  useEffect(() => {
    const resolvedLineId =
      (activeLineId && visibleLines.some((l) => l.id === activeLineId)
        ? activeLineId
        : null) ??
      (activeNodeId ? index.nodeToLine.get(activeNodeId)?.id ?? null : null);

    if (resolvedLineId && visibleLines.some((l) => l.id === resolvedLineId)) {
      setSelectedLineId(resolvedLineId);
    }
  }, [activeLineId, activeNodeId, index.nodeToLine, visibleLines]);

  const currentLine = useMemo(() => {
    if (selectedLineId) {
      const found = visibleLines.find((l) => l.id === selectedLineId);
      if (found) return found;
    }
    if (activeLineId) {
      const found = visibleLines.find((l) => l.id === activeLineId);
      if (found) return found;
    }
    return visibleLines[0] ?? null;
  }, [visibleLines, selectedLineId, activeLineId]);

  useEffect(() => {
    if (activeRef.current) {
      activeRef.current.scrollIntoView({
        block: 'nearest',
        behavior: 'smooth',
      });
    }
  }, [activeNodeId]);

  const countBySource = useMemo(() => {
    const counts = new Map<string, number>();
    for (const l of lines) {
      if (l.rootNodes.length === 0 || l.stats.totalMoves === 0) continue;
      counts.set(l.sourceId, (counts.get(l.sourceId) ?? 0) + 1);
    }
    return counts;
  }, [lines]);

  const mainLineIds = useMemo(
    () => getMainLineNodeIds(currentLine),
    [currentLine]
  );

  const openMoveContextMenu = (
    e: React.MouseEvent,
    node: VariationNode,
    line: ImportedLine
  ) => {
    if (!onRequestDeleteFromHere && !onPromoteVariation) return;
    e.preventDefault();
    e.stopPropagation();
    const isVariation = !getMainLineNodeIds(line).has(node.id);
    const { descendantsCount } = countSubtreeMoves(node);
    const menuWidth = 248;
    const menuHeight = isVariation && onPromoteVariation ? 128 : 88;
    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - menuWidth - 8));
    const y = Math.max(8, Math.min(e.clientY, window.innerHeight - menuHeight - 8));
    setContextMenu({ x, y, node, line, isVariation, descendantsCount });
  };

  const tableRows = useMemo(
    () => (currentLine ? buildMainlineTableRows(currentLine, showVariations) : []),
    [currentLine, showVariations]
  );

  const activeVariationNode = useMemo(() => {
    if (!currentLine || !activeNodeId) return null;
    if (!canPromoteNodeToMainLine(currentLine, activeNodeId)) return null;
    const findNode = (nodes: VariationNode[]): VariationNode | null => {
      for (const n of nodes) {
        if (n.id === activeNodeId) return n;
        const found = findNode(n.children);
        if (found) return found;
      }
      return null;
    };
    return findNode(currentLine.rootNodes);
  }, [currentLine, activeNodeId]);

  // Detect last mainline node and any continuations in OTHER loaded lines (e.g. Ch 2 -> Ch 3 after 8...a6)
  const endOfLineInfo = useMemo(() => {
    if (!currentLine || currentLine.rootNodes.length === 0) {
      return {
        lastNode: null as VariationNode | null,
        externalContinuations: [] as Array<{
          node: VariationNode;
          line: ImportedLine;
          sourceLabel: string;
          accentColor?: string;
        }>,
      };
    }
    let lastNode: VariationNode = currentLine.rootNodes[0];
    while (lastNode.children[0]) {
      lastNode = lastNode.children[0];
    }
    const pos = index.positions.get(lastNode.fenAfter);
    const externalContinuations: Array<{
      node: VariationNode;
      line: ImportedLine;
      sourceLabel: string;
      accentColor?: string;
    }> = [];
    if (pos) {
      const seen = new Set<string>();
      for (const group of pos.continuations) {
        for (const entry of group.entries) {
          if (entry.line.id === currentLine.id) continue;
          const dedupeKey = `${entry.line.id}:${entry.node.uci}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
          externalContinuations.push({
            node: entry.node,
            line: entry.line,
            sourceLabel: entry.source.shortLabel,
            accentColor: entry.source.accentColor,
          });
        }
      }
    }
    return { lastNode, externalContinuations };
  }, [currentLine, index.positions]);

  const renderMoveCell = (node: VariationNode | null, side: 'w' | 'b') => {
    if (!node || !currentLine) {
      return (
        <td
          className={`px-2 py-[3px] font-mono text-[12px] text-[#565E70] ${
            side === 'w' ? 'border-r border-white/[0.04]' : ''
          }`}
        >
          ...
        </td>
      );
    }

    const isSelected = activeNodeId === node.id;
    const isSameFen = !isSelected && node.fenAfter === currentNormalizedFen;
    const hasComment = node.commentBefore.length > 0 || node.commentAfter.length > 0;
    const evalScore = extractEvalTag([...(node.commentBefore ?? []), ...(node.commentAfter ?? [])]);
    const targetPos = index.positions.get(node.fenAfter);
    const isTransposition = Boolean(targetPos?.isTransposition);

    return (
      <td className={`p-[2px] ${side === 'w' ? 'border-r border-white/[0.04]' : ''}`}>
        <button
          ref={isSelected ? activeRef : undefined}
          type="button"
          onClick={() => onSelectNode(node, currentLine)}
          onContextMenu={(e) => openMoveContextMenu(e, node, currentLine)}
          title={hasComment ? 'Ver comentario en el panel derecho (clic derecho para opciones)' : 'Clic derecho para opciones'}
          className={`group flex w-full items-center gap-[3px] whitespace-nowrap rounded-[3px] px-1.5 py-[3px] text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#C9A462]/70 ${
            isSelected
              ? 'bg-[#C9A462]/26 font-semibold text-[#FBF3E4]'
              : isSameFen
                ? 'bg-[#7DA2D6]/14 text-[#DCE6F5]'
                : 'text-[#E3E7F0] hover:bg-white/[0.07]'
          }`}
        >
          <span className="inline-flex items-baseline font-mono text-[13px] leading-[1.3] tabular-nums">
            <SanFigurine san={node.san} />
            {node.nags.map((nag, idx) => (
              <span
                key={`${nag}-${idx}`}
                className={`ml-[1px] text-[12px] font-semibold ${getNagColorClass(nag)}`}
              >
                {formatNag(nag)}
              </span>
            ))}
          </span>

          {(evalScore || isTransposition || hasComment) && (
            <span className="ml-auto flex shrink-0 items-center gap-1 pl-1">
              {isTransposition && (
                <GitBranch
                  className="h-2.5 w-2.5 text-[#7DA2D6]/85"
                  aria-label="Transposición"
                />
              )}
              {hasComment && (
                <MessageSquareText
                  className={`h-2.5 w-2.5 ${
                    isSelected
                      ? 'text-[#E8C98A]'
                      : 'text-[#687285] group-hover:text-[#9BA3B4]'
                  }`}
                  aria-label="Con comentario"
                />
              )}
              {evalScore && (
                <span className="font-mono text-[10px] font-normal tabular-nums text-[#7C8699]">
                  {evalScore}
                </span>
              )}
            </span>
          )}
        </button>
      </td>
    );
  };

  /**
   * Renders a variation branch in continuous horizontal flow with Lichess-style
   * tree guides on the left margin:
   * - Level 1 (depth === 0): subtle horizontal dash ("—")
   * - Level 2+ (depth >= 1): indented vertical guide line with horizontal connector ticks
   */
  const renderBranchBlock = (
    startNode: VariationNode,
    line: ImportedLine,
    keyPrefix: string,
    depth: number
  ): React.ReactNode => {
    const segments = splitBranchIntoSegments(startNode);
    const isNested = depth > 0;

    return (
      <div
        key={keyPrefix}
        className={`relative ${isNested ? 'py-[1px]' : ''}`}
      >
        {segments.map((seg, segIdx) => {
          const isFirstSegment = segIdx === 0;
          return (
            <div key={`${keyPrefix}-seg-${segIdx}`}>
              <div
                className={`group/branch relative flex flex-wrap items-baseline gap-x-[5px] gap-y-[2px] leading-[1.52] ${
                  isNested ? 'pl-2.5' : 'pl-3'
                }`}
              >
                {/* Left margin tree connector tick */}
                {isFirstSegment && (
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none absolute top-[0.68em] h-px ${
                      isNested
                        ? 'left-0 w-2 bg-white/[0.18]'
                        : 'left-0.5 w-2 bg-[#5C667A]'
                    }`}
                  />
                )}

                {isFirstSegment && onPromoteVariation && seg.moves.length > 0 && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onPromoteVariation(seg.moves[0], line);
                    }}
                    title="Convertir en variante principal"
                    aria-label="Convertir en variante principal"
                    className="mr-[1px] inline-flex h-[15px] w-[15px] shrink-0 items-center justify-center self-center rounded-[3px] text-[#7C8699] opacity-0 transition-all hover:bg-[#C9A462]/20 hover:text-[#F4EBD7] focus-visible:opacity-100 group-hover/branch:opacity-100"
                  >
                    <ArrowUp className="h-2.5 w-2.5" aria-hidden="true" />
                  </button>
                )}

                {seg.moves.map((node, mIdx) => {
                  const isSelected = activeNodeId === node.id;
                  const isSameFen = !isSelected && node.fenAfter === currentNormalizedFen;
                  const showNum = node.turn === 'w' || (mIdx === 0 && seg.forceFirstNumber);
                  const hasComment = node.commentBefore.length > 0 || node.commentAfter.length > 0;

                  return (
                    <span
                      key={`${keyPrefix}-${node.id}`}
                      className="inline-flex items-baseline"
                    >
                      {showNum && (
                        <span className="mr-[2px] font-mono text-[10.5px] tabular-nums text-[#677084]">
                          {node.turn === 'w'
                            ? `${node.moveNumber}.`
                            : `${node.moveNumber}...`}
                        </span>
                      )}
                      <button
                        ref={isSelected ? activeRef : undefined}
                        type="button"
                        onClick={() => onSelectNode(node, line)}
                        onContextMenu={(e) => openMoveContextMenu(e, node, line)}
                        title={hasComment ? 'Ver comentario en el panel derecho (clic derecho para opciones)' : 'Clic derecho para opciones'}
                        className={`inline-flex items-center gap-[2px] whitespace-nowrap rounded-[3px] px-[3px] py-[1px] font-mono text-[11.5px] tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#C9A462]/70 ${
                          isSelected
                            ? 'bg-[#C9A462]/26 font-semibold text-[#FBF3E4]'
                            : isSameFen
                              ? 'bg-[#7DA2D6]/14 text-[#DCE6F5]'
                              : isNested
                                ? 'text-[#9BA4B6] hover:bg-white/[0.07] hover:text-[#ECEEF2]'
                                : 'text-[#B2BAC9] hover:bg-white/[0.07] hover:text-[#ECEEF2]'
                        }`}
                      >
                        <SanFigurine san={node.san} />
                        {node.nags.map((nag, nIdx) => (
                          <span
                            key={`${nag}-${nIdx}`}
                            className={`text-[10.5px] font-semibold ${getNagColorClass(nag)}`}
                          >
                            {formatNag(nag)}
                          </span>
                        ))}
                        {hasComment && (
                          <MessageSquareText
                            className={`ml-[1px] h-[9px] w-[9px] shrink-0 ${
                              isSelected ? 'text-[#E8C98A]' : 'text-[#667084]'
                            }`}
                            aria-label="Con comentario"
                          />
                        )}
                      </button>
                    </span>
                  );
                })}
              </div>

              {/* Nested subvariations (Level 2+) with vertical tree guide line */}
              {seg.subBranches.length > 0 && (
                <div className="my-[2px] ml-2.5 border-l border-white/[0.15] pl-0 space-y-[2px]">
                  {seg.subBranches.map((alt) =>
                    renderBranchBlock(alt, line, `${keyPrefix}-${alt.id}`, depth + 1)
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  const hasBottomNav = Boolean(onGoFirst || onGoBack || onGoForward || onGoEnd);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Zone 2: Source filters */}
      <div className="shrink-0 border-b border-white/[0.08] bg-[#14171D] px-3 py-2">
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <span className="text-[11px] font-medium text-[#8F98AB]">Fuentes</span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={onSelectAllSources}
              className="whitespace-nowrap text-[11px] text-[#8F98AB] transition-colors hover:text-[#ECEEF2]"
            >
              Todas
            </button>
            <span className="text-[#454D5C]" aria-hidden="true">·</span>
            <button
              type="button"
              onClick={() => setShowVariations((v) => !v)}
              title={showVariations ? 'Ocultar bandas de variantes' : 'Mostrar bandas de variantes'}
              className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] text-[#8F98AB] transition-colors hover:bg-white/[0.06] hover:text-[#ECEEF2]"
            >
              {showVariations ? (
                <ChevronsDownUp className="h-3 w-3" aria-hidden="true" />
              ) : (
                <ChevronsUpDown className="h-3 w-3" aria-hidden="true" />
              )}
              <span>{showVariations ? 'Ocultar var.' : 'Ver var.'}</span>
            </button>
          </div>
        </div>
        <div className="flex flex-wrap gap-1">
          {sources.map((src) => {
            const active = activeSourceFilter.has(src.id);
            const count = countBySource.get(src.id) ?? 0;
            return (
              <button
                key={src.id}
                type="button"
                onClick={() => onToggleSourceFilter(src.id)}
                className={`inline-flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#C9A462]/70 ${
                  active
                    ? 'bg-[#222731] text-[#ECEEF2]'
                    : 'bg-transparent text-[#677084] hover:bg-white/[0.04] hover:text-[#9BA3B4]'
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
                <span className="font-mono text-[10px] tabular-nums text-[#6E778A]">
                  {count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Zone 3: Custom Dark-Mode Hierarchical Chapter / Line Selector */}
      <div className="shrink-0 border-b border-white/[0.09] bg-[#161920] px-3 py-2.5">
        <LineHierarchySelector
          visibleLines={visibleLines}
          sources={sources}
          currentLine={currentLine}
          onSelectLine={(line) => {
            setSelectedLineId(line.id);
            onSelectLineRoot(line);
          }}
          onRenameLines={onRenameLines}
          onDeleteLines={onDeleteLines}
        />
      </div>

      {/* Zone 4: Classic 3-column Lichess Study Move Table (independent vertical scroll) */}
      <div className="study-scroll min-h-0 flex-1 overflow-y-auto bg-[#12151B]">
        {!currentLine ? (
          <div className="px-4 py-8 text-center">
            <p className="font-serif text-[14.5px] text-[#B8C0CF]">
              Sin líneas activas
            </p>
            <p className="mt-1 text-[12px] leading-relaxed text-[#6E778A]">
              Activa una fuente superior o importa capítulos desde Biblioteca / Importar.
            </p>
          </div>
        ) : currentLine.rootNodes.length === 0 ? (
          <div className="px-4 py-8 text-center text-[12px] text-[#7C8699]">
            Esta línea aún no tiene jugadas registradas.
          </div>
        ) : (
          <table className="w-full table-fixed border-collapse">
            <colgroup>
              <col className="w-[38px]" />
              <col />
              <col />
            </colgroup>
            <tbody>
              {tableRows.map((row) => {
                if (row.kind === 'pair') {
                  return (
                    <tr
                      key={row.key}
                      className="border-b border-white/[0.04]"
                    >
                      <td className="select-none border-r border-white/[0.05] bg-[#181C24] px-1 py-[3px] text-center font-mono text-[11.5px] tabular-nums text-[#7C8699]">
                        {row.moveNumber}
                      </td>
                      {renderMoveCell(row.white, 'w')}
                      {renderMoveCell(row.black, 'b')}
                    </tr>
                  );
                }

                return (
                  <tr
                    key={row.key}
                    className="border-y border-white/[0.07] bg-[#0E1015]"
                  >
                    <td colSpan={3} className="px-2 py-1.5">
                      <div className="space-y-1">
                        {row.variations.map((alt) =>
                          renderBranchBlock(alt, currentLine, `var-${alt.id}`, 0)
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}

              {endOfLineInfo.externalContinuations.length > 0 && (
                <tr className="border-t border-[#C9A462]/20 bg-[#171B23]">
                  <td colSpan={3} className="px-2.5 py-2">
                    <p className="mb-1 text-[10.5px] font-medium text-[#C9A462]">
                      Continúa en otra línea / capítulo
                    </p>
                    <div className="space-y-1">
                      {endOfLineInfo.externalContinuations.map((ext) => (
                        <button
                          key={`${ext.line.id}-${ext.node.id}`}
                          type="button"
                          onClick={() => onSelectNode(ext.node, ext.line)}
                          className="flex w-full items-baseline gap-1.5 rounded px-1.5 py-1 text-left text-[11.5px] transition-colors hover:bg-white/[0.06]"
                        >
                          <span className="inline-flex shrink-0 items-baseline font-mono font-semibold text-[#F4EBD7]">
                            {ext.node.moveNumber}
                            {ext.node.turn === 'w' ? '.' : '...'}&nbsp;
                            <SanFigurine san={ext.node.san} />
                          </span>
                          <span
                            className="shrink-0 text-[10.5px] font-semibold"
                            style={{ color: ext.accentColor }}
                          >
                            {ext.sourceLabel}
                          </span>
                          <span className="truncate text-[10.5px] text-[#8F98AB]">
                            {ext.line.title}
                          </span>
                        </button>
                      ))}
                    </div>
                  </td>
                </tr>
              )}

              {currentLine.result && (
                <Fragment>
                  <tr>
                    <td
                      colSpan={3}
                      className="px-3 py-2 text-center font-mono text-[11.5px] text-[#6E778A]"
                    >
                      <span>{currentLine.result}</span>
                      {endOfLineInfo.lastNode && endOfLineInfo.externalContinuations.length === 0 && (
                        <span className="ml-2 font-sans text-[10.5px] text-[#5F687B]">
                          · fin de esta línea
                        </span>
                      )}
                    </td>
                  </tr>
                </Fragment>
              )}
            </tbody>
          </table>
        )}
      </div>

      {/* Contextual action bar when viewing a side variation */}
      {activeVariationNode && currentLine && onPromoteVariation && (
        <div className="shrink-0 border-t border-[#C9A462]/25 bg-[#191D26] px-2.5 py-1.5">
          <button
            type="button"
            onClick={() => onPromoteVariation(activeVariationNode, currentLine)}
            className="flex w-full items-center justify-center gap-1.5 whitespace-nowrap rounded border border-[#C9A462]/40 bg-[#C9A462]/14 px-2 py-1 text-[11.5px] font-medium text-[#F4EBD7] transition-colors hover:bg-[#C9A462]/24"
          >
            <ArrowUp className="h-3.5 w-3.5 shrink-0 text-[#E8C98A]" aria-hidden="true" />
            <span>Convertir en variante principal</span>
          </button>
        </div>
      )}

      {/* Zone 5: Compact Lichess-style bottom navigation bar */}
      {hasBottomNav && (
        <div className="flex shrink-0 items-center justify-center gap-1 border-t border-white/[0.08] bg-[#161920] px-2 py-1.5">
          <button
            type="button"
            onClick={onGoFirst}
            disabled={!canGoBack}
            title="Inicio (Home)"
            aria-label="Ir al inicio"
            className="flex h-7 w-9 items-center justify-center rounded text-[#A9B2C3] transition-colors hover:bg-white/[0.08] hover:text-[#ECEEF2] disabled:opacity-30 disabled:hover:bg-transparent"
          >
            <SkipBack className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onGoBack}
            disabled={!canGoBack}
            title="Jugada anterior (←)"
            aria-label="Jugada anterior"
            className="flex h-7 w-10 items-center justify-center rounded text-[#A9B2C3] transition-colors hover:bg-white/[0.08] hover:text-[#ECEEF2] disabled:opacity-30 disabled:hover:bg-transparent"
          >
            <ChevronLeft className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onGoForward}
            disabled={!canGoForward}
            title="Jugada siguiente (→)"
            aria-label="Jugada siguiente"
            className="flex h-7 w-10 items-center justify-center rounded text-[#A9B2C3] transition-colors hover:bg-white/[0.08] hover:text-[#ECEEF2] disabled:opacity-30 disabled:hover:bg-transparent"
          >
            <ChevronRight className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onGoEnd}
            disabled={!canGoEnd}
            title="Final de línea (End)"
            aria-label="Ir al final de la línea"
            className="flex h-7 w-9 items-center justify-center rounded text-[#A9B2C3] transition-colors hover:bg-white/[0.08] hover:text-[#ECEEF2] disabled:opacity-30 disabled:hover:bg-transparent"
          >
            <SkipForward className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Right-click context menu for any move */}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          role="menu"
          aria-label="Acciones de jugada"
          style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
          className="fixed z-50 w-[248px] overflow-hidden rounded-lg border border-white/[0.12] bg-[#1A1E27] py-1 shadow-2xl shadow-black/60"
        >
          <div className="border-b border-white/[0.07] px-3 py-1.5 text-[11px] font-medium text-[#8F98AB]">
            <span className="font-mono text-[#ECEEF2]">
              {contextMenu.node.turn === 'w'
                ? `${contextMenu.node.moveNumber}. ${contextMenu.node.san}`
                : `${contextMenu.node.moveNumber}... ${contextMenu.node.san}`}
            </span>
            {contextMenu.isVariation && !mainLineIds.has(contextMenu.node.id) && (
              <span className="ml-1.5 text-[#7C8699]">· subvariante</span>
            )}
          </div>

          {contextMenu.isVariation && onPromoteVariation && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const { node, line } = contextMenu;
                setContextMenu(null);
                onPromoteVariation(node, line);
              }}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-[#E6CE9E] transition-colors hover:bg-[#C9A462]/16"
            >
              <ArrowUp className="h-3.5 w-3.5 shrink-0 text-[#C9A462]" aria-hidden="true" />
              <span>Convertir en variante principal</span>
            </button>
          )}

          {onRequestDeleteFromHere && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const { node, line } = contextMenu;
                setContextMenu(null);
                onRequestDeleteFromHere(node, line);
              }}
              className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-[12px] text-[#F09B95] transition-colors hover:bg-[#E06C65]/15"
            >
              <span className="inline-flex items-center gap-2">
                <Trash2 className="h-3.5 w-3.5 shrink-0 text-[#E06C65]" aria-hidden="true" />
                <span>Eliminar desde aquí</span>
              </span>
              {contextMenu.descendantsCount > 0 && (
                <span className="font-mono text-[10.5px] tabular-nums text-[#C97B76]">
                  +{contextMenu.descendantsCount}
                </span>
              )}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
