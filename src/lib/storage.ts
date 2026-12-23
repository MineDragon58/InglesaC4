import type { DatabaseState } from '../types/database';
import { createInitialDatabaseState } from '../data/demoPgn';

const STORAGE_KEY = 'english_opening_database_v1';

export function loadDatabaseState(): DatabaseState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return createInitialDatabaseState();
    }
    const parsed = JSON.parse(raw) as DatabaseState;
    if (
      !parsed ||
      !Array.isArray(parsed.sources) ||
      !Array.isArray(parsed.lines)
    ) {
      return createInitialDatabaseState();
    }
    return {
      ...parsed,
      chapters: Array.isArray(parsed.chapters) ? parsed.chapters : [],
      bookMeta: parsed.bookMeta && typeof parsed.bookMeta === 'object' ? parsed.bookMeta : {},
    };
  } catch {
    return createInitialDatabaseState();
  }
}

export function saveDatabaseState(state: DatabaseState): boolean {
  const buildLightState = (stripDiagnostics: boolean): DatabaseState => ({
    ...state,
    chapters: (state.chapters ?? []).map((ch) => ({
      ...ch,
      pages: ch.pages.map((p) => ({
        ...p,
        embeddedImages: undefined,
        rawItems: stripDiagnostics ? undefined : p.rawItems,
        reconstructedLines: stripDiagnostics ? undefined : p.reconstructedLines,
        segments: p.segments.map((s) => ({
          ...s,
          imageDataUrl: undefined,
        })),
      })),
    })),
  });

  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(buildLightState(false)));
    return true;
  } catch {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(buildLightState(true)));
      return true;
    } catch {
      return false;
    }
  }
}

export function exportDatabaseAsJson(state: DatabaseState): void {
  const payload = JSON.stringify(state, null, 2);
  const blob = new Blob([payload], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const dateStr = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `english-opening-database-${dateStr}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function downloadTextFile(filename: string, content: string, mime = 'application/x-chess-pgn'): void {
  const blob = new Blob([content], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
