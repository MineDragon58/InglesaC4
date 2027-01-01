import type {
  BookSource,
  ChapterRecord,
  ChapterWaveState,
  DatabaseState,
  ImportedLine,
  MyGameRecord,
  OutlineKeyMove,
  OutlineSheet,
  Sm2Record,
  VariationNode,
} from '../types/database';
import { DEFAULT_SOURCES, createInitialDatabaseState } from '../data/demoPgn';
import { deduplicateSm2Records, mergeTwoSm2Records } from './sm2';

const LEGACY_STORAGE_KEY = 'english_opening_database_v1';
const LEGACY_MY_GAMES_KEY = 'english_opening_my_games_v1';
const LEGACY_SM2_KEY = 'english_opening_sm2_v1';
const IDB_NAME = 'english_opening_database_idb';
const IDB_VERSION = 3;
const IDB_STORE = 'state';
const IDB_MY_GAMES_STORE = 'my_games';
const IDB_SM2_STORE = 'sm2';
const IDB_RECORD_KEY = 'main';
const MAX_BACKUP_FILE_BYTES = 250 * 1024 * 1024; // 250 MB cap

export interface BackupMergeStats {
  addedSources: number;
  addedChapters: number;
  updatedChapters: number;
  skippedDuplicateChapters: number;
  addedLines: number;
  addedMyGames?: number;
  skippedDuplicateMyGames?: number;
  totalChapters: number;
  totalLines: number;
}

export interface BackupEnvelope {
  backupVersion: 1;
  version: number;
  exportedAt: string;
  sources: BookSource[];
  lines: ImportedLine[];
  chapters: ChapterRecord[];
  bookMeta: DatabaseState['bookMeta'];
  trainingProgress?: DatabaseState['trainingProgress'];
  lineMeta?: DatabaseState['lineMeta'];
  outlineSheets?: DatabaseState['outlineSheets'];
  sm2Records?: Record<string, Sm2Record>;
  chapterTrainingStates?: Record<string, ChapterWaveState>;
  preferences?: DatabaseState['preferences'];
  lastOpened?: DatabaseState['lastOpened'];
  myGames?: MyGameRecord[];
}

function isIndexedDbAvailable(): boolean {
  return typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = window.indexedDB.open(IDB_NAME, IDB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
      if (!db.objectStoreNames.contains(IDB_MY_GAMES_STORE)) {
        db.createObjectStore(IDB_MY_GAMES_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(IDB_SM2_STORE)) {
        db.createObjectStore(IDB_SM2_STORE, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('No se pudo abrir IndexedDB.'));
  });
}

function idbGetState(): Promise<DatabaseState | null> {
  return new Promise((resolve, reject) => {
    openDatabase()
      .then((db) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const store = tx.objectStore(IDB_STORE);
        const req = store.get(IDB_RECORD_KEY);
        req.onsuccess = () => {
          const val = req.result;
          resolve(val && typeof val === 'object' ? (val as DatabaseState) : null);
        };
        req.onerror = () => reject(req.error ?? new Error('Error al leer de IndexedDB.'));
        tx.oncomplete = () => db.close();
      })
      .catch(reject);
  });
}

function idbPutState(state: DatabaseState): Promise<void> {
  return new Promise((resolve, reject) => {
    openDatabase()
      .then((db) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const store = tx.objectStore(IDB_STORE);
        const req = store.put(state, IDB_RECORD_KEY);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error ?? new Error('Error al guardar en IndexedDB.'));
        tx.oncomplete = () => db.close();
      })
      .catch(reject);
  });
}

function ensureBuiltinSources(sources: BookSource[]): BookSource[] {
  const byId = new Map<string, BookSource>();
  for (const s of sources) {
    if (s && typeof s.id === 'string' && s.id.trim()) {
      byId.set(s.id, s);
    }
  }
  const merged: BookSource[] = [];
  for (const def of DEFAULT_SOURCES) {
    const existing = byId.get(def.id);
    if (existing) {
      merged.push({ ...def, ...existing, isBuiltinMarin: def.isBuiltinMarin, isDemo: def.isDemo });
      byId.delete(def.id);
    } else if (def.isBuiltinMarin) {
      merged.push(def);
    }
  }
  for (const rest of byId.values()) {
    merged.push(rest);
  }
  return merged;
}

function normalizeDatabaseState(raw: unknown): DatabaseState | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<DatabaseState>;
  if (!Array.isArray(candidate.sources) || !Array.isArray(candidate.lines)) {
    return null;
  }
  const rawLines = candidate.lines as ImportedLine[];
  const removedDemoLineIds = new Set(
    rawLines.filter((l) => l.sourceId === 'demo-test').map((l) => l.id)
  );
  const filteredSources = (candidate.sources as BookSource[]).filter((s) => s.id !== 'demo-test');
  const filteredLines = rawLines.filter((l) => l.sourceId !== 'demo-test');
  const filteredChapters = Array.isArray(candidate.chapters)
    ? (candidate.chapters as ChapterRecord[]).filter((c) => c.bookId !== 'demo-test')
    : [];
  const rawLastOpened =
    candidate.lastOpened &&
    typeof candidate.lastOpened === 'object' &&
    typeof (candidate.lastOpened as { lineId?: unknown }).lineId === 'string'
      ? (candidate.lastOpened as DatabaseState['lastOpened'])
      : undefined;

  return {
    version: typeof candidate.version === 'number' && Number.isFinite(candidate.version) ? candidate.version : 1,
    sources: ensureBuiltinSources(filteredSources),
    lines: filteredLines,
    chapters: filteredChapters,
    bookMeta:
      candidate.bookMeta && typeof candidate.bookMeta === 'object'
        ? (candidate.bookMeta as DatabaseState['bookMeta'])
        : {},
    trainingProgress:
      candidate.trainingProgress && typeof candidate.trainingProgress === 'object'
        ? (candidate.trainingProgress as DatabaseState['trainingProgress'])
        : {},
    lineMeta:
      candidate.lineMeta && typeof candidate.lineMeta === 'object'
        ? (candidate.lineMeta as DatabaseState['lineMeta'])
        : {},
    outlineSheets: normalizeOutlineSheetsMap(candidate.outlineSheets),
    chapterTrainingStates: normalizeChapterWaveStatesMap(candidate.chapterTrainingStates),
    preferences:
      candidate.preferences && typeof candidate.preferences === 'object'
        ? (candidate.preferences as DatabaseState['preferences'])
        : undefined,
    lastOpened:
      rawLastOpened && !removedDemoLineIds.has(rawLastOpened.lineId)
        ? rawLastOpened
        : undefined,
  };
}

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === 'string')
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeKeyMovesList(raw: unknown): OutlineKeyMove[] {
  if (!Array.isArray(raw)) return [];
  const result: OutlineKeyMove[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<OutlineKeyMove>;
    const jugada = typeof rec.jugada === 'string' ? rec.jugada.trim() : '';
    const razon = typeof rec.razon === 'string' ? rec.razon.trim() : '';
    const cita = typeof rec.cita === 'string' ? rec.cita.trim() : '';
    if (!jugada && !razon) continue;
    result.push({ jugada, razon, cita });
  }
  return result;
}

function normalizeOutlineSheetsMap(raw: unknown): Record<string, OutlineSheet> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, OutlineSheet> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !val || typeof val !== 'object') continue;
    const item = val as Partial<OutlineSheet>;
    const generatedAt =
      typeof item.generatedAt === 'string' ? item.generatedAt : new Date().toISOString();
    const updatedAt = typeof item.updatedAt === 'string' ? item.updatedAt : generatedAt;
    result[key] = {
      lineId: typeof item.lineId === 'string' && item.lineId.trim() ? item.lineId : key,
      resumen: typeof item.resumen === 'string' ? item.resumen.trim() : '',
      jugadasClave: normalizeKeyMovesList(item.jugadasClave),
      planesBlancas: normalizeStringList(item.planesBlancas),
      planesNegras: normalizeStringList(item.planesNegras),
      erroresATenerEnCuenta: normalizeStringList(item.erroresATenerEnCuenta),
      transposicionesMencionadas: normalizeStringList(item.transposicionesMencionadas),
      manualNotes: typeof item.manualNotes === 'string' ? item.manualNotes : '',
      generatedAt,
      updatedAt,
      model: typeof item.model === 'string' ? item.model : undefined,
    };
  }
  return result;
}

function normalizeChapterWaveStatesMap(raw: unknown): Record<string, ChapterWaveState> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, ChapterWaveState> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!key) continue;
    if (val === 'active' || val === 'maintenance' || val === 'paused') {
      result[key] = val;
    }
  }
  return result;
}

/**
 * Synchronous legacy loader used only for immediate initial state before
 * IndexedDB hydration completes. Never overwrites IndexedDB prior to hydration.
 */
export function loadDatabaseState(): DatabaseState {
  try {
    const raw = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) return createInitialDatabaseState();
    return normalizeDatabaseState(JSON.parse(raw)) ?? createInitialDatabaseState();
  } catch {
    return createInitialDatabaseState();
  }
}

/**
 * Primary persistent loader backed by IndexedDB. Automatically migrates any
 * existing localStorage dataset into IndexedDB on first run.
 */
export async function loadDatabaseStateAsync(): Promise<{
  state: DatabaseState;
  backend: 'indexeddb' | 'localstorage' | 'memory';
  migratedFromLocalStorage: boolean;
}> {
  if (isIndexedDbAvailable()) {
    try {
      const fromIdb = await idbGetState();
      const normalizedIdb = normalizeDatabaseState(fromIdb);
      if (normalizedIdb) {
        return {
          state: normalizedIdb,
          backend: 'indexeddb',
          migratedFromLocalStorage: false,
        };
      }

      // Migrate legacy localStorage data if present
      const legacyRaw = localStorage.getItem(LEGACY_STORAGE_KEY);
      if (legacyRaw) {
        const legacyNormalized = normalizeDatabaseState(JSON.parse(legacyRaw));
        if (legacyNormalized) {
          await idbPutState(legacyNormalized);
          return {
            state: legacyNormalized,
            backend: 'indexeddb',
            migratedFromLocalStorage: true,
          };
        }
      }

      // Seed fresh initial state into IndexedDB
      const initial = createInitialDatabaseState();
      await idbPutState(initial);
      return {
        state: initial,
        backend: 'indexeddb',
        migratedFromLocalStorage: false,
      };
    } catch {
      // Fallback safely to localStorage if IndexedDB is blocked (e.g., private iframe policy)
    }
  }

  return {
    state: loadDatabaseState(),
    backend: typeof localStorage !== 'undefined' ? 'localstorage' : 'memory',
    migratedFromLocalStorage: false,
  };
}

function buildSerializableState(state: DatabaseState, stripHeavyImages: boolean): DatabaseState {
  return {
    version: typeof state.version === 'number' ? state.version : 1,
    sources: state.sources,
    lines: state.lines,
    bookMeta: state.bookMeta ?? {},
    trainingProgress: state.trainingProgress ?? {},
    lineMeta: state.lineMeta ?? {},
    outlineSheets: state.outlineSheets ?? {},
    chapterTrainingStates: state.chapterTrainingStates ?? {},
    preferences: state.preferences,
    lastOpened: state.lastOpened,
    chapters: (state.chapters ?? []).map((ch) => ({
      ...ch,
      pages: (ch.pages ?? []).map((p) => ({
        ...p,
        embeddedImages: stripHeavyImages ? undefined : p.embeddedImages,
        segments: (p.segments ?? []).map((s) => ({
          ...s,
          imageDataUrl: stripHeavyImages ? undefined : s.imageDataUrl,
        })),
      })),
    })),
  };
}

function saveToLocalStorageFallback(state: DatabaseState): boolean {
  const light: DatabaseState = {
    ...state,
    chapters: (state.chapters ?? []).map((ch) => ({
      ...ch,
      pages: (ch.pages ?? []).map((p) => ({
        ...p,
        embeddedImages: undefined,
        rawItems: undefined,
        reconstructedLines: undefined,
        segments: (p.segments ?? []).map((s) => ({
          ...s,
          imageDataUrl: undefined,
        })),
      })),
    })),
  };
  try {
    localStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify(light));
    return true;
  } catch {
    return false;
  }
}

// Serialized write queue so rapid state updates never race in IndexedDB
let writeChain: Promise<boolean> = Promise.resolve(true);

/**
 * Persists full database state to IndexedDB (retaining diagnostics, comments,
 * chapters, and all 3 Marin volumes without localStorage's ~5 MB cap).
 */
export function saveDatabaseStateAsync(state: DatabaseState): Promise<boolean> {
  writeChain = writeChain.then(async () => {
    if (isIndexedDbAvailable()) {
      try {
        await idbPutState(buildSerializableState(state, true));
        return true;
      } catch {
        // Fall through to localStorage fallback
      }
    }
    return saveToLocalStorageFallback(state);
  });
  return writeChain;
}

export function saveDatabaseState(state: DatabaseState): boolean {
  void saveDatabaseStateAsync(state);
  return true;
}

export function updateNodeSourceIdRecursive(
  nodes: VariationNode[],
  newSourceId: string
): VariationNode[] {
  return nodes.map((n) => ({
    ...n,
    sourceId: newSourceId,
    children: updateNodeSourceIdRecursive(n.children, newSourceId),
  }));
}

function normalizeChapterFingerprint(ch: ChapterRecord): string {
  const book = (ch.bookId ?? '').trim().toLowerCase();
  const title = (ch.title ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  const num = (ch.number ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  const start = Number.isFinite(ch.startPage) ? ch.startPage : 0;
  const end = Number.isFinite(ch.endPage) ? ch.endPage : 0;
  return `${book}|${num}|${title}|${start}-${end}`;
}

/**
 * Parses and validates an imported backup JSON string (supports both BackupEnvelope
 * and legacy raw DatabaseState exports).
 */
export function parseBackupJson(rawText: string): DatabaseState {
  if (rawText.length > MAX_BACKUP_FILE_BYTES) {
    throw new Error('El archivo de copia de seguridad supera el tamaño máximo permitido (250 MB).');
  }
  const parsed = JSON.parse(rawText) as unknown;
  const normalized = normalizeDatabaseState(parsed);
  if (!normalized) {
    throw new Error('El archivo JSON no tiene un formato de copia de seguridad válido.');
  }
  return normalized;
}

function normalizeMyGameList(raw: unknown): MyGameRecord[] {
  if (!Array.isArray(raw)) return [];
  const valid: MyGameRecord[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const g = item as Partial<MyGameRecord>;
    if (
      typeof g.id !== 'string' ||
      !g.id.trim() ||
      typeof g.pgn !== 'string' ||
      !Array.isArray(g.moves)
    ) {
      continue;
    }
    valid.push({
      id: g.id,
      event: typeof g.event === 'string' ? g.event : 'Partida',
      site: typeof g.site === 'string' ? g.site : undefined,
      date: typeof g.date === 'string' ? g.date : '',
      white: typeof g.white === 'string' ? g.white : 'Blancas',
      black: typeof g.black === 'string' ? g.black : 'Negras',
      result: typeof g.result === 'string' ? g.result : '*',
      eco: typeof g.eco === 'string' ? g.eco : undefined,
      opening: typeof g.opening === 'string' ? g.opening : undefined,
      startingFen: typeof g.startingFen === 'string' ? g.startingFen : 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      userColor: g.userColor === 'w' || g.userColor === 'b' ? g.userColor : null,
      pgn: g.pgn,
      moves: g.moves,
      importedAt: typeof g.importedAt === 'string' ? g.importedAt : new Date().toISOString(),
    });
  }
  return valid;
}

export function parseBackupWithMyGames(rawText: string): {
  state: DatabaseState;
  myGames: MyGameRecord[];
  sm2Records: Record<string, Sm2Record>;
} {
  if (rawText.length > MAX_BACKUP_FILE_BYTES) {
    throw new Error('El archivo de copia de seguridad supera el tamaño máximo permitido (250 MB).');
  }
  const parsed = JSON.parse(rawText) as unknown;
  const normalized = normalizeDatabaseState(parsed);
  if (!normalized) {
    throw new Error('El archivo JSON no tiene un formato de copia de seguridad válido.');
  }
  const rawGames =
    parsed && typeof parsed === 'object' && 'myGames' in parsed
      ? (parsed as { myGames?: unknown }).myGames
      : undefined;
  const rawSm2 =
    parsed && typeof parsed === 'object' && 'sm2Records' in parsed
      ? (parsed as { sm2Records?: unknown }).sm2Records
      : undefined;
  return {
    state: normalized,
    myGames: normalizeMyGameList(rawGames),
    sm2Records: normalizeSm2RecordsMap(rawSm2),
  };
}

function normalizeSm2RecordsMap(raw: unknown): Record<string, Sm2Record> {
  if (!raw || typeof raw !== 'object') return {};
  const entries: unknown[] = Array.isArray(raw) ? raw : Object.values(raw as Record<string, unknown>);
  const rawMap: Record<string, Sm2Record> = {};
  let seq = 0;
  for (const item of entries) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<Sm2Record>;
    if (
      typeof rec.key !== 'string' ||
      !rec.key.trim() ||
      typeof rec.lineId !== 'string' ||
      !rec.lineId.trim()
    ) {
      continue;
    }
    const side: 'w' | 'b' = rec.side === 'b' ? 'b' : 'w';
    const kind: 'line' | 'position' = rec.kind === 'position' || rec.key.startsWith('pos:') ? 'position' : 'line';
    const lastResult: Sm2Record['lastResult'] =
      rec.lastResult === 'fail' || rec.lastResult === 'hint' ? rec.lastResult : 'pass';
    const nowIso = new Date().toISOString();
    const lineIds = Array.isArray(rec.lineIds)
      ? rec.lineIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : undefined;
    const chapterLabels = Array.isArray(rec.chapterLabels)
      ? rec.chapterLabels.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : undefined;
    const tempKey = rawMap[rec.key] ? `${rec.key}__dup_${seq++}` : rec.key;
    rawMap[tempKey] = {
      key: rec.key,
      kind,
      lineId: rec.lineId,
      ...(lineIds && lineIds.length > 0 ? { lineIds } : {}),
      ...(chapterLabels && chapterLabels.length > 0 ? { chapterLabels } : {}),
      normalizedFen: typeof rec.normalizedFen === 'string' && rec.normalizedFen.trim()
        ? rec.normalizedFen.trim()
        : undefined,
      side,
      ...(typeof rec.minPly === 'number' && Number.isFinite(rec.minPly) ? { minPly: rec.minPly } : {}),
      interval: typeof rec.interval === 'number' && Number.isFinite(rec.interval) ? Math.max(0, rec.interval) : 0,
      repetitions:
        typeof rec.repetitions === 'number' && Number.isFinite(rec.repetitions)
          ? Math.max(0, Math.floor(rec.repetitions))
          : 0,
      easeFactor:
        typeof rec.easeFactor === 'number' && Number.isFinite(rec.easeFactor)
          ? Math.max(1.3, rec.easeFactor)
          : 2.5,
      nextReview: typeof rec.nextReview === 'string' ? rec.nextReview : nowIso,
      failCount:
        typeof rec.failCount === 'number' && Number.isFinite(rec.failCount)
          ? Math.max(0, Math.floor(rec.failCount))
          : 0,
      consecutiveLapses:
        typeof rec.consecutiveLapses === 'number' && Number.isFinite(rec.consecutiveLapses)
          ? Math.max(0, Math.floor(rec.consecutiveLapses))
          : 0,
      ...(typeof rec.lastFailedAt === 'string' && rec.lastFailedAt.trim()
        ? { lastFailedAt: rec.lastFailedAt.trim() }
        : {}),
      isCritical: Boolean(rec.isCritical),
      suspended: Boolean(rec.suspended),
      lastResult,
      updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : nowIso,
    };
  }
  return deduplicateSm2Records(rawMap).records;
}

export function mergeSm2Records(
  current: Record<string, Sm2Record>,
  incoming: Record<string, Sm2Record>
): { merged: Record<string, Sm2Record>; added: number; updated: number } {
  const baseDedup = deduplicateSm2Records(current).records;
  const incDedup = deduplicateSm2Records(incoming).records;
  const merged: Record<string, Sm2Record> = { ...baseDedup };
  let added = 0;
  let updated = 0;
  for (const [key, inc] of Object.entries(incDedup)) {
    const curr = merged[key];
    if (!curr) {
      merged[key] = inc;
      added++;
      continue;
    }
    const next = mergeTwoSm2Records(curr, inc);
    if (
      next.updatedAt !== curr.updatedAt ||
      next.repetitions !== curr.repetitions ||
      next.failCount !== curr.failCount ||
      (next.consecutiveLapses ?? 0) !== (curr.consecutiveLapses ?? 0) ||
      Boolean(next.isCritical) !== Boolean(curr.isCritical) ||
      Boolean(next.suspended) !== Boolean(curr.suspended) ||
      (next.lineIds?.length ?? 0) !== (curr.lineIds?.length ?? 0) ||
      (next.chapterLabels?.length ?? 0) !== (curr.chapterLabels?.length ?? 0)
    ) {
      merged[key] = next;
      updated++;
    }
  }
  return { merged, added, updated };
}

function loadSm2LocalFallback(): Record<string, Sm2Record> {
  try {
    const raw = localStorage.getItem(LEGACY_SM2_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    const normalized = normalizeSm2RecordsMap(parsed);
    // If legacy localStorage contained un-migrated keys, persist deduplicated form immediately
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const oldKeys = Object.keys(parsed as Record<string, unknown>);
      const newKeys = Object.keys(normalized);
      const changed =
        oldKeys.length !== newKeys.length || oldKeys.some((k) => !(k in normalized));
      if (changed) saveSm2LocalFallback(normalized);
    }
    return normalized;
  } catch {
    return {};
  }
}

function saveSm2LocalFallback(records: Record<string, Sm2Record>): void {
  try {
    localStorage.setItem(LEGACY_SM2_KEY, JSON.stringify(records));
  } catch {
    // Ignore storage quota errors in fallback
  }
}

export async function loadSm2RecordsAsync(): Promise<Record<string, Sm2Record>> {
  if (isIndexedDbAvailable()) {
    try {
      const db = await openDatabase();
      const rawItems = await new Promise<Sm2Record[]>((resolve, reject) => {
        const tx = db.transaction(IDB_SM2_STORE, 'readonly');
        const store = tx.objectStore(IDB_SM2_STORE);
        const req = store.getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? (req.result as Sm2Record[]) : []);
        req.onerror = () => reject(req.error ?? new Error('Error al leer registros SM-2.'));
        tx.oncomplete = () => db.close();
      });

      const rawMap: Record<string, Sm2Record> = {};
      let dupSeq = 0;
      for (const item of rawItems) {
        if (!item || typeof item !== 'object' || typeof item.key !== 'string') continue;
        const mapKey = rawMap[item.key] ? `${item.key}__dup_${dupSeq++}` : item.key;
        rawMap[mapKey] = item;
      }
      const { records: deduped, obsoleteKeys, changedKeys, mergedCount } =
        deduplicateSm2Records(rawMap);

      // Persist automatic one-time migration in IndexedDB when legacy keys or duplicates exist
      if (obsoleteKeys.length > 0 || changedKeys.length > 0 || mergedCount > 0) {
        try {
          const toSave = changedKeys
            .map((k) => deduped[k])
            .filter((r): r is Sm2Record => Boolean(r));
          if (toSave.length > 0) await saveSm2RecordsBulkAsync(toSave);
          if (obsoleteKeys.length > 0) await deleteSm2RecordsByKeysAsync(obsoleteKeys);
        } catch {
          // Non-fatal: in-memory state is already deduplicated
        }
      }

      return normalizeSm2RecordsMap(deduped);
    } catch {
      // Fallback below
    }
  }
  return loadSm2LocalFallback();
}

export async function saveSm2RecordAsync(record: Sm2Record): Promise<void> {
  if (isIndexedDbAvailable()) {
    try {
      const db = await openDatabase();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(IDB_SM2_STORE, 'readwrite');
        const store = tx.objectStore(IDB_SM2_STORE);
        store.put(record);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error ?? new Error('Error al guardar registro SM-2 en IndexedDB.'));
        };
      });
      return;
    } catch {
      // Fallback below
    }
  }
  const existing = loadSm2LocalFallback();
  existing[record.key] = record;
  saveSm2LocalFallback(existing);
}

export async function saveSm2RecordsBulkAsync(records: Sm2Record[]): Promise<void> {
  if (records.length === 0) return;
  if (isIndexedDbAvailable()) {
    try {
      const db = await openDatabase();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(IDB_SM2_STORE, 'readwrite');
        const store = tx.objectStore(IDB_SM2_STORE);
        for (const r of records) {
          store.put(r);
        }
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error ?? new Error('Error al guardar registros SM-2 en IndexedDB.'));
        };
      });
      return;
    } catch {
      // Fallback below
    }
  }
  const existing = loadSm2LocalFallback();
  for (const r of records) existing[r.key] = r;
  saveSm2LocalFallback(existing);
}

export async function deleteSm2RecordsByKeysAsync(keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  if (isIndexedDbAvailable()) {
    try {
      const db = await openDatabase();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(IDB_SM2_STORE, 'readwrite');
        const store = tx.objectStore(IDB_SM2_STORE);
        for (const k of keys) {
          store.delete(k);
        }
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error ?? new Error('Error al eliminar registros SM-2 de IndexedDB.'));
        };
      });
      return;
    } catch {
      // Fallback below
    }
  }
  const existing = loadSm2LocalFallback();
  for (const k of keys) delete existing[k];
  saveSm2LocalFallback(existing);
}

function getMyGameFingerprint(g: MyGameRecord): string {
  const firstMoves = (g.moves ?? [])
    .slice(0, 14)
    .map((m) => m.uci)
    .join(',');
  return `${(g.white || '').trim().toLowerCase()}|${(g.black || '').trim().toLowerCase()}|${(g.date || '').trim()}|${(g.result || '').trim()}|${firstMoves}`;
}

export function mergeMyGames(
  current: MyGameRecord[],
  incoming: MyGameRecord[]
): { merged: MyGameRecord[]; added: number; skippedDuplicates: number } {
  const result = [...current];
  const ids = new Set(current.map((g) => g.id));
  const fps = new Set(current.map(getMyGameFingerprint));
  let added = 0;
  let skippedDuplicates = 0;

  for (const g of incoming) {
    if (!g || !g.id) continue;
    const fp = getMyGameFingerprint(g);
    if (ids.has(g.id) || fps.has(fp)) {
      skippedDuplicates++;
      continue;
    }
    result.push(g);
    ids.add(g.id);
    fps.add(fp);
    added++;
  }

  result.sort((a, b) => (Date.parse(b.importedAt) || 0) - (Date.parse(a.importedAt) || 0));
  return { merged: result, added, skippedDuplicates };
}

function loadMyGamesLocalFallback(): MyGameRecord[] {
  try {
    const raw = localStorage.getItem(LEGACY_MY_GAMES_KEY);
    if (!raw) return [];
    return normalizeMyGameList(JSON.parse(raw));
  } catch {
    return [];
  }
}

function saveMyGamesLocalFallback(games: MyGameRecord[]): void {
  try {
    localStorage.setItem(LEGACY_MY_GAMES_KEY, JSON.stringify(games));
  } catch {
    // Ignore storage quota errors in fallback
  }
}

export async function loadMyGamesAsync(): Promise<MyGameRecord[]> {
  if (isIndexedDbAvailable()) {
    try {
      const db = await openDatabase();
      const games = await new Promise<MyGameRecord[]>((resolve, reject) => {
        const tx = db.transaction(IDB_MY_GAMES_STORE, 'readonly');
        const store = tx.objectStore(IDB_MY_GAMES_STORE);
        const req = store.getAll();
        req.onsuccess = () => resolve(normalizeMyGameList(req.result));
        req.onerror = () => reject(req.error ?? new Error('Error al leer Mis partidas.'));
        tx.oncomplete = () => db.close();
      });
      games.sort((a, b) => (Date.parse(b.importedAt) || 0) - (Date.parse(a.importedAt) || 0));
      return games;
    } catch {
      // Fallback below
    }
  }
  return loadMyGamesLocalFallback();
}

export async function saveMyGamesBulkAsync(games: MyGameRecord[]): Promise<void> {
  if (games.length === 0) return;
  if (isIndexedDbAvailable()) {
    try {
      const db = await openDatabase();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(IDB_MY_GAMES_STORE, 'readwrite');
        const store = tx.objectStore(IDB_MY_GAMES_STORE);
        for (const g of games) {
          store.put(g);
        }
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error ?? new Error('Error al guardar partidas en IndexedDB.'));
        };
      });
      return;
    } catch {
      // Fallback below
    }
  }
  const existing = loadMyGamesLocalFallback();
  saveMyGamesLocalFallback(mergeMyGames(existing, games).merged);
}

export async function saveMyGameAsync(game: MyGameRecord): Promise<void> {
  if (isIndexedDbAvailable()) {
    try {
      const db = await openDatabase();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(IDB_MY_GAMES_STORE, 'readwrite');
        const store = tx.objectStore(IDB_MY_GAMES_STORE);
        store.put(game);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error ?? new Error('Error al actualizar la partida en IndexedDB.'));
        };
      });
      return;
    } catch {
      // Fallback below
    }
  }
  const existing = loadMyGamesLocalFallback().filter((g) => g.id !== game.id);
  saveMyGamesLocalFallback([game, ...existing]);
}

export async function deleteMyGameAsync(gameId: string): Promise<void> {
  if (isIndexedDbAvailable()) {
    try {
      const db = await openDatabase();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(IDB_MY_GAMES_STORE, 'readwrite');
        const store = tx.objectStore(IDB_MY_GAMES_STORE);
        store.delete(gameId);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error ?? new Error('Error al eliminar la partida de IndexedDB.'));
        };
      });
      return;
    } catch {
      // Fallback below
    }
  }
  saveMyGamesLocalFallback(loadMyGamesLocalFallback().filter((g) => g.id !== gameId));
}

/**
 * Merges an imported backup into the current database state, preventing duplicates
 * by chapter id or normalized (volume + number + title + page range) signature.
 */
export function mergeDatabaseBackup(
  current: DatabaseState,
  incoming: DatabaseState
): { merged: DatabaseState; stats: BackupMergeStats } {
  const nextSources = ensureBuiltinSources([...current.sources]);
  const existingSourceIds = new Set(nextSources.map((s) => s.id));
  let addedSources = 0;

  for (const s of incoming.sources) {
    if (!s || typeof s.id !== 'string' || !s.id.trim()) continue;
    if (!existingSourceIds.has(s.id)) {
      nextSources.push(s);
      existingSourceIds.add(s.id);
      addedSources++;
    }
  }

  const nextChapters = [...(current.chapters ?? [])];
  const chapterIdxById = new Map<string, number>();
  const chapterFingerprints = new Set<string>();
  nextChapters.forEach((ch, idx) => {
    chapterIdxById.set(ch.id, idx);
    chapterFingerprints.add(normalizeChapterFingerprint(ch));
  });

  let addedChapters = 0;
  let updatedChapters = 0;
  let skippedDuplicateChapters = 0;
  const skippedLineIds = new Set<string>();
  const acceptedLineIds = new Set<string>();

  for (const ch of incoming.chapters ?? []) {
    if (!ch || typeof ch.id !== 'string' || !ch.id.trim()) continue;
    const fp = normalizeChapterFingerprint(ch);
    const existingIdx = chapterIdxById.get(ch.id);

    if (existingIdx !== undefined) {
      const existingCh = nextChapters[existingIdx];
      const existingTime = Date.parse(existingCh.updatedAt || '') || 0;
      const incomingTime = Date.parse(ch.updatedAt || '') || 0;

      if (incomingTime > existingTime) {
        nextChapters[existingIdx] = ch;
        updatedChapters++;
        chapterFingerprints.add(fp);
        for (const lid of ch.importedLineIds ?? []) acceptedLineIds.add(lid);
      } else {
        skippedDuplicateChapters++;
        for (const lid of ch.importedLineIds ?? []) skippedLineIds.add(lid);
      }
      continue;
    }

    if (chapterFingerprints.has(fp)) {
      skippedDuplicateChapters++;
      for (const lid of ch.importedLineIds ?? []) skippedLineIds.add(lid);
      continue;
    }

    nextChapters.push(ch);
    chapterIdxById.set(ch.id, nextChapters.length - 1);
    chapterFingerprints.add(fp);
    addedChapters++;
    for (const lid of ch.importedLineIds ?? []) acceptedLineIds.add(lid);
  }

  const nextLines = [...current.lines];
  const existingLineIds = new Set(nextLines.map((l) => l.id));
  let addedLines = 0;

  for (const line of incoming.lines ?? []) {
    if (!line || typeof line.id !== 'string' || !line.id.trim()) continue;
    if (skippedLineIds.has(line.id) && !acceptedLineIds.has(line.id)) continue;
    if (existingLineIds.has(line.id)) continue;
    nextLines.push(line);
    existingLineIds.add(line.id);
    addedLines++;
  }

  const nextBookMeta = {
    ...(incoming.bookMeta ?? {}),
    ...(current.bookMeta ?? {}),
  };

  const nextTrainingProgress: NonNullable<DatabaseState['trainingProgress']> = {
    ...(incoming.trainingProgress ?? {}),
  };
  for (const [key, curr] of Object.entries(current.trainingProgress ?? {})) {
    const inc = nextTrainingProgress[key];
    if (!inc) {
      nextTrainingProgress[key] = curr;
      continue;
    }
    const currTime = Date.parse(curr.lastPracticedAt || '') || 0;
    const incTime = Date.parse(inc.lastPracticedAt || '') || 0;
    nextTrainingProgress[key] = {
      lineId: curr.lineId,
      side: curr.side,
      lastPracticedAt: incTime > currTime ? inc.lastPracticedAt : curr.lastPracticedAt,
      bestAccuracy: Math.max(curr.bestAccuracy ?? 0, inc.bestAccuracy ?? 0),
      lastAccuracy: incTime > currTime ? inc.lastAccuracy : curr.lastAccuracy,
      attempts: Math.max(curr.attempts ?? 0, inc.attempts ?? 0),
    };
  }

  const nextLineMeta: NonNullable<DatabaseState['lineMeta']> = {
    ...(incoming.lineMeta ?? {}),
  };
  for (const [lineId, curr] of Object.entries(current.lineMeta ?? {})) {
    const inc = nextLineMeta[lineId];
    if (!inc) {
      nextLineMeta[lineId] = curr;
      continue;
    }
    const currTime = Date.parse(curr.updatedAt || '') || 0;
    const incTime = Date.parse(inc.updatedAt || '') || 0;
    nextLineMeta[lineId] = {
      mastery: incTime > currTime ? (inc.mastery ?? curr.mastery) : (curr.mastery ?? inc.mastery),
      favorite: incTime > currTime ? (inc.favorite ?? curr.favorite) : (curr.favorite ?? inc.favorite),
      notes:
        incTime > currTime
          ? inc.notes !== undefined
            ? inc.notes
            : curr.notes
          : curr.notes !== undefined
            ? curr.notes
            : inc.notes,
      updatedAt: incTime > currTime ? inc.updatedAt : curr.updatedAt,
    };
  }

  const nextOutlineSheets: NonNullable<DatabaseState['outlineSheets']> = {
    ...(incoming.outlineSheets ?? {}),
  };
  for (const [lineId, curr] of Object.entries(current.outlineSheets ?? {})) {
    const inc = nextOutlineSheets[lineId];
    if (!inc) {
      nextOutlineSheets[lineId] = curr;
      continue;
    }
    const currTime = Date.parse(curr.updatedAt || curr.generatedAt || '') || 0;
    const incTime = Date.parse(inc.updatedAt || inc.generatedAt || '') || 0;
    const winner = incTime > currTime ? inc : curr;
    const other = incTime > currTime ? curr : inc;
    nextOutlineSheets[lineId] = {
      ...winner,
      manualNotes: winner.manualNotes ? winner.manualNotes : other.manualNotes,
    };
  }

  return {
    merged: {
      version: Math.max(current.version || 1, incoming.version || 1),
      sources: nextSources,
      lines: nextLines,
      chapters: nextChapters,
      bookMeta: nextBookMeta,
      trainingProgress: nextTrainingProgress,
      lineMeta: nextLineMeta,
      outlineSheets: nextOutlineSheets,
      chapterTrainingStates: {
        ...(incoming.chapterTrainingStates ?? {}),
        ...(current.chapterTrainingStates ?? {}),
      },
      preferences: current.preferences ?? incoming.preferences,
      lastOpened: current.lastOpened ?? incoming.lastOpened,
    },
    stats: {
      addedSources,
      addedChapters,
      updatedChapters,
      skippedDuplicateChapters,
      addedLines,
      totalChapters: nextChapters.length,
      totalLines: nextLines.length,
    },
  };
}

export function exportDatabaseAsJson(
  state: DatabaseState,
  myGames: MyGameRecord[] = [],
  sm2Records: Record<string, Sm2Record> = {}
): void {
  const envelope: BackupEnvelope = {
    backupVersion: 1,
    version: typeof state.version === 'number' ? state.version : 1,
    exportedAt: new Date().toISOString(),
    sources: ensureBuiltinSources(state.sources),
    lines: state.lines,
    chapters: state.chapters ?? [],
    bookMeta: state.bookMeta ?? {},
    trainingProgress: state.trainingProgress ?? {},
    lineMeta: state.lineMeta ?? {},
    outlineSheets: state.outlineSheets ?? {},
    chapterTrainingStates: state.chapterTrainingStates ?? {},
    sm2Records,
    preferences: state.preferences,
    lastOpened: state.lastOpened,
    myGames,
  };
  const payload = JSON.stringify(envelope, null, 2);
  const blob = new Blob([payload], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const dateStr = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `marin-english-opening-backup-${dateStr}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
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
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
