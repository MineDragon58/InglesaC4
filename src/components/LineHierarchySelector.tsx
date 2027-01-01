import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Pencil,
  Search,
  Trash2,
  X,
} from 'lucide-react';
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
  familyLabel: string;
  lines: ImportedLine[];
  roots: BranchNode[];
  totalCount: number;
}

interface FamilyGroup {
  key: string;
  label: string;
  defaultLabel: string;
  chapters: ChapterGroup[];
  chapterCount: number;
  totalCount: number;
}

const FAMILY_PREFS_STORAGE_KEY = 'line_hierarchy_family_prefs_v1';

interface FamilyPrefs {
  customLabels: Record<string, string>;
  orderByVolume: Record<string, string[]>;
}

function loadFamilyPrefs(): FamilyPrefs {
  if (typeof window === 'undefined') {
    return { customLabels: {}, orderByVolume: {} };
  }
  try {
    const raw = window.localStorage.getItem(FAMILY_PREFS_STORAGE_KEY);
    if (!raw) return { customLabels: {}, orderByVolume: {} };
    const parsed = JSON.parse(raw) as Partial<FamilyPrefs> | null;
    const customLabels: Record<string, string> = {};
    if (parsed?.customLabels && typeof parsed.customLabels === 'object') {
      for (const [k, v] of Object.entries(parsed.customLabels)) {
        if (typeof v === 'string' && v.trim()) {
          customLabels[k] = v.trim();
        }
      }
    }
    const orderByVolume: Record<string, string[]> = {};
    if (parsed?.orderByVolume && typeof parsed.orderByVolume === 'object') {
      for (const [k, v] of Object.entries(parsed.orderByVolume)) {
        if (Array.isArray(v)) {
          orderByVolume[k] = v.filter((item): item is string => typeof item === 'string');
        }
      }
    }
    return { customLabels, orderByVolume };
  } catch {
    return { customLabels: {}, orderByVolume: {} };
  }
}

function saveFamilyPrefs(prefs: FamilyPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(FAMILY_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

interface VolumeGroup {
  sourceId: string;
  label: string;
  accentColor?: string;
  chapters: ChapterGroup[];
  families: FamilyGroup[];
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

/**
 * Deduces a presentation-only family/variant group label from a chapter title:
 * - Ignores leading "Cap. X —" prefix and parenthetical details "(...)"
 * - Strips trailing part/sequence numbers (e.g. "1", "2", "II", "Parte 2")
 * - Preserves single-chapter variants with a clear name as their own group
 * - Falls back to "Otros" only when no meaningful variant name exists
 */
function extractChapterFamilyName(chapterLabel: string): string {
  const { title } = parseChapterLabel(chapterLabel);
  const rawBase = title
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!rawBase || /^(?:sin cap[íi]tulo(?:\s+asignado)?|otros?)$/i.test(rawBase)) {
    return 'Otros';
  }

  // Strip trailing part/index markers (e.g. "Karpov 1", "Rossolimo II", "Keres, Parte 2")
  const withoutTrailingIndex = rawBase
    .replace(/\s*(?:[-–—,:]\s*)?(?:parte|part|pt\.?)?\s*(?:\d+[a-z]?|[IVXLCDM]+)\s*$/i, '')
    .trim();

  // Keep the primary family segment before ":", ",", "/", or spaced dashes (preserving hyphenated names like "Anti-Siciliana")
  const candidate = (
    withoutTrailingIndex.split(/\s*(?::|,|\/|\s[-–—]\s)\s*/)[0] ?? withoutTrailingIndex
  )
    .replace(/\s*(?:[-–—,:]\s*)?(?:parte|part|pt\.?)?\s*(?:\d+[a-z]?|[IVXLCDM]+)\s*$/i, '')
    .trim();

  if (!candidate || /^\d+$/.test(candidate)) {
    return 'Otros';
  }

  return candidate;
}

function buildFamilyGroups(sourceId: string, chapters: ChapterGroup[]): FamilyGroup[] {
  const buckets = new Map<
    string,
    { label: string; chapters: ChapterGroup[]; totalCount: number }
  >();

  for (const ch of chapters) {
    const rawLabel = extractChapterFamilyName(ch.chapterLabel);
    const normKey = normalizeSearchText(rawLabel) || 'otros';
    const existing = buckets.get(normKey);
    if (existing) {
      existing.chapters.push(ch);
      existing.totalCount += ch.totalCount;
    } else {
      buckets.set(normKey, {
        label: rawLabel,
        chapters: [ch],
        totalCount: ch.totalCount,
      });
    }
  }

  return Array.from(buckets.entries())
    .sort(([keyA, a], [keyB, b]) => {
      if (keyA === 'otros' && keyB !== 'otros') return 1;
      if (keyB === 'otros' && keyA !== 'otros') return -1;
      return naturalCompare(a.label, b.label);
    })
    .map(([normKey, bucket]) => ({
      key: `${sourceId}::fam::${normKey}`,
      label: bucket.label,
      defaultLabel: bucket.label,
      chapters: bucket.chapters,
      chapterCount: bucket.chapters.length,
      totalCount: bucket.totalCount,
    }));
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
        familyLabel: extractChapterFamilyName(chapterLabel),
        lines: chLines,
        roots: buildBranchTree(chLines),
        totalCount: chLines.length,
      }));

    const families = buildFamilyGroups(sourceId, chapters);

    volumes.push({
      sourceId,
      label: src?.volume || src?.shortLabel || src?.title || sourceId,
      accentColor: src?.accentColor,
      chapters,
      families,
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
): { volumeKeys: string[]; familyKeys: string[]; chapterKeys: string[]; branchIds: string[] } {
  const volumeKeys: string[] = [];
  const familyKeys: string[] = [];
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
    for (const fam of vol.families) {
      for (const ch of fam.chapters) {
        if (searchBranches(ch.roots, [])) {
          volumeKeys.push(vol.sourceId);
          familyKeys.push(fam.key);
          chapterKeys.push(ch.key);
          return { volumeKeys, familyKeys, chapterKeys, branchIds };
        }
      }
    }
  }

  return { volumeKeys, familyKeys, chapterKeys, branchIds };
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
  const [familyOpenOverrides, setFamilyOpenOverrides] = useState<Map<string, boolean>>(
    () => new Map()
  );
  const [expandedChapters, setExpandedChapters] = useState<Set<string>>(() => new Set());
  const [collapsedBranches, setCollapsedBranches] = useState<Set<string>>(() => new Set());
  const [renameTarget, setRenameTarget] = useState<RenameTargetState | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTargetState | null>(null);
  const [familyPrefs, setFamilyPrefs] = useState<FamilyPrefs>(() => loadFamilyPrefs());
  const [editingFamilyKey, setEditingFamilyKey] = useState<string | null>(null);
  const [editingFamilyDraft, setEditingFamilyDraft] = useState('');
  const [draggedFamily, setDraggedFamily] = useState<{
    volumeId: string;
    familyKey: string;
  } | null>(null);
  const [dragOverFamilyKey, setDragOverFamilyKey] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const renameTitleInputRef = useRef<HTMLInputElement | null>(null);
  const familyRenameInputRef = useRef<HTMLInputElement | null>(null);
  const editingFamilyKeyRef = useRef<string | null>(null);
  editingFamilyKeyRef.current = editingFamilyKey;
  const containerRef = useRef<HTMLDivElement | null>(null);

  const baseHierarchy = useMemo(
    () => buildHierarchyGroups(visibleLines, sources),
    [visibleLines, sources]
  );

  const hierarchy = useMemo(() => {
    return baseHierarchy.map((vol) => {
      const savedOrder = familyPrefs.orderByVolume[vol.sourceId];
      const orderIndex = new Map<string, number>();
      if (savedOrder) {
        savedOrder.forEach((key, idx) => {
          if (!orderIndex.has(key)) orderIndex.set(key, idx);
        });
      }

      const families = vol.families
        .map((fam) => {
          const custom = familyPrefs.customLabels[fam.key]?.trim();
          return custom ? { ...fam, label: custom } : fam;
        })
        .sort((a, b) => {
          const idxA = orderIndex.get(a.key);
          const idxB = orderIndex.get(b.key);
          if (idxA !== undefined && idxB !== undefined) return idxA - idxB;
          if (idxA !== undefined) return -1;
          if (idxB !== undefined) return 1;
          return 0;
        });

      return { ...vol, families };
    });
  }, [baseHierarchy, familyPrefs]);

  const activeAncestors = useMemo(
    () => (currentLine ? collectAncestorKeys(hierarchy, currentLine.id) : null),
    [hierarchy, currentLine]
  );
  const activeFamilyKeySet = useMemo(
    () => new Set(activeAncestors?.familyKeys ?? []),
    [activeAncestors]
  );

  const normalizedQuery = useMemo(() => normalizeSearchText(query), [query]);

  const filteredHierarchy = useMemo(() => {
    if (!normalizedQuery) return hierarchy;

    const out: VolumeGroup[] = [];
    for (const vol of hierarchy) {
      const volMatches = normalizeSearchText(vol.label).includes(normalizedQuery);
      const nextFamilies: FamilyGroup[] = [];
      const nextChaptersAll: ChapterGroup[] = [];

      for (const fam of vol.families) {
        const famMatches = normalizeSearchText(fam.label).includes(normalizedQuery);
        const nextFamChapters: ChapterGroup[] = [];

        for (const ch of fam.chapters) {
          const chMatches = normalizeSearchText(ch.chapterLabel).includes(normalizedQuery);
          if (volMatches || famMatches || chMatches) {
            nextFamChapters.push(ch);
            continue;
          }
          const roots = filterBranchNodes(ch.roots, normalizedQuery);
          if (roots.length > 0) {
            nextFamChapters.push({
              ...ch,
              roots,
              totalCount: countBranchNodes(roots),
            });
          }
        }

        if (nextFamChapters.length > 0) {
          nextFamilies.push({
            ...fam,
            chapters: nextFamChapters,
            chapterCount: nextFamChapters.length,
            totalCount: nextFamChapters.reduce((acc, ch) => acc + ch.totalCount, 0),
          });
          nextChaptersAll.push(...nextFamChapters);
        }
      }

      if (nextFamilies.length > 0) {
        out.push({
          ...vol,
          chapters: nextChaptersAll,
          families: nextFamilies,
          totalCount: nextChaptersAll.reduce((acc, ch) => acc + ch.totalCount, 0),
        });
      }
    }
    return out;
  }, [hierarchy, normalizedQuery]);

  useEffect(() => {
    saveFamilyPrefs(familyPrefs);
  }, [familyPrefs]);

  useEffect(() => {
    if (!editingFamilyKey) return;
    const t = window.setTimeout(() => {
      familyRenameInputRef.current?.focus();
      familyRenameInputRef.current?.select();
    }, 10);
    return () => window.clearTimeout(t);
  }, [editingFamilyKey]);

  // Focus search box when opening; allow Escape to close modals/inline edit first, then tree
  useEffect(() => {
    if (!isOpen) {
      setFamilyOpenOverrides(new Map());
      setExpandedChapters(new Set());
      setEditingFamilyKey(null);
      setEditingFamilyDraft('');
      setDraggedFamily(null);
      setDragOverFamilyKey(null);
      return;
    }
    const t = window.setTimeout(() => {
      if (!renameTarget && !deleteTarget && !editingFamilyKeyRef.current) {
        searchInputRef.current?.focus();
      }
    }, 20);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (renameTarget || deleteTarget) return;
        if (editingFamilyKeyRef.current) {
          e.stopPropagation();
          setEditingFamilyKey(null);
          setEditingFamilyDraft('');
          return;
        }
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

  const toggleSet = (setter: React.Dispatch<React.SetStateAction<Set<string>>>, key: string) => {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const isFamilyExpanded = (fam: FamilyGroup): boolean => {
    if (normalizedQuery) return true;
    return familyOpenOverrides.get(fam.key) === true;
  };

  const toggleFamily = (fam: FamilyGroup) => {
    const currentlyExpanded = isFamilyExpanded(fam);
    setFamilyOpenOverrides((prev) => {
      const next = new Map(prev);
      next.set(fam.key, !currentlyExpanded);
      return next;
    });
  };

  const startFamilyRename = (fam: FamilyGroup) => {
    setEditingFamilyKey(fam.key);
    setEditingFamilyDraft(fam.label);
  };

  const cancelFamilyRename = () => {
    setEditingFamilyKey(null);
    setEditingFamilyDraft('');
  };

  const saveFamilyRename = (fam: FamilyGroup) => {
    const trimmed = editingFamilyDraft.trim();
    setFamilyPrefs((prev) => {
      const nextLabels = { ...prev.customLabels };
      if (!trimmed || trimmed === fam.defaultLabel) {
        delete nextLabels[fam.key];
      } else {
        nextLabels[fam.key] = trimmed;
      }
      return { ...prev, customLabels: nextLabels };
    });
    setEditingFamilyKey(null);
    setEditingFamilyDraft('');
  };

  const moveFamily = (volumeId: string, familyKey: string, direction: 'up' | 'down') => {
    const vol = hierarchy.find((v) => v.sourceId === volumeId);
    if (!vol) return;
    const keys = vol.families.map((f) => f.key);
    const idx = keys.indexOf(familyKey);
    if (idx < 0) return;
    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= keys.length) return;
    const nextKeys = [...keys];
    const [moved] = nextKeys.splice(idx, 1);
    nextKeys.splice(targetIdx, 0, moved);
    setFamilyPrefs((prev) => ({
      ...prev,
      orderByVolume: {
        ...prev.orderByVolume,
        [volumeId]: nextKeys,
      },
    }));
  };

  const dropFamilyOnTarget = (volumeId: string, sourceKey: string, targetKey: string) => {
    if (sourceKey === targetKey) return;
    const vol = hierarchy.find((v) => v.sourceId === volumeId);
    if (!vol) return;
    const keys = vol.families.map((f) => f.key);
    const fromIdx = keys.indexOf(sourceKey);
    const toIdx = keys.indexOf(targetKey);
    if (fromIdx < 0 || toIdx < 0) return;
    const nextKeys = [...keys];
    const [moved] = nextKeys.splice(fromIdx, 1);
    nextKeys.splice(toIdx, 0, moved);
    setFamilyPrefs((prev) => ({
      ...prev,
      orderByVolume: {
        ...prev.orderByVolume,
        [volumeId]: nextKeys,
      },
    }));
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
            <div className="flex shrink-0 items-center gap-0.5 pl-0.5 opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 max-md:opacity-100">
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

  const currentTitle = currentLine ? getLineDisplayLabel(currentLine) : 'Elegir capítulo o línea';

  return (
    <div ref={containerRef} className="space-y-1 max-md:w-full max-md:max-w-full">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate text-[11px] font-medium text-[#8F98AB]">
          Capítulo / línea ({visibleLines.length})
          {currentLine && (
            <>
              <span className="mx-1 text-[#4F5666]" aria-hidden="true">·</span>
              <span className="font-mono text-[10.5px] font-normal tabular-nums text-[#7C8699]">
                {currentLine.stats.totalMoves} jug.
              </span>
            </>
          )}
        </span>
        {isOpen && (
          <button
            type="button"
            onClick={() => setIsOpen(false)}
            className="shrink-0 text-[10.5px] text-[#8F98AB] transition-colors hover:text-[#ECEEF2]"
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
        className={`flex w-full items-start justify-between gap-2 rounded border px-2.5 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#C9A462]/70 max-md:min-h-[40px] max-md:items-center ${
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

      {/* Inline Collapsible Hierarchical Tree (bounded height so move table stays visible below) */}
      {isOpen && (
        <div className="overflow-hidden rounded border border-white/[0.12] bg-[#0F1115] shadow-lg max-md:relative max-md:z-30 max-md:w-full max-md:max-w-full">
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
            className="study-scroll max-h-[280px] space-y-1 overflow-y-auto p-1.5 max-md:max-h-[55vh] max-md:overflow-x-hidden"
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
                        {vol.families.map((fam, famIdx) => {
                          const famExpanded = isFamilyExpanded(fam);
                          const isActiveFam = activeFamilyKeySet.has(fam.key);
                          const isEditingFam = editingFamilyKey === fam.key;
                          const canReorderFam = !normalizedQuery && vol.families.length > 1;
                          const isDragOverFam =
                            dragOverFamilyKey === fam.key &&
                            draggedFamily?.volumeId === vol.sourceId &&
                            draggedFamily.familyKey !== fam.key;
                          return (
                            <div key={fam.key} className="space-y-0.5">
                              {/* Level 2: Family / Variant Group */}
                              <div
                                draggable={canReorderFam && !isEditingFam}
                                onDragStart={(e) => {
                                  if (!canReorderFam || isEditingFam) return;
                                  setDraggedFamily({ volumeId: vol.sourceId, familyKey: fam.key });
                                  e.dataTransfer.effectAllowed = 'move';
                                  e.dataTransfer.setData('text/plain', fam.key);
                                }}
                                onDragOver={(e) => {
                                  if (
                                    !canReorderFam ||
                                    !draggedFamily ||
                                    draggedFamily.volumeId !== vol.sourceId ||
                                    draggedFamily.familyKey === fam.key
                                  ) {
                                    return;
                                  }
                                  e.preventDefault();
                                  e.dataTransfer.dropEffect = 'move';
                                  if (dragOverFamilyKey !== fam.key) {
                                    setDragOverFamilyKey(fam.key);
                                  }
                                }}
                                onDragLeave={() => {
                                  if (dragOverFamilyKey === fam.key) {
                                    setDragOverFamilyKey(null);
                                  }
                                }}
                                onDrop={(e) => {
                                  if (
                                    !canReorderFam ||
                                    !draggedFamily ||
                                    draggedFamily.volumeId !== vol.sourceId
                                  ) {
                                    return;
                                  }
                                  e.preventDefault();
                                  dropFamilyOnTarget(vol.sourceId, draggedFamily.familyKey, fam.key);
                                  setDraggedFamily(null);
                                  setDragOverFamilyKey(null);
                                }}
                                onDragEnd={() => {
                                  setDraggedFamily(null);
                                  setDragOverFamilyKey(null);
                                }}
                                className={`group/fam flex items-center gap-0.5 rounded-[4px] pr-1 transition-colors ${
                                  isDragOverFam
                                    ? 'bg-[#C9A462]/[0.12] ring-1 ring-[#C9A462]/60'
                                    : isActiveFam
                                      ? 'bg-[#C9A462]/[0.08] text-[#E8D2A7] hover:bg-[#C9A462]/[0.12]'
                                      : 'text-[#C4CCD9] hover:bg-white/[0.05] hover:text-[#ECEEF2]'
                                } ${draggedFamily?.familyKey === fam.key ? 'opacity-50' : ''}`}
                              >
                                {isEditingFam ? (
                                  <div className="flex min-w-0 flex-1 items-center gap-1 px-1.5 py-0.5">
                                    <input
                                      ref={familyRenameInputRef}
                                      type="text"
                                      value={editingFamilyDraft}
                                      onChange={(e) => setEditingFamilyDraft(e.target.value)}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter') {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          saveFamilyRename(fam);
                                        } else if (e.key === 'Escape') {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          cancelFamilyRename();
                                        }
                                      }}
                                      placeholder={fam.defaultLabel}
                                      title="Vacío para restaurar el nombre automático"
                                      aria-label={`Nuevo nombre para el grupo ${fam.defaultLabel}`}
                                      className="min-w-0 flex-1 rounded-[3px] border border-[#C9A462]/60 bg-[#0F1115] px-1.5 py-0.5 text-[11px] font-medium text-[#ECEEF2] placeholder-[#5D6678] focus:border-[#C9A462] focus:outline-none"
                                    />
                                    <button
                                      type="button"
                                      onMouseDown={(e) => e.preventDefault()}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        saveFamilyRename(fam);
                                      }}
                                      title="Guardar nombre (Enter)"
                                      aria-label="Guardar nombre del grupo"
                                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[3px] text-[#C9A462] transition-colors hover:bg-[#C9A462]/15"
                                    >
                                      <Check className="h-3 w-3" aria-hidden="true" />
                                    </button>
                                    <button
                                      type="button"
                                      onMouseDown={(e) => e.preventDefault()}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        cancelFamilyRename();
                                      }}
                                      title="Cancelar (Esc)"
                                      aria-label="Cancelar edición de nombre"
                                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[3px] text-[#8F98AB] transition-colors hover:bg-white/[0.08] hover:text-[#ECEEF2]"
                                    >
                                      <X className="h-3 w-3" aria-hidden="true" />
                                    </button>
                                  </div>
                                ) : (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() => toggleFamily(fam)}
                                      className="flex min-w-0 flex-1 items-center gap-1 py-1 pl-1.5 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#C9A462]/70"
                                    >
                                      {famExpanded ? (
                                        <ChevronDown className="h-3 w-3 shrink-0 text-[#7C8699]" aria-hidden="true" />
                                      ) : (
                                        <ChevronRight className="h-3 w-3 shrink-0 text-[#7C8699]" aria-hidden="true" />
                                      )}
                                      <span className="min-w-0 flex-1 break-words text-[11px] font-semibold leading-snug">
                                        {fam.label}
                                      </span>
                                      <span className="shrink-0 font-mono text-[9.5px] tabular-nums text-[#677084]">
                                        {fam.chapterCount} cap.{fam.totalCount !== fam.chapterCount ? ` · ${fam.totalCount}` : ''}
                                      </span>
                                    </button>
                                    <div className="flex shrink-0 items-center gap-0.5 pl-0.5 opacity-100 transition-opacity sm:opacity-0 sm:group-hover/fam:opacity-100 sm:group-focus-within/fam:opacity-100 max-md:opacity-100">
                                      {canReorderFam && (
                                        <>
                                          <button
                                            type="button"
                                            disabled={famIdx === 0}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              moveFamily(vol.sourceId, fam.key, 'up');
                                            }}
                                            title="Subir grupo"
                                            aria-label={`Subir grupo ${fam.label}`}
                                            className="flex h-5 w-5 items-center justify-center rounded-[3px] text-[#7C8699] transition-colors hover:bg-white/[0.08] hover:text-[#ECEEF2] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#C9A462]/70 disabled:pointer-events-none disabled:opacity-30"
                                          >
                                            <ArrowUp className="h-2.5 w-2.5" aria-hidden="true" />
                                          </button>
                                          <button
                                            type="button"
                                            disabled={famIdx === vol.families.length - 1}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              moveFamily(vol.sourceId, fam.key, 'down');
                                            }}
                                            title="Bajar grupo"
                                            aria-label={`Bajar grupo ${fam.label}`}
                                            className="flex h-5 w-5 items-center justify-center rounded-[3px] text-[#7C8699] transition-colors hover:bg-white/[0.08] hover:text-[#ECEEF2] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#C9A462]/70 disabled:pointer-events-none disabled:opacity-30"
                                          >
                                            <ArrowDown className="h-2.5 w-2.5" aria-hidden="true" />
                                          </button>
                                        </>
                                      )}
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          startFamilyRename(fam);
                                        }}
                                        title={
                                          fam.label !== fam.defaultLabel
                                            ? `Renombrar grupo (auto: ${fam.defaultLabel})`
                                            : 'Renombrar grupo'
                                        }
                                        aria-label={`Renombrar grupo ${fam.label}`}
                                        className="flex h-5 w-5 items-center justify-center rounded-[3px] text-[#7C8699] transition-colors hover:bg-white/[0.08] hover:text-[#ECEEF2] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#C9A462]/70"
                                      >
                                        <Pencil className="h-2.5 w-2.5" aria-hidden="true" />
                                      </button>
                                    </div>
                                  </>
                                )}
                              </div>

                              {/* Level 3: Chapters inside this family */}
                              {famExpanded && (
                                <div className="space-y-0.5 pl-2">
                                  {fam.chapters.map((ch) => {
                                    const isSingleEntryChapter =
                                      ch.lines.length === 1 &&
                                      ch.totalCount === 1 &&
                                      ch.roots.length === 1 &&
                                      ch.roots[0].children.length === 0;

                                    if (isSingleEntryChapter) {
                                      const singleNode = ch.roots[0];
                                      const isActiveSingle = currentLine?.id === singleNode.line.id;
                                      return (
                                        <div
                                          key={ch.key}
                                          className={`group flex items-center gap-0.5 rounded-[4px] pr-1 transition-colors ${
                                            isActiveSingle
                                              ? 'bg-[#C9A462]/18 text-[#F8EFE0]'
                                              : 'text-[#C6CEDC] hover:bg-white/[0.05] hover:text-[#ECEEF2]'
                                          }`}
                                        >
                                          <button
                                            type="button"
                                            onClick={() => {
                                              onSelectLine(singleNode.line);
                                              setIsOpen(false);
                                            }}
                                            className="flex min-w-0 flex-1 items-start gap-1 py-1 pl-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#C9A462]/70"
                                          >
                                            <span
                                              className="mt-0.5 flex h-3 w-3 shrink-0 items-center justify-center"
                                              aria-hidden="true"
                                            >
                                              <span
                                                className={`h-1 w-1 rounded-full ${
                                                  isActiveSingle ? 'bg-[#C9A462]' : 'bg-white/[0.2]'
                                                }`}
                                              />
                                            </span>
                                            <span
                                              className={`min-w-0 flex-1 break-words text-[11.5px] leading-snug ${
                                                isActiveSingle ? 'font-semibold text-[#F8EFE0]' : 'font-medium'
                                              }`}
                                            >
                                              {ch.chapterLabel}
                                            </span>
                                            <span className="mt-0.5 shrink-0 font-mono text-[10px] tabular-nums text-[#677084]">
                                              {singleNode.line.stats.totalMoves}
                                            </span>
                                          </button>
                                          {hasActions && (
                                            <div className="flex shrink-0 items-center gap-0.5 pl-0.5 opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 max-md:opacity-100">
                                              {onRenameLines && (
                                                <button
                                                  type="button"
                                                  onClick={(e) => {
                                                    e.stopPropagation();
                                                    openRenameForLines(
                                                      [singleNode.line],
                                                      ch.chapterLabel,
                                                      true
                                                    );
                                                  }}
                                                  title="Renombrar o asignar capítulo"
                                                  aria-label={`Renombrar o asignar ${ch.chapterLabel}`}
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
                                                    openDeleteForLines([singleNode.line], ch.chapterLabel);
                                                  }}
                                                  title="Eliminar entrada"
                                                  aria-label={`Eliminar ${ch.chapterLabel}`}
                                                  className="rounded p-0.5 text-[#7C8699] transition-colors hover:bg-[#D9756C]/15 hover:text-[#F09A92] focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#D9756C]/70"
                                                >
                                                  <Trash2 className="h-3 w-3" aria-hidden="true" />
                                                </button>
                                              )}
                                            </div>
                                          )}
                                        </div>
                                      );
                                    }

                                    const chCollapsed = !normalizedQuery && !expandedChapters.has(ch.key);
                                    return (
                                      <div key={ch.key} className="space-y-0.5">
                                        <div className="group flex items-center gap-0.5 rounded-[4px] pr-1 text-[#A9B2C3] transition-colors hover:bg-white/[0.04] hover:text-[#ECEEF2]">
                                          <button
                                            type="button"
                                            onClick={() => toggleSet(setExpandedChapters, ch.key)}
                                            className="flex min-w-0 flex-1 items-start gap-1 py-1 pl-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#C9A462]/70"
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
                                            <div className="flex shrink-0 items-center gap-0.5 pl-0.5 opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 max-md:opacity-100">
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

                                        {/* Level 4+: Indented lines / subvariations */}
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
              className="mobile-modal-fit w-full max-w-md rounded-lg border border-white/[0.12] bg-[#161920] p-5 shadow-2xl max-md:p-4"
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
              className="mobile-modal-fit w-full max-w-sm rounded-lg border border-white/[0.12] bg-[#161920] p-5 shadow-2xl max-md:p-4"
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
