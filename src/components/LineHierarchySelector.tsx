import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight, Pencil, Search, Trash2, X } from 'lucide-react';
import type { BookSource, ImportedLine } from '../types/database';
import { normalizeSearchText } from '../lib/searchIndex';

export interface ChapterEntryRenamePatch {
  sourceId: string;
  chapterNumber: string;
  chapterTitle: string;
  chapterLabel: string;
  isSingleEntry: boolean;
}

interface LineHierarchySelectorProps {
  visibleLines: ImportedLine[];
  sources: BookSource[];
  currentLine: ImportedLine | null;
  onSelectLine: (line: ImportedLine) => void;
  onRenameLines?: (lines: ImportedLine[], patch: ChapterEntryRenamePatch) => void;
  onDeleteLines?: (lines: ImportedLine[], displayLabel: string) => void;
}

interface BranchNode {
  line: ImportedLine;
  displayLabel: string;
  branchCode: string | null;
  children: BranchNode[];
}

interface ChapterGroup {
  key: string;
  chapterLabel: string;
  lines: ImportedLine[];
  roots: BranchNode[];
  totalCount: number;
}

interface VolumeGroup {
  sourceId: string;
  label: string;
  accentColor?: string;
  chapters: ChapterGroup[];
  totalCount: number;
}

/**
 * Extracts Marin-style branch codes such as "A", "A1", "A12", "A121", "B2.1"
 * while avoiding false positives on prose words or "Ch 2"/"Prueba 1".
 */
function extractBranchCode(rawLabel: string): string | null {
  const cleaned = rawLabel.trim();
  if (!cleaned) return null;

  // Strip optional leading "Line "/"Línea " prefix only
  const stripped = cleaned.replace(/^(?:line|l[íi]nea)\s+/i, '');

  // Ignore chapter/demo/game prefixes
  if (/^(?:ch|cap|chapter|cap[íi]tulo|vol|volumen|prueba|ejemplo|game|partida)\b/i.test(stripped)) {
    return null;
  }

  // Case 1: Letter + digits (e.g. A1, A12, A121, B2.1) followed by delimiter or space/end
  const codeWithDigits = stripped.match(/^([A-Z]\d+(?:\.\d+)*)(?:\s*[):\-–—.]|\s|$)/);
  if (codeWithDigits) {
    return codeWithDigits[1].toUpperCase();
  }

  // Case 2: Single uppercase letter followed by explicit closing paren/colon/dash (e.g. "A) ...", "B: ...")
  const singleLetter = stripped.match(/^([A-Z])\s*[):\-–—]/);
  if (singleLetter) {
    return singleLetter[1].toUpperCase();
  }

  return null;
}

function getLineDisplayLabel(line: ImportedLine): string {
  const title = line.title.trim();
  const event = line.headers.Event?.trim();
  if (title) return title;
  if (event && event !== '?') return event;
  return 'Línea sin título';
}

function getBranchCodeForLine(line: ImportedLine): string | null {
  const fromTitle = extractBranchCode(line.title);
  if (fromTitle) return fromTitle;
  const event = line.headers.Event?.trim();
  if (event && event !== '?') {
    const fromEvent = extractBranchCode(event);
    if (fromEvent) return fromEvent;
  }
  return null;
}

function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, 'es', { numeric: true, sensitivity: 'base' });
}

function buildBranchTree(chapterLines: ImportedLine[]): BranchNode[] {
  const items: Array<{ node: BranchNode; code: string | null }> = chapterLines.map((line) => {
    const code = getBranchCodeForLine(line);
    return {
      code,
      node: {
        line,
        displayLabel: getLineDisplayLabel(line),
        branchCode: code,
        children: [],
      },
    };
  });

  // Sort coded items first by code, then uncoded naturally by display label
  items.sort((a, b) => {
    if (a.code && b.code) return naturalCompare(a.code, b.code);
    if (a.code && !b.code) return -1;
    if (!a.code && b.code) return 1;
    return naturalCompare(a.node.displayLabel, b.node.displayLabel);
  });

  // Map each unique branch code to its first node so strict-prefix nesting works (A1 -> A12 -> A121)
  const nodeByCode = new Map<string, BranchNode>();
  for (const item of items) {
    if (item.code && !nodeByCode.has(item.code)) {
      nodeByCode.set(item.code, item.node);
    }
  }

  const allCodes = Array.from(nodeByCode.keys());
  const roots: BranchNode[] = [];

  for (const item of items) {
    if (!item.code) {
      roots.push(item.node);
      continue;
    }

    // Find the longest strict prefix code in the same chapter
    let bestParentCode: string | null = null;
    for (const candidate of allCodes) {
      if (candidate === item.code) continue;
      if (candidate.length >= item.code.length) continue;
      if (!item.code.startsWith(candidate)) continue;
      // Avoid matching "A1" as prefix of "A10" when numeric segment merges? No, in Marin's notation
      // A11 & A12 are literally subvariations of A1, and A121/A122 are subvariations of A12!
      if (!bestParentCode || candidate.length > bestParentCode.length) {
        bestParentCode = candidate;
      }
    }

    const parentNode = bestParentCode ? nodeByCode.get(bestParentCode) : undefined;
    if (parentNode && parentNode !== item.node) {
      parentNode.children.push(item.node);
    } else {
      roots.push(item.node);
    }
  }

  return roots;
}

function buildHierarchyGroups(
  visibleLines: ImportedLine[],
  sources: BookSource[]
): VolumeGroup[] {
  const sourceOrder = new Map<string, number>();
  const sourceMap = new Map<string, BookSource>();
  sources.forEach((s, idx) => {
    sourceOrder.set(s.id, idx);
    sourceMap.set(s.id, s);
  });

  const byVolume = new Map<string, Map<string, ImportedLine[]>>();

  for (const line of visibleLines) {
    let chapterMap = byVolume.get(line.sourceId);
    if (!chapterMap) {
      chapterMap = new Map<string, ImportedLine[]>();
      byVolume.set(line.sourceId, chapterMap);
    }
    const chapterLabel = (line.provenance.chapter || 'Sin capítulo').trim();
    const list = chapterMap.get(chapterLabel) ?? [];
    list.push(line);
    chapterMap.set(chapterLabel, list);
  }

  const volumes: VolumeGroup[] = [];
  for (const [sourceId, chapterMap] of byVolume.entries()) {
    const src = sourceMap.get(sourceId);
    const chapters: ChapterGroup[] = Array.from(chapterMap.entries())
      .sort(([a], [b]) => naturalCompare(a, b))
      .map(([chapterLabel, chLines]) => ({
        key: `${sourceId}::${chapterLabel}`,
        chapterLabel,
        lines: chLines,
        roots: buildBranchTree(chLines),
        totalCount: chLines.length,
      }));

    volumes.push({
      sourceId,
      label: src?.volume || src?.shortLabel || src?.title || sourceId,
      accentColor: src?.accentColor,
      chapters,
      totalCount: chapters.reduce((acc, ch) => acc + ch.totalCount, 0),
    });
  }

  volumes.sort(
    (a, b) => (sourceOrder.get(a.sourceId) ?? 999) - (sourceOrder.get(b.sourceId) ?? 999)
  );

  return volumes;
}

function filterBranchNodes(nodes: BranchNode[], normalizedQuery: string): BranchNode[] {
  const kept: BranchNode[] = [];
  for (const n of nodes) {
    const matchesSelf =
      normalizeSearchText(n.displayLabel).includes(normalizedQuery) ||
      (n.branchCode ? normalizeSearchText(n.branchCode).includes(normalizedQuery) : false) ||
      normalizeSearchText(n.line.headers.Event ?? '').includes(normalizedQuery);

    const filteredChildren = filterBranchNodes(n.children, normalizedQuery);
    if (matchesSelf || filteredChildren.length > 0) {
      kept.push({
        ...n,
        children: matchesSelf && filteredChildren.length === 0 ? n.children : filteredChildren,
      });
    }
  }
  return kept;
}

function countBranchNodes(nodes: BranchNode[]): number {
  let total = 0;
  for (const n of nodes) {
    total += 1 + countBranchNodes(n.children);
  }
  return total;
}

function collectAncestorKeys(
  groups: VolumeGroup[],
  targetLineId: string
): { volumeKeys: string[]; chapterKeys: string[]; branchIds: string[] } {
  const volumeKeys: string[] = [];
  const chapterKeys: string[] = [];
  const branchIds: string[] = [];

  const searchBranches = (nodes: BranchNode[], stack: string[]): boolean => {
    for (const n of nodes) {
      if (n.line.id === targetLineId) {
        branchIds.push(...stack);
        return true;
      }
      if (n.children.length > 0) {
        if (searchBranches(n.children, [...stack, n.line.id])) {
          return true;
        }
      }
    }
    return false;
  };

  for (const vol of groups) {
    for (const ch of vol.chapters) {
      if (searchBranches(ch.roots, [])) {
        volumeKeys.push(vol.sourceId);
        chapterKeys.push(ch.key);
        return { volumeKeys, chapterKeys, branchIds };
      }
    }
  }

  return { volumeKeys, chapterKeys, branchIds };
}

function subtreeContainsLine(node: BranchNode, targetId: string | undefined): boolean {
  if (!targetId) return false;
  if (node.line.id === targetId) return true;
  return node.children.some((c) => subtreeContainsLine(c, targetId));
}

function parseChapterLabel(raw: string): { number: string; title: string } {
  const trimmed = raw.trim();
  if (!trimmed || /^sin cap[íi]tulo(?:\s+asignado)?$/i.test(trimmed)) {
    return { number: '', title: '' };
  }
  const emDashParts = trimmed.split(/\s+[—–]\s+/);
  if (emDashParts.length >= 2) {
    return {
      number: emDashParts[0].trim(),
      title: emDashParts.slice(1).join(' — ').trim(),
    };
  }
  const prefixMatch = trimmed.match(
    /^(Cap\.?|Ch\.?|Cap[íi]tulo|Secci[óo]n)\s*(\d+[\w.]*)\s*(?:[:\-–—]\s*(.*))?$/i
  );
  if (prefixMatch) {
    return {
      number: `${prefixMatch[1]} ${prefixMatch[2]}`.trim(),
      title: (prefixMatch[3] ?? '').trim(),
    };
  }
  return { number: '', title: trimmed };
}

function formatChapterLabel(number: string, title: string): string {
  const num = number.trim();
  const t = title.trim();
  if (num && t) return `${num} — ${t}`;
  return num || t;
}

interface RenameTargetState {
  lines: ImportedLine[];
  isSingleEntry: boolean;
  sourceId: string;
  chapterNumber: string;
  chapterTitle: string;
}

interface DeleteTargetState {
  lines: ImportedLine[];
  displayLabel: string;
  totalMoves: number;
}

export function LineHierarchySelector({
  visibleLines,
  sources,
  currentLine,
  onSelectLine,
  onRenameLines,
  onDeleteLines,
}: LineHierarchySelectorProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [collapsedVolumes, setCollapsedVolumes] = useState<Set<string>>(() => new Set());
  const [collapsedChapters, setCollapsedChapters] = useState<Set<string>>(() => new Set());
  const [collapsedBranches, setCollapsedBranches] = useState<Set<string>>(() => new Set());
  const [renameTarget, setRenameTarget] = useState<RenameTargetState | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTargetState | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const renameTitleInputRef = useRef<HTMLInputElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const sourceMap = useMemo(() => {
    const map = new Map<string, BookSource>();
    for (const s of sources) map.set(s.id, s);
    return map;
  }, [sources]);

  const hierarchy = useMemo(
    () => buildHierarchyGroups(visibleLines, sources),
    [visibleLines, sources]
  );

  const normalizedQuery = useMemo(() => normalizeSearchText(query), [query]);

  const filteredHierarchy = useMemo(() => {
    if (!normalizedQuery) return hierarchy;

    const out: VolumeGroup[] = [];
    for (const vol of hierarchy) {
      const volMatches = normalizeSearchText(vol.label).includes(normalizedQuery);
      const nextChapters: ChapterGroup[] = [];

      for (const ch of vol.chapters) {
        const chMatches = normalizeSearchText(ch.chapterLabel).includes(normalizedQuery);
        if (volMatches || chMatches) {
          nextChapters.push(ch);
          continue;
        }
        const roots = filterBranchNodes(ch.roots, normalizedQuery);
        if (roots.length > 0) {
          nextChapters.push({
            ...ch,
            roots,
            totalCount: countBranchNodes(roots),
          });
        }
      }

      if (nextChapters.length > 0) {
        out.push({
          ...vol,
          chapters: nextChapters,
          totalCount: nextChapters.reduce((acc, ch) => acc + ch.totalCount, 0),
        });
      }
    }
    return out;
  }, [hierarchy, normalizedQuery]);

  // Focus search box when opening; allow Escape to close modals first, then tree
  useEffect(() => {
    if (!isOpen) return;
    const t = window.setTimeout(() => {
      if (!renameTarget && !deleteTarget) {
        searchInputRef.current?.focus();
      }
    }, 20);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (renameTarget || deleteTarget) return;
        setIsOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isOpen, renameTarget, deleteTarget]);

  // Modal Escape handling and focus management
  useEffect(() => {
    if (!renameTarget && !deleteTarget) return;
    const focusTimer = renameTarget
      ? window.setTimeout(() => renameTitleInputRef.current?.focus(), 20)
      : undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setRenameTarget(null);
        setDeleteTarget(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      if (focusTimer !== undefined) window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [renameTarget, deleteTarget]);

  // Ensure the active line's volume, chapter, and branch ancestors are expanded when opened
  useEffect(() => {
    if (!isOpen || !currentLine) return;
    const anc = collectAncestorKeys(hierarchy, currentLine.id);
    if (anc.volumeKeys.length > 0) {
      setCollapsedVolumes((prev) => {
        const next = new Set(prev);
        anc.volumeKeys.forEach((k) => next.delete(k));
        return next;
      });
    }
    if (anc.chapterKeys.length > 0) {
      setCollapsedChapters((prev) => {
        const next = new Set(prev);
        anc.chapterKeys.forEach((k) => next.delete(k));
        return next;
      });
    }
    if (anc.branchIds.length > 0) {
      setCollapsedBranches((prev) => {
        const next = new Set(prev);
        anc.branchIds.forEach((id) => next.delete(id));
        return next;
      });
    }
  }, [isOpen, currentLine, hierarchy]);

  const toggleSet = (setter: React.Dispatch<React.SetStateAction<Set<string>>>, key: string) => {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const openRenameForLines = (
    lines: ImportedLine[],
    rawLabel: string,
    isSingleEntry: boolean
  ) => {
    if (!lines.length || !onRenameLines) return;
    const parsed = parseChapterLabel(rawLabel);
    setRenameTarget({
      lines,
      isSingleEntry,
      sourceId: lines[0].sourceId,
      chapterNumber: parsed.number,
      chapterTitle: parsed.title,
    });
  };

  const openDeleteForLines = (lines: ImportedLine[], displayLabel: string) => {
    if (!lines.length || !onDeleteLines) return;
    const totalMoves = lines.reduce((sum, l) => sum + l.stats.totalMoves, 0);
    setDeleteTarget({
      lines,
      displayLabel,
      totalMoves,
    });
  };

  const handleConfirmRename = (e: React.FormEvent) => {
    e.preventDefault();
    if (!renameTarget || !onRenameLines) return;
    const chapterLabel = formatChapterLabel(
      renameTarget.chapterNumber,
      renameTarget.chapterTitle
    );
    if (!chapterLabel) return;
    onRenameLines(renameTarget.lines, {
      sourceId: renameTarget.sourceId,
      chapterNumber: renameTarget.chapterNumber.trim(),
      chapterTitle: renameTarget.chapterTitle.trim(),
      chapterLabel,
      isSingleEntry: renameTarget.isSingleEntry,
    });
    setRenameTarget(null);
  };

  const handleConfirmDelete = () => {
    if (!deleteTarget || !onDeleteLines) return;
    onDeleteLines(deleteTarget.lines, deleteTarget.displayLabel);
    setDeleteTarget(null);
  };

  const hasActions = Boolean(onRenameLines || onDeleteLines);

  const renderBranchNode = (node: BranchNode, depth: number) => {
    const isActive = currentLine?.id === node.line.id;
    const hasChildren = node.children.length > 0;
    const isCollapsed = !normalizedQuery && collapsedBranches.has(node.line.id);
    const containsActive = !isActive && isCollapsed && subtreeContainsLine(node, currentLine?.id);

    // Visual indentation cleanly capped so deep trees never squash labels
    const paddingLeftPx = 8 + Math.min(depth, 4) * 12;

    return (
      <div key={node.line.id}>
        <div
          className={`group flex items-center gap-0.5 rounded-[4px] pr-1 transition-colors ${
            isActive
              ? 'bg-[#C9A462]/18 text-[#F8EFE0]'
              : containsActive
                ? 'bg-white/[0.04] text-[#ECEEF2]'
                : 'text-[#C6CEDC] hover:bg-white/[0.05] hover:text-[#ECEEF2]'
          }`}
          style={{ paddingLeft: `${paddingLeftPx}px` }}
        >
          {hasChildren ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toggleSet(setCollapsedBranches, node.line.id);
              }}
              aria-label={isCollapsed ? 'Expandir subvariantes' : 'Colapsar subvariantes'}
              className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-[#6E778A] hover:bg-white/[0.08] hover:text-[#ECEEF2]"
            >
              {isCollapsed ? (
                <ChevronRight className="h-3 w-3" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-3 w-3" aria-hidden="true" />
              )}
            </button>
          ) : (
            <span className="inline-block h-4 w-4 shrink-0" aria-hidden="true">
              {depth > 0 && (
                <span className="mx-auto mt-[6px] block h-1 w-1 rounded-full bg-white/[0.16]" />
              )}
            </span>
          )}

          <button
            type="button"
            onClick={() => {
              onSelectLine(node.line);
              setIsOpen(false);
            }}
            className="flex min-w-0 flex-1 items-baseline justify-between gap-1.5 py-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#C9A462]/70"
          >
            <span
              className={`min-w-0 break-words text-[11.5px] leading-snug ${
                isActive ? 'font-semibold text-[#F8EFE0]' : ''
              }`}
            >
              {node.displayLabel}
            </span>
            <span className="shrink-0 font-mono text-[10px] tabular-nums text-[#677084]">
              {node.line.stats.totalMoves}
            </span>
          </button>

          {hasActions && (
            <div className="flex shrink-0 items-center gap-0.5 pl-0.5 opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
              {onRenameLines && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    openRenameForLines(
                      [node.line],
                      node.line.provenance.chapter || node.displayLabel,
                      true
                    );
                  }}
                  title="Renombrar o asignar capítulo"
                  aria-label={`Renombrar o asignar ${node.displayLabel}`}
                  className="rounded p-0.5 text-[#7C8699] transition-colors hover:bg-white/[0.1] hover:text-[#E8C98A] focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#C9A462]/70"
                >
                  <Pencil className="h-3 w-3" aria-hidden="true" />
                </button>
              )}
              {onDeleteLines && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    openDeleteForLines([node.line], node.displayLabel);
                  }}
                  title="Eliminar entrada"
                  aria-label={`Eliminar ${node.displayLabel}`}
                  className="rounded p-0.5 text-[#7C8699] transition-colors hover:bg-[#D9756C]/15 hover:text-[#F09A92] focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#D9756C]/70"
                >
                  <Trash2 className="h-3 w-3" aria-hidden="true" />
                </button>
              )}
            </div>
          )}
        </div>

        {hasChildren && !isCollapsed && (
          <div className="space-y-0.5">
            {node.children.map((child) => renderBranchNode(child, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  if (visibleLines.length === 0) {
    return (
      <p className="text-[11.5px] text-[#7C8699]">
        Sin líneas en las fuentes seleccionadas
      </p>
    );
  }

  const currentSource = currentLine ? sourceMap.get(currentLine.sourceId) : undefined;
  const currentTitle = currentLine ? getLineDisplayLabel(currentLine) : 'Elegir capítulo o línea';

  return (
    <div ref={containerRef} className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-[#8F98AB]">
          Capítulo / línea ({visibleLines.length})
        </span>
        {isOpen && (
          <button
            type="button"
            onClick={() => setIsOpen(false)}
            className="text-[10.5px] text-[#8F98AB] transition-colors hover:text-[#ECEEF2]"
          >
            Cerrar
          </button>
        )}
      </div>

      {/* Custom Dark-Mode Selector Trigger */}
      <button
        type="button"
        onClick={() => setIsOpen((v) => !v)}
        aria-expanded={isOpen}
        aria-haspopup="tree"
        className={`flex w-full items-start justify-between gap-2 rounded border px-2.5 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#C9A462]/70 ${
          isOpen
            ? 'border-[#C9A462]/55 bg-[#12151C] text-[#F4EBD7]'
            : 'border-white/[0.12] bg-[#0F1115] text-[#ECEEF2] hover:border-white/[0.22]'
        }`}
      >
        <span className="min-w-0 flex-1 break-words text-[12px] font-medium leading-snug">
          {currentTitle}
        </span>
        <ChevronDown
          className={`mt-0.5 h-3.5 w-3.5 shrink-0 text-[#8F98AB] transition-transform ${
            isOpen ? 'rotate-180 text-[#C9A462]' : ''
          }`}
          aria-hidden="true"
        />
      </button>

      {/* Quiet metadata summary under trigger */}
      {currentLine && !isOpen && (
        <button
          type="button"
          onClick={() => onSelectLine(currentLine)}
          className="flex w-full items-center gap-1.5 text-left text-[11px] text-[#8F98AB] transition-colors hover:text-[#C9A462]"
        >
          <span
            className="shrink-0 font-semibold"
            style={{ color: currentSource?.accentColor }}
          >
            {currentSource?.shortLabel ?? currentLine.sourceId}
          </span>
          <span className="text-[#4F5666]" aria-hidden="true">·</span>
          <span className="min-w-0 truncate">{currentLine.provenance.chapter}</span>
          <span className="text-[#4F5666]" aria-hidden="true">·</span>
          <span className="shrink-0 font-mono tabular-nums">
            {currentLine.stats.totalMoves} jug.
          </span>
        </button>
      )}

      {/* Inline Collapsible Hierarchical Tree (bounded height so move table stays visible below) */}
      {isOpen && (
        <div className="overflow-hidden rounded border border-white/[0.12] bg-[#0F1115] shadow-lg">
          {/* Quick filter input */}
          <div className="flex items-center gap-1.5 border-b border-white/[0.08] bg-[#13161C] px-2 py-1.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-[#6E778A]" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filtrar capítulo o variante..."
              className="min-w-0 flex-1 bg-transparent text-[11.5px] text-[#ECEEF2] placeholder:text-[#5F687B] focus:outline-none"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label="Limpiar filtro"
                className="rounded p-0.5 text-[#6E778A] hover:bg-white/[0.06] hover:text-[#ECEEF2]"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            )}
          </div>

          <div
            role="tree"
            aria-label="Árbol jerárquico de capítulos y variantes"
            className="study-scroll max-h-[240px] space-y-1 overflow-y-auto p-1.5"
          >
            {filteredHierarchy.length === 0 ? (
              <p className="px-2 py-3 text-center text-[11.5px] text-[#6E778A]">
                Sin coincidencias para "{query.trim()}"
              </p>
            ) : (
              filteredHierarchy.map((vol) => {
                const volCollapsed = !normalizedQuery && collapsedVolumes.has(vol.sourceId);
                return (
                  <div key={vol.sourceId} className="space-y-0.5">
                    {/* Level 1: Volume */}
                    <button
                      type="button"
                      onClick={() => toggleSet(setCollapsedVolumes, vol.sourceId)}
                      className="flex w-full items-center gap-1.5 rounded-[4px] bg-[#151820] px-1.5 py-1 text-left transition-colors hover:bg-[#1B202A]"
                    >
                      {volCollapsed ? (
                        <ChevronRight className="h-3 w-3 shrink-0 text-[#7C8699]" aria-hidden="true" />
                      ) : (
                        <ChevronDown className="h-3 w-3 shrink-0 text-[#7C8699]" aria-hidden="true" />
                      )}
                      <span
                        aria-hidden="true"
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: vol.accentColor ?? '#8F98AB' }}
                      />
                      <span className="min-w-0 flex-1 break-words text-[11px] font-semibold text-[#DCE1EC]">
                        {vol.label}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] tabular-nums text-[#677084]">
                        {vol.totalCount}
                      </span>
                    </button>

                    {!volCollapsed && (
                      <div className="space-y-0.5 pl-1.5">
                        {vol.chapters.map((ch) => {
                          const chCollapsed = !normalizedQuery && collapsedChapters.has(ch.key);
                          return (
                            <div key={ch.key} className="space-y-0.5">
                              {/* Level 2: Chapter */}
                              <div className="group flex items-center gap-0.5 rounded-[4px] pr-1 text-[#A9B2C3] transition-colors hover:bg-white/[0.04] hover:text-[#ECEEF2]">
                                <button
                                  type="button"
                                  onClick={() => toggleSet(setCollapsedChapters, ch.key)}
                                  className="flex min-w-0 flex-1 items-start gap-1 py-1 pl-1.5 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#C9A462]/70"
                                >
                                  {chCollapsed ? (
                                    <ChevronRight className="mt-0.5 h-3 w-3 shrink-0 text-[#677084]" aria-hidden="true" />
                                  ) : (
                                    <ChevronDown className="mt-0.5 h-3 w-3 shrink-0 text-[#677084]" aria-hidden="true" />
                                  )}
                                  <span className="min-w-0 flex-1 break-words text-[11.5px] font-medium leading-snug">
                                    {ch.chapterLabel}
                                  </span>
                                  <span className="mt-0.5 shrink-0 font-mono text-[10px] tabular-nums text-[#5D6678]">
                                    {ch.totalCount}
                                  </span>
                                </button>
                                {hasActions && (
                                  <div className="flex shrink-0 items-center gap-0.5 pl-0.5 opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
                                    {onRenameLines && (
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          openRenameForLines(
                                            ch.lines,
                                            ch.chapterLabel,
                                            ch.lines.length === 1
                                          );
                                        }}
                                        title="Renombrar o asignar capítulo"
                                        aria-label={`Renombrar o asignar capítulo ${ch.chapterLabel}`}
                                        className="rounded p-0.5 text-[#7C8699] transition-colors hover:bg-white/[0.1] hover:text-[#E8C98A] focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#C9A462]/70"
                                      >
                                        <Pencil className="h-3 w-3" aria-hidden="true" />
                                      </button>
                                    )}
                                    {onDeleteLines && (
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          openDeleteForLines(ch.lines, ch.chapterLabel);
                                        }}
                                        title="Eliminar capítulo"
                                        aria-label={`Eliminar capítulo ${ch.chapterLabel}`}
                                        className="rounded p-0.5 text-[#7C8699] transition-colors hover:bg-[#D9756C]/15 hover:text-[#F09A92] focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#D9756C]/70"
                                      >
                                        <Trash2 className="h-3 w-3" aria-hidden="true" />
                                      </button>
                                    )}
                                  </div>
                                )}
                              </div>

                              {/* Level 3+: Indented lines / subvariations */}
                              {!chCollapsed && (
                                <div className="space-y-0.5 pl-1">
                                  {ch.roots.map((rootNode) => renderBranchNode(rootNode, 0))}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* Rename / Assign Chapter Modal */}
      {renameTarget &&
        createPortal(
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-[2px]"
            role="dialog"
            aria-modal="true"
            aria-labelledby="rename-chapter-modal-title"
            onClick={() => setRenameTarget(null)}
          >
            <form
              onSubmit={handleConfirmRename}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-md rounded-lg border border-white/[0.12] bg-[#161920] p-5 shadow-2xl"
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2
                    id="rename-chapter-modal-title"
                    className="font-serif text-[16px] font-semibold text-[#ECEEF2]"
                  >
                    Renombrar o asignar capítulo
                  </h2>
                  <p className="mt-0.5 text-[12px] text-[#8F98AB]">
                    Se guardará en la vista actual y en IndexedDB.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setRenameTarget(null)}
                  aria-label="Cerrar diálogo"
                  className="rounded p-1 text-[#7C8699] transition-colors hover:bg-white/[0.06] hover:text-[#ECEEF2]"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>

              <div className="mt-4 space-y-3">
                <div>
                  <label
                    htmlFor="rename-chapter-volume"
                    className="mb-1 block text-[11.5px] font-medium text-[#A9B2C3]"
                  >
                    Volumen / fuente
                  </label>
                  <select
                    id="rename-chapter-volume"
                    value={renameTarget.sourceId}
                    onChange={(e) =>
                      setRenameTarget((prev) =>
                        prev ? { ...prev, sourceId: e.target.value } : null
                      )
                    }
                    className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2.5 py-2 text-[12.5px] text-[#ECEEF2] focus:border-[#C9A462]/60 focus:outline-none"
                  >
                    {sources.map((src) => (
                      <option key={src.id} value={src.id}>
                        {src.volume || src.shortLabel || src.title}
                        {src.title && src.volume && src.title !== src.volume ? ` — ${src.title}` : ''}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-[120px_minmax(0,1fr)]">
                  <div>
                    <label
                      htmlFor="rename-chapter-number"
                      className="mb-1 block text-[11.5px] font-medium text-[#A9B2C3]"
                    >
                      Número
                    </label>
                    <input
                      id="rename-chapter-number"
                      type="text"
                      value={renameTarget.chapterNumber}
                      onChange={(e) =>
                        setRenameTarget((prev) =>
                          prev ? { ...prev, chapterNumber: e.target.value } : null
                        )
                      }
                      placeholder="Cap. 1"
                      className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2.5 py-2 text-[12.5px] text-[#ECEEF2] placeholder:text-[#5F687B] focus:border-[#C9A462]/60 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="rename-chapter-title"
                      className="mb-1 block text-[11.5px] font-medium text-[#A9B2C3]"
                    >
                      Título
                    </label>
                    <input
                      ref={renameTitleInputRef}
                      id="rename-chapter-title"
                      type="text"
                      value={renameTarget.chapterTitle}
                      onChange={(e) =>
                        setRenameTarget((prev) =>
                          prev ? { ...prev, chapterTitle: e.target.value } : null
                        )
                      }
                      placeholder="Ej. Karpov 1"
                      className="w-full rounded border border-white/[0.12] bg-[#0F1115] px-2.5 py-2 text-[12.5px] text-[#ECEEF2] placeholder:text-[#5F687B] focus:border-[#C9A462]/60 focus:outline-none"
                    />
                  </div>
                </div>

                {formatChapterLabel(renameTarget.chapterNumber, renameTarget.chapterTitle) && (
                  <p className="rounded border border-white/[0.08] bg-[#0F1115] px-2.5 py-1.5 text-[11.5px] text-[#9BA4B6]">
                    Resultado:{' '}
                    <span className="font-medium text-[#ECEEF2]">
                      {formatChapterLabel(renameTarget.chapterNumber, renameTarget.chapterTitle)}
                    </span>
                  </p>
                )}
              </div>

              <div className="mt-5 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setRenameTarget(null)}
                  className="rounded border border-white/[0.12] px-3 py-1.5 text-[12px] font-medium text-[#B8C0CF] transition-colors hover:bg-white/[0.05] hover:text-[#ECEEF2]"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={
                    !formatChapterLabel(renameTarget.chapterNumber, renameTarget.chapterTitle)
                  }
                  className="rounded bg-[#C9A462] px-3.5 py-1.5 text-[12px] font-semibold text-[#111318] transition-colors hover:bg-[#D8B677] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  Guardar cambios
                </button>
              </div>
            </form>
          </div>,
          document.body
        )}

      {/* Delete Confirmation Modal */}
      {deleteTarget &&
        createPortal(
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-[2px]"
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-chapter-modal-title"
            onClick={() => setDeleteTarget(null)}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-sm rounded-lg border border-white/[0.12] bg-[#161920] p-5 shadow-2xl"
            >
              <h2
                id="delete-chapter-modal-title"
                className="font-serif text-[16px] font-semibold text-[#ECEEF2]"
              >
                ¿Eliminar este capítulo y sus {deleteTarget.totalMoves}{' '}
                {deleteTarget.totalMoves === 1 ? 'jugada' : 'jugadas'}?
              </h2>
              <p className="mt-2 break-words text-[12.5px] font-medium text-[#D2D8E4]">
                {deleteTarget.displayLabel}
              </p>
              <p className="mt-1 text-[11.5px] leading-relaxed text-[#8F98AB]">
                Se borrará de forma permanente de la vista actual y de IndexedDB.
              </p>

              <div className="mt-5 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setDeleteTarget(null)}
                  className="rounded border border-white/[0.12] px-3 py-1.5 text-[12px] font-medium text-[#B8C0CF] transition-colors hover:bg-white/[0.05] hover:text-[#ECEEF2]"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  onClick={handleConfirmDelete}
                  className="rounded bg-[#C95C54] px-3.5 py-1.5 text-[12px] font-semibold text-[#FBF4F3] transition-colors hover:bg-[#D96B63]"
                >
                  Eliminar
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
