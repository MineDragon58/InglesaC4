import type { BookSource, ChapterRecord, ImportedLine, VariationNode } from '../types/database';
import { normalizeFen } from './chessUtils';

export interface SearchFilterState {
  volumeId: string; // 'all' or BookSource.id
  chapterKey: string; // 'all' or chapter key
  query: string;
  positionFen: string | null; // normalized 4-field FEN when active
}

export interface SearchChapterOption {
  key: string;
  volumeId: string;
  label: string;
}

export type SearchMatchKind = 'position' | 'comment' | 'header' | 'chapter';

export interface SearchResultItem {
  key: string;
  line: ImportedLine;
  targetNode: VariationNode | null;
  volumeId: string;
  volumeLabel: string;
  volumeAccent: string;
  chapterKey: string;
  chapterLabel: string;
  eventLabel: string;
  pageLabel: string;
  moveLabel: string | null;
  matchKind: SearchMatchKind;
  snippet: string;
  highlightTerm: string;
}

interface IndexedComment {
  text: string;
  normalized: string;
  node: VariationNode | null;
  moveLabel: string | null;
}

interface IndexedNodePosition {
  normalizedFen: string;
  node: VariationNode | null;
  moveLabel: string;
  isMainline: boolean;
  pathPreview: string;
}

export interface IndexedSearchLine {
  line: ImportedLine;
  volumeId: string;
  volumeLabel: string;
  volumeAccent: string;
  chapterKey: string;
  chapterLabel: string;
  eventLabel: string;
  pageLabel: string;
  normalizedHeaderText: string;
  normalizedChapterText: string;
  mainlinePreview: string;
  comments: IndexedComment[];
  positionsByFen: Map<string, IndexedNodePosition>;
}

export interface SearchIndex {
  lines: IndexedSearchLine[];
  volumes: Array<{ id: string; label: string; accentColor: string }>;
  chaptersByVolume: Map<string, SearchChapterOption[]>;
  allChapters: SearchChapterOption[];
}

export function normalizeSearchText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatMoveLabel(node: VariationNode): string {
  return node.turn === 'w' ? `${node.moveNumber}. ${node.san}` : `${node.moveNumber}... ${node.san}`;
}

function formatMainlinePreview(rootNodes: VariationNode[], maxPlies = 12): string {
  const tokens: string[] = [];
  let current: VariationNode | undefined = rootNodes[0];
  let count = 0;

  while (current && count < maxPlies) {
    if (current.turn === 'w') {
      tokens.push(`${current.moveNumber}. ${current.san}`);
    } else if (count === 0) {
      tokens.push(`${current.moveNumber}... ${current.san}`);
    } else {
      tokens.push(current.san);
    }
    current = current.children[0];
    count++;
  }

  return tokens.join(' ') + (current ? ' ...' : '');
}

function buildShortPathPreview(stack: VariationNode[], maxLastPlies = 10): string {
  const slice = stack.slice(-maxLastPlies);
  const tokens: string[] = [];
  slice.forEach((node, idx) => {
    if (node.turn === 'w') {
      tokens.push(`${node.moveNumber}. ${node.san}`);
    } else if (idx === 0) {
      tokens.push(`${node.moveNumber}... ${node.san}`);
    } else {
      tokens.push(node.san);
    }
  });
  return (stack.length > maxLastPlies ? '... ' : '') + tokens.join(' ');
}

function extractSnippetAround(text: string, normalizedQueryTokens: string[], maxLen = 140): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;

  const normClean = normalizeSearchText(clean);
  let matchPos = -1;
  for (const token of normalizedQueryTokens) {
    if (!token) continue;
    const idx = normClean.indexOf(token);
    if (idx !== -1 && (matchPos === -1 || idx < matchPos)) {
      matchPos = idx;
    }
  }

  if (matchPos === -1) {
    return `${clean.slice(0, maxLen).trimEnd()}...`;
  }

  const start = Math.max(0, matchPos - Math.floor(maxLen * 0.35));
  const end = Math.min(clean.length, start + maxLen);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < clean.length ? '...' : '';
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

export function buildSearchIndex(
  sources: BookSource[],
  chapters: ChapterRecord[],
  lines: ImportedLine[]
): SearchIndex {
  const sourceById = new Map<string, BookSource>();
  for (const s of sources) sourceById.set(s.id, s);

  // Map ImportedLine.id -> ChapterRecord
  const chapterByLineId = new Map<string, ChapterRecord>();
  for (const ch of chapters) {
    for (const lid of ch.importedLineIds ?? []) {
      chapterByLineId.set(lid, ch);
    }
  }

  const chaptersByVolume = new Map<string, SearchChapterOption[]>();
  const chapterSeenByVolume = new Map<string, Set<string>>();

  const registerChapterOption = (volumeId: string, key: string, label: string) => {
    if (!chaptersByVolume.has(volumeId)) {
      chaptersByVolume.set(volumeId, []);
      chapterSeenByVolume.set(volumeId, new Set());
    }
    const seen = chapterSeenByVolume.get(volumeId)!;
    if (seen.has(key)) return;
    seen.add(key);
    chaptersByVolume.get(volumeId)!.push({ key, volumeId, label });
  };

  // Seed all saved chapters into selector options
  for (const ch of chapters) {
    const label = `${ch.number} — ${ch.title}`;
    registerChapterOption(ch.bookId, `ch:${ch.id}`, label);
  }

  const indexedLines: IndexedSearchLine[] = [];

  for (const line of lines) {
    const source = sourceById.get(line.sourceId);
    const volumeId = line.sourceId;
    const volumeLabel =
      source?.volume || source?.shortLabel || source?.title || line.sourceId;
    const volumeAccent = source?.accentColor || '#C9A462';

    const linkedChapter = chapterByLineId.get(line.id);
    const rawChapterName = linkedChapter
      ? `${linkedChapter.number} — ${linkedChapter.title}`
      : line.provenance.chapter?.trim() || line.headers.Chapter?.trim() || 'Sin capítulo asignado';
    const chapterKey = linkedChapter
      ? `ch:${linkedChapter.id}`
      : `prov:${volumeId}|${normalizeSearchText(rawChapterName)}`;

    registerChapterOption(volumeId, chapterKey, rawChapterName);

    const eventParts: string[] = [];
    if (line.headers.Event && line.headers.Event !== '?') eventParts.push(line.headers.Event);
    if (line.title && !eventParts.includes(line.title)) eventParts.push(line.title);
    const eventLabel = eventParts[0] || line.provenance.section || 'Línea sin título';

    const pageLabel =
      line.provenance.page?.trim() ||
      line.headers.Page?.trim() ||
      line.headers.PdfPages?.trim() ||
      '';

    const playersText = [
      line.headers.White,
      line.headers.Black,
      line.headers.Site,
      line.headers.Date,
      line.headers.Event,
      line.headers.Opening,
      line.headers.Variation,
      line.title,
      line.provenance.section,
      line.provenance.gameTitle,
    ]
      .filter((v): v is string => Boolean(v && v.trim() && v !== '?'))
      .join(' · ');

    const comments: IndexedComment[] = [];
    for (const c of line.rootComments ?? []) {
      const cleaned = c.trim();
      if (cleaned) {
        comments.push({
          text: cleaned,
          normalized: normalizeSearchText(cleaned),
          node: null,
          moveLabel: null,
        });
      }
    }

    const positionsByFen = new Map<string, IndexedNodePosition>();
    const startNorm = normalizeFen(line.normalizedStartingFen || line.startingFen);
    positionsByFen.set(startNorm, {
      normalizedFen: startNorm,
      node: null,
      moveLabel: 'Posición inicial',
      isMainline: true,
      pathPreview: formatMainlinePreview(line.rootNodes, 8) || 'Inicio',
    });

    const walk = (nodes: VariationNode[], stack: VariationNode[], onMainline: boolean) => {
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        const branchIsMainline = onMainline && i === 0;
        const nextStack = [...stack, node];
        const label = formatMoveLabel(node);

        for (const c of [...(node.commentBefore ?? []), ...(node.commentAfter ?? [])]) {
          const cleaned = c.trim();
          if (cleaned) {
            comments.push({
              text: cleaned,
              normalized: normalizeSearchText(cleaned),
              node,
              moveLabel: label,
            });
          }
        }

        const normAfter = normalizeFen(node.fenAfter);
        const existing = positionsByFen.get(normAfter);
        if (!existing || (!existing.isMainline && branchIsMainline)) {
          positionsByFen.set(normAfter, {
            normalizedFen: normAfter,
            node,
            moveLabel: label,
            isMainline: branchIsMainline,
            pathPreview: buildShortPathPreview(nextStack, 10),
          });
        }

        if (node.children.length > 0) {
          walk(node.children, nextStack, branchIsMainline);
        }
      }
    };

    walk(line.rootNodes, [], true);

    indexedLines.push({
      line,
      volumeId,
      volumeLabel,
      volumeAccent,
      chapterKey,
      chapterLabel: rawChapterName,
      eventLabel,
      pageLabel,
      normalizedHeaderText: normalizeSearchText(playersText),
      normalizedChapterText: normalizeSearchText(
        `${volumeLabel} ${rawChapterName} ${pageLabel} ${linkedChapter?.sourceFileName ?? ''}`
      ),
      mainlinePreview: formatMainlinePreview(line.rootNodes, 12),
      comments,
      positionsByFen,
    });
  }

  const allChapters: SearchChapterOption[] = [];
  for (const list of chaptersByVolume.values()) {
    allChapters.push(...list);
  }

  const volumes = sources.map((s) => ({
    id: s.id,
    label: s.isDemo ? `${s.shortLabel} (Demo)` : s.volume || s.shortLabel || s.title,
    accentColor: s.accentColor,
  }));

  return {
    lines: indexedLines,
    volumes,
    chaptersByVolume,
    allChapters,
  };
}

export function runSearch(
  index: SearchIndex,
  filters: SearchFilterState
): SearchResultItem[] {
  const normQuery = normalizeSearchText(filters.query);
  const tokens = normQuery ? normQuery.split(' ').filter(Boolean) : [];
  const normTargetFen = filters.positionFen ? normalizeFen(filters.positionFen) : null;

  const results: SearchResultItem[] = [];

  for (const entry of index.lines) {
    if (filters.volumeId !== 'all' && entry.volumeId !== filters.volumeId) {
      continue;
    }
    if (filters.chapterKey !== 'all' && entry.chapterKey !== filters.chapterKey) {
      continue;
    }

    let positionHit: IndexedNodePosition | null = null;
    if (normTargetFen) {
      positionHit = entry.positionsByFen.get(normTargetFen) ?? null;
      if (!positionHit) continue;
    }

    let matchKind: SearchMatchKind = positionHit ? 'position' : 'chapter';
    let targetNode: VariationNode | null = positionHit ? positionHit.node : null;
    let moveLabel: string | null = positionHit ? positionHit.moveLabel : null;
    let snippet = positionHit ? positionHit.pathPreview : entry.mainlinePreview || entry.eventLabel;
    let highlightTerm = tokens[0] ?? '';

    if (tokens.length > 0) {
      const matchingComment = entry.comments.find((c) =>
        tokens.every((t) => c.normalized.includes(t))
      );

      // Combined full-line search (allows multi-word queries like "A12 Karpov" across header + comments)
      const combinedAllText =
        `${entry.normalizedChapterText} ${entry.normalizedHeaderText} ` +
        entry.comments.map((c) => c.normalized).join(' ');

      const allTokensPresent = tokens.every((t) => combinedAllText.includes(t));
      if (!allTokensPresent) continue;

      const headerMatchesAll = tokens.every((t) => entry.normalizedHeaderText.includes(t));
      const chapterMatchesAll = tokens.every((t) => entry.normalizedChapterText.includes(t));

      if (positionHit) {
        matchKind = 'position';
        targetNode = positionHit.node;
        moveLabel = positionHit.moveLabel;
        snippet = matchingComment
          ? `${positionHit.pathPreview} — «${extractSnippetAround(matchingComment.text, tokens, 110)}»`
          : positionHit.pathPreview;
      } else if (matchingComment) {
        matchKind = 'comment';
        targetNode = matchingComment.node;
        moveLabel = matchingComment.moveLabel;
        snippet = extractSnippetAround(matchingComment.text, tokens, 150);
      } else if (headerMatchesAll) {
        matchKind = 'header';
        snippet = entry.mainlinePreview || entry.eventLabel;
      } else if (chapterMatchesAll) {
        matchKind = 'chapter';
        snippet = entry.mainlinePreview || entry.eventLabel;
      } else {
        // Multi-token hit split across header/chapter and a comment
        const firstCommentHit = entry.comments.find((c) =>
          tokens.some((t) => c.normalized.includes(t))
        );
        if (firstCommentHit) {
          matchKind = 'comment';
          targetNode = firstCommentHit.node;
          moveLabel = firstCommentHit.moveLabel;
          snippet = extractSnippetAround(firstCommentHit.text, tokens, 150);
        } else {
          matchKind = 'header';
          snippet = entry.mainlinePreview || entry.eventLabel;
        }
      }
      highlightTerm = filters.query.trim();
    } else if (!positionHit && entry.comments.length > 0 && !entry.mainlinePreview) {
      snippet = extractSnippetAround(entry.comments[0].text, [], 150);
    }

    results.push({
      key: `${entry.line.id}:${targetNode?.id ?? 'root'}`,
      line: entry.line,
      targetNode,
      volumeId: entry.volumeId,
      volumeLabel: entry.volumeLabel,
      volumeAccent: entry.volumeAccent,
      chapterKey: entry.chapterKey,
      chapterLabel: entry.chapterLabel,
      eventLabel: entry.eventLabel,
      pageLabel: entry.pageLabel,
      moveLabel,
      matchKind,
      snippet,
      highlightTerm,
    });
  }

  return results;
}
