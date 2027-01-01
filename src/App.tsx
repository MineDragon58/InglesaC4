import { useCallback, useEffect, useMemo, useState } from 'react';
import { Chess } from 'chess.js';
import type {
  AppView,
  BoardThemeId,
  BookProcessingMeta,
  BookSource,
  ChapterRecord,
  ChapterWaveState,
  CommentFontSizeId,
  ContinuationGroup,
  DatabaseState,
  ImportedLine,
  LineStudyMeta,
  MyGameColor,
  MyGameRecord,
  PathStep,
  PositionEntry,
  Sm2Record,
  VariationNode,
} from './types/database';
import {
  STANDARD_STARTING_FEN,
  getMoveNumberAndTurn,
  normalizeFen,
  parseMoveSequence,
} from './lib/chessUtils';
import {
  annotatePathWithDatabase,
  buildDatabaseIndex,
  queryPosition,
  variationNodesToPath,
} from './lib/databaseIndex';
import { exportLineToPgn, findNodePathInLine, parsePgnText } from './lib/pgnParser';
import { mergeLinesByChapter, resolveTargetInUnifiedLines } from './lib/chapterTreeMerger';
import { promoteVariationInDatabaseLines } from './lib/promoteVariation';
import {
  countSubtreeMoves,
  deleteVariationFromDatabaseLines,
  findNodeWithContext,
} from './lib/deleteVariation';
import {
  addVariationMoveInDatabaseLines,
  getNextMoveToReplace,
  replaceNextMoveInDatabaseLines,
  updateNodeCommentInDatabaseLines,
  type PendingEditMove,
} from './lib/studyEdit';
import { prioritizePositionRecordForActiveLine } from './lib/studyContinuationPriority';
import {
  deleteMyGameAsync,
  deleteSm2RecordsByKeysAsync,
  exportDatabaseAsJson,
  loadDatabaseState,
  loadDatabaseStateAsync,
  loadMyGamesAsync,
  loadSm2RecordsAsync,
  mergeDatabaseBackup,
  mergeMyGames,
  mergeSm2Records,
  parseBackupWithMyGames,
  saveDatabaseStateAsync,
  saveMyGameAsync,
  saveMyGamesBulkAsync,
  saveSm2RecordAsync,
  saveSm2RecordsBulkAsync,
  updateNodeSourceIdRecursive,
} from './lib/storage';
import { TopBar } from './components/TopBar';
import { HomeView } from './components/HomeView';
import { LibraryHubView } from './components/LibraryHubView';
import { SequenceSearch } from './components/SequenceSearch';
import { VariationTree } from './components/VariationTree';
import type { ChapterEntryRenamePatch } from './components/LineHierarchySelector';
import { StudyBoard } from './components/StudyBoard';
import { InfoPanel } from './components/InfoPanel';
import { SourcesView } from './components/SourcesView';
import { ImportView } from './components/ImportModal';
import { MarinLibraryView } from './components/MarinLibraryView';
import { SearchView } from './components/SearchView';
import { TrainView, type TrainLaunchTarget } from './components/TrainView';
import { PracticeAiView } from './components/PracticeAiView';
import { MyGamesView } from './components/MyGamesView';

type MobilePane = 'board' | 'tree' | 'info';

export default function App() {
  const [db, setDb] = useState<DatabaseState>(() => loadDatabaseState());
  const [myGames, setMyGames] = useState<MyGameRecord[]>([]);
  const [sm2Records, setSm2Records] = useState<Record<string, Sm2Record>>({});
  const [isHydrated, setIsHydrated] = useState<boolean>(false);
  const [storageBackend, setStorageBackend] = useState<'indexeddb' | 'localstorage' | 'memory'>('indexeddb');
  const [activeView, setActiveView] = useState<AppView>('home');
  const [importTargetSourceId, setImportTargetSourceId] = useState<string>('marin-vol-1');
  const [activeSourceFilter, setActiveSourceFilter] = useState<Set<string>>(
    () => new Set(db.sources.map((s) => s.id))
  );

  // Board & navigation state
  const [startingFen, setStartingFen] = useState<string>(STANDARD_STARTING_FEN);
  const [path, setPath] = useState<PathStep[]>([]);
  const [currentStepIndex, setCurrentStepIndex] = useState<number>(-1);
  const [activeNodeId, setActiveNodeId] = useState<string | null>(null);
  const [activeLineId, setActiveLineId] = useState<string | null>(null);
  const [orientation, setOrientation] = useState<'white' | 'black'>('white');
  const [showContinuationArrows, setShowContinuationArrows] = useState<boolean>(true);
  const [sequenceError, setSequenceError] = useState<string | null>(null);
  const [pendingDeleteTarget, setPendingDeleteTarget] = useState<{
    node: VariationNode;
    line: ImportedLine;
    moveLabel: string;
    descendantsCount: number;
    totalCount: number;
  } | null>(null);
  const [isEditMode, setIsEditMode] = useState<boolean>(false);
  const [pendingEditMove, setPendingEditMove] = useState<PendingEditMove | null>(null);
  const [pgnPreviewOpen, setPgnPreviewOpen] = useState<boolean>(false);
  const [copiedPgn, setCopiedPgn] = useState<boolean>(false);
  const [mobilePane, setMobilePane] = useState<MobilePane>('board');
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [trainLaunchTarget, setTrainLaunchTarget] = useState<TrainLaunchTarget | null>(null);
  const [searchInitialVolumeId, setSearchInitialVolumeId] = useState<string | null>(null);

  const boardTheme: BoardThemeId = db.preferences?.boardTheme ?? 'slate';
  const commentFontSize: CommentFontSizeId = db.preferences?.commentFontSize ?? 'md';

  // Unified Lichess-style chapter trees (1 chapter = 1 recursive tree; 0-move entries hidden)
  const unifiedStudyLines = useMemo(() => mergeLinesByChapter(db.lines), [db.lines]);

  const activeLine = useMemo(
    () =>
      activeLineId
        ? unifiedStudyLines.find((l) => l.id === activeLineId) ??
          db.lines.find((l) => l.id === activeLineId) ??
          null
        : null,
    [unifiedStudyLines, db.lines, activeLineId]
  );

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
  }, []);

  useEffect(() => {
    if (!toastMessage) return;
    const t = window.setTimeout(() => setToastMessage(null), 3600);
    return () => window.clearTimeout(t);
  }, [toastMessage]);

  // Hydrate database from IndexedDB on mount (migrating legacy localStorage automatically)
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      loadDatabaseStateAsync(),
      loadMyGamesAsync(),
      loadSm2RecordsAsync(),
    ]).then(([{ state, backend, migratedFromLocalStorage }, loadedGames, loadedSm2]) => {
      if (cancelled) return;
      setDb(state);
      setMyGames(loadedGames);
      setSm2Records(loadedSm2);
      setActiveSourceFilter(new Set(state.sources.map((s) => s.id)));
      setStorageBackend(backend);
      setIsHydrated(true);
      if (migratedFromLocalStorage) {
        showToast('Datos migrados automáticamente a IndexedDB.');
      }
    });
    return () => {
      cancelled = true;
    };
  }, [showToast]);

  // Persist database automatically in IndexedDB only AFTER initial hydration
  useEffect(() => {
    if (!isHydrated) return;
    void saveDatabaseStateAsync(db);
  }, [db, isHydrated]);

  // Build transposition-aware index across all unified study chapters in active sources
  const index = useMemo(
    () => buildDatabaseIndex(db.sources, unifiedStudyLines, activeSourceFilter),
    [db.sources, unifiedStudyLines, activeSourceFilter]
  );

  // Full index across ALL loaded sources for comparing "Mis partidas" regardless of Study sidebar filters
  const fullRepertoireIndex = useMemo(
    () => buildDatabaseIndex(db.sources, unifiedStudyLines, new Set(db.sources.map((s) => s.id))),
    [db.sources, unifiedStudyLines]
  );

  const annotatedPath = useMemo(
    () => annotatePathWithDatabase(path, index),
    [path, index]
  );

  const currentFen = useMemo(() => {
    if (currentStepIndex < 0 || !annotatedPath[currentStepIndex]) {
      return startingFen;
    }
    return annotatedPath[currentStepIndex].fullFenAfter;
  }, [startingFen, annotatedPath, currentStepIndex]);

  const currentNormalizedFen = useMemo(
    () => normalizeFen(currentFen),
    [currentFen]
  );

  const rawPositionRecord = useMemo(
    () => queryPosition(index, currentFen),
    [index, currentFen]
  );

  const prioritizedPosition = useMemo(
    () => prioritizePositionRecordForActiveLine(rawPositionRecord, activeLine, activeNodeId),
    [rawPositionRecord, activeLine, activeNodeId]
  );

  const positionRecord = prioritizedPosition.record;

  const activeChapterContinuationUcis = useMemo(() => {
    const set = new Set<string>();
    for (const [uci, info] of prioritizedPosition.metaByUci.entries()) {
      if (info.isFromActiveChapter) set.add(uci);
    }
    return set;
  }, [prioritizedPosition.metaByUci]);

  const globalPositionRecord = useMemo(
    () => queryPosition(fullRepertoireIndex, currentFen),
    [fullRepertoireIndex, currentFen]
  );

  // Sync activeNodeId & activeLineId when jumping along the path via arrows/breadcrumb/sequence search
  const syncActiveNodeForStep = useCallback(
    (steps: PathStep[], stepIdx: number) => {
      if (stepIdx < 0) {
        setActiveNodeId(null);
        return;
      }
      const step = steps[stepIdx];
      if (step?.nodeId && index.nodeById.has(step.nodeId)) {
        setActiveNodeId(step.nodeId);
        const ownerLine = index.nodeToLine.get(step.nodeId);
        if (ownerLine) setActiveLineId(ownerLine.id);
        return;
      }
      // Fallback: prefer documented arriving node in the active line, otherwise first match
      const posRec = queryPosition(index, step.fullFenAfter);
      const firstArrivingEntry =
        (activeLineId
          ? posRec.arrivingEntries.find(
              (e) => e.node !== null && e.line.id === activeLineId
            )
          : undefined) ?? posRec.arrivingEntries.find((e) => e.node !== null);
      setActiveNodeId(firstArrivingEntry?.node?.id ?? null);
      if (firstArrivingEntry?.line) {
        setActiveLineId(firstArrivingEntry.line.id);
      }
    },
    [index, activeLineId]
  );

  // Handlers
  const handleToggleSourceFilter = (sourceId: string) => {
    setActiveSourceFilter((prev) => {
      const next = new Set(prev);
      if (next.has(sourceId)) next.delete(sourceId);
      else next.add(sourceId);
      return next;
    });
  };

  const handleSelectAllSources = () => {
    setActiveSourceFilter(new Set(db.sources.map((s) => s.id)));
  };

  const recordLastOpened = useCallback((lineId: string, nodeId: string | null) => {
    setDb((prev) => ({
      ...prev,
      lastOpened: {
        lineId,
        nodeId,
        openedAt: new Date().toISOString(),
      },
    }));
  }, []);

  const handleUpdateLineStudyMeta = useCallback(
    (lineId: string, patch: Partial<LineStudyMeta>) => {
      setDb((prev) => {
        const existing = prev.lineMeta?.[lineId] ?? {};
        return {
          ...prev,
          lineMeta: {
            ...(prev.lineMeta ?? {}),
            [lineId]: {
              ...existing,
              ...patch,
              updatedAt: new Date().toISOString(),
            },
          },
        };
      });
    },
    []
  );

  const handleSaveSm2Record = useCallback((record: Sm2Record) => {
    setSm2Records((prev) => ({
      ...prev,
      [record.key]: record,
    }));
    void saveSm2RecordAsync(record);
  }, []);

  const handleUpdateChapterWaveState = useCallback(
    (chapterKey: string, state: ChapterWaveState) => {
      setDb((prev) => ({
        ...prev,
        chapterTrainingStates: {
          ...(prev.chapterTrainingStates ?? {}),
          [chapterKey]: state,
        },
      }));
    },
    []
  );

  const handleChangeBoardTheme = useCallback((theme: BoardThemeId) => {
    setDb((prev) => ({
      ...prev,
      preferences: {
        ...(prev.preferences ?? {}),
        boardTheme: theme,
      },
    }));
  }, []);

  const handleChangeCommentFontSize = useCallback((size: CommentFontSizeId) => {
    setDb((prev) => ({
      ...prev,
      preferences: {
        ...(prev.preferences ?? {}),
        commentFontSize: size,
      },
    }));
  }, []);

  const handleChangeMyGamesUsername = useCallback((nextUsername: string) => {
    setDb((prev) => ({
      ...prev,
      preferences: {
        ...(prev.preferences ?? {}),
        myGamesUsername: nextUsername,
      },
    }));
  }, []);

  const handleImportMyGames = useCallback(
    async (incomingGames: MyGameRecord[]): Promise<{ added: number; skipped: number }> => {
      const { merged, added, skippedDuplicates } = mergeMyGames(myGames, incomingGames);
      setMyGames(merged);
      const existingIds = new Set(myGames.map((g) => g.id));
      const newOnes = merged.filter((g) => !existingIds.has(g.id));
      if (newOnes.length > 0) {
        await saveMyGamesBulkAsync(newOnes);
      }
      if (added > 0) {
        showToast(`${added} ${added === 1 ? 'partida guardada' : 'partidas guardadas'} en Mis partidas.`);
      }
      return { added, skipped: skippedDuplicates };
    },
    [myGames, showToast]
  );

  const handleUpdateMyGameColor = useCallback(
    async (gameId: string, color: MyGameColor | null) => {
      let updatedRecord: MyGameRecord | null = null;
      setMyGames((prev) =>
        prev.map((g) => {
          if (g.id !== gameId) return g;
          updatedRecord = { ...g, userColor: color };
          return updatedRecord;
        })
      );
      if (updatedRecord) {
        await saveMyGameAsync(updatedRecord);
      }
    },
    []
  );

  const handleDeleteMyGame = useCallback(
    async (gameId: string) => {
      setMyGames((prev) => prev.filter((g) => g.id !== gameId));
      await deleteMyGameAsync(gameId);
      showToast('Partida eliminada de Mis partidas.');
    },
    [showToast]
  );

  const handleSelectNode = (node: VariationNode, line: ImportedLine) => {
    const nodePath = findNodePathInLine(line, node.id);
    if (!nodePath) return;
    const steps = variationNodesToPath(nodePath);
    setPendingEditMove(null);
    setStartingFen(line.startingFen);
    setPath(steps);
    setCurrentStepIndex(steps.length - 1);
    setActiveNodeId(node.id);
    setActiveLineId(line.id);
    setSequenceError(null);
    setMobilePane('board');
    recordLastOpened(line.id, node.id);
  };

  const handleSelectLineRoot = (line: ImportedLine) => {
    setPendingEditMove(null);
    setStartingFen(line.startingFen);
    setPath([]);
    setCurrentStepIndex(-1);
    setActiveNodeId(null);
    setActiveLineId(line.id);
    setSequenceError(null);
    setMobilePane('board');
    recordLastOpened(line.id, null);
  };

  const handleToggleEditMode = useCallback(() => {
    setIsEditMode((prev) => {
      if (prev) {
        setPendingEditMove(null);
      }
      return !prev;
    });
  }, []);

  const handleMakeMove = useCallback(
    (from: string, to: string, promotion?: string): boolean => {
      try {
        // When a pending edit move is awaiting confirmation, ignore board drags until resolved
        if (pendingEditMove) {
          return false;
        }

        const chess = new Chess(currentFen);
        const moved = chess.move({
          from,
          to,
          promotion: promotion as 'q' | 'r' | 'b' | 'n' | undefined,
        });
        if (!moved) return false;

        const uci = `${moved.from}${moved.to}${moved.promotion ?? ''}`;
        const { moveNumber, turn } = getMoveNumberAndTurn(moved.before);

        // If the move matches the already-queued next step in `path`, just advance!
        const nextQueued = path[currentStepIndex + 1];
        if (nextQueued && nextQueued.uci === uci) {
          setCurrentStepIndex(currentStepIndex + 1);
          syncActiveNodeForStep(path, currentStepIndex + 1);
          setSequenceError(null);
          return true;
        }

        // Edit Mode: check against the active line's direct children first
        if (isEditMode) {
          const targetLine =
            activeLine ??
            positionRecord.arrivingEntries[0]?.line ??
            unifiedStudyLines[0] ??
            null;

          if (!targetLine) {
            showToast('Importa o abre un capítulo para poder editar jugadas.');
            return false;
          }

          // Determine parent context inside targetLine
          const parentCtx = activeNodeId ? findNodeWithContext(targetLine, activeNodeId) : null;
          const parentNodeId = parentCtx ? parentCtx.node.id : null;
          const parentUciPath = parentCtx ? parentCtx.uciPath : [];
          const directSiblings = parentCtx
            ? parentCtx.node.children
            : currentStepIndex === -1
              ? targetLine.rootNodes
              : null;

          // If this move already exists as a direct child in the active chapter, advance into it
          if (directSiblings) {
            const existingChild = directSiblings.find((c) => c.uci === uci);
            if (existingChild) {
              const nodePath = findNodePathInLine(targetLine, existingChild.id);
              if (nodePath) {
                const steps = variationNodesToPath(nodePath);
                setStartingFen(targetLine.startingFen);
                setPath(steps);
                setCurrentStepIndex(steps.length - 1);
                setActiveNodeId(existingChild.id);
                setActiveLineId(targetLine.id);
                setSequenceError(null);
                recordLastOpened(targetLine.id, existingChild.id);
                return true;
              }
            }
          }

          // If we are anchored to a valid documented position in targetLine, open quick-action bar
          if (parentCtx || currentStepIndex === -1) {
            const replaceTarget = getNextMoveToReplace(
              targetLine,
              parentNodeId,
              nextQueued?.nodeId ?? null
            );
            setPendingEditMove({
              san: moved.san,
              uci,
              from: moved.from,
              to: moved.to,
              promotion: moved.promotion,
              fenBefore: normalizeFen(moved.before),
              fenAfter: normalizeFen(moved.after),
              fullFenAfter: moved.after,
              moveNumber,
              turn,
              ply: currentStepIndex + 2,
              parentNodeId,
              parentUciPath,
              parentLineId: targetLine.id,
              replaceTarget,
            });
            setSequenceError(null);
            return true;
          }

          showToast('Vuelve a una posición documentada del capítulo para insertar jugadas.');
          return false;
        }

        // Check if this move matches a documented continuation from the current FEN
        const contMatch = positionRecord.continuations.find((c) => c.uci === uci);
        let chosenNodeId: string | undefined;
        if (contMatch) {
          // Prefer continuing within the active node's own line if available
          const sameLineEntry = activeNodeId
            ? contMatch.entries.find(
                (e) => e.node.parentId === activeNodeId
              )
            : undefined;
          chosenNodeId = (sameLineEntry ?? contMatch.entries[0]).node.id;
        }

        const newStep: PathStep = {
          san: moved.san,
          uci,
          from: moved.from,
          to: moved.to,
          promotion: moved.promotion,
          fenBefore: normalizeFen(moved.before),
          fenAfter: normalizeFen(moved.after),
          fullFenAfter: moved.after,
          ply: currentStepIndex + 2,
          moveNumber,
          turn,
          nodeId: chosenNodeId,
          isDocumented: Boolean(contMatch),
        };

        const newPath = [...path.slice(0, currentStepIndex + 1), newStep];
        setPath(newPath);
        setCurrentStepIndex(newPath.length - 1);
        setActiveNodeId(chosenNodeId ?? null);
        if (chosenNodeId) {
          const ownerLine = index.nodeToLine.get(chosenNodeId);
          if (ownerLine) setActiveLineId(ownerLine.id);
        }
        setSequenceError(null);
        return true;
      } catch {
        return false;
      }
    },
    [
      pendingEditMove,
      currentFen,
      path,
      currentStepIndex,
      isEditMode,
      activeLine,
      unifiedStudyLines,
      positionRecord,
      activeNodeId,
      syncActiveNodeForStep,
      recordLastOpened,
      showToast,
      index,
    ]
  );

  const handleConfirmAddVariation = useCallback(() => {
    if (!pendingEditMove) return;
    const targetLine =
      unifiedStudyLines.find((l) => l.id === pendingEditMove.parentLineId) ??
      db.lines.find((l) => l.id === pendingEditMove.parentLineId) ??
      activeLine;
    if (!targetLine) {
      setPendingEditMove(null);
      return;
    }

    const res = addVariationMoveInDatabaseLines({
      dbLines: db.lines,
      unifiedLine: targetLine,
      parentUciPath: pendingEditMove.parentUciPath,
      moveData: pendingEditMove,
    });

    setPendingEditMove(null);

    if (res.changed) {
      setDb((prev) => ({
        ...prev,
        lines: res.nextDbLines,
      }));
    }

    const nextLine = res.nextUnifiedLine ?? targetLine;
    if (res.insertedNode) {
      const nodePath = findNodePathInLine(nextLine, res.insertedNode.id);
      if (nodePath) {
        const steps = variationNodesToPath(nodePath);
        setStartingFen(nextLine.startingFen);
        setPath(steps);
        setCurrentStepIndex(steps.length - 1);
        setActiveNodeId(res.insertedNode.id);
        setActiveLineId(nextLine.id);
        recordLastOpened(nextLine.id, res.insertedNode.id);
      }
    }

    const moveLabel =
      pendingEditMove.turn === 'w'
        ? `${pendingEditMove.moveNumber}. ${pendingEditMove.san}`
        : `${pendingEditMove.moveNumber}... ${pendingEditMove.san}`;
    showToast(
      res.alreadyExisted
        ? `La jugada ${moveLabel} ya existía en esta variante.`
        : `Variante ${moveLabel} añadida y guardada.`
    );
  }, [pendingEditMove, unifiedStudyLines, db.lines, activeLine, recordLastOpened, showToast]);

  const handleConfirmReplaceMove = useCallback(() => {
    if (!pendingEditMove || !pendingEditMove.replaceTarget) return;
    const targetLine =
      unifiedStudyLines.find((l) => l.id === pendingEditMove.parentLineId) ??
      db.lines.find((l) => l.id === pendingEditMove.parentLineId) ??
      activeLine;
    if (!targetLine) {
      setPendingEditMove(null);
      return;
    }

    const res = replaceNextMoveInDatabaseLines({
      dbLines: db.lines,
      unifiedLine: targetLine,
      parentUciPath: pendingEditMove.parentUciPath,
      replaceUci: pendingEditMove.replaceTarget.uci,
      moveData: pendingEditMove,
      sm2Records,
    });

    setPendingEditMove(null);

    if (!res.changed) return;

    setDb((prev) => ({
      ...prev,
      lines: res.nextDbLines,
    }));

    if (res.orphanedSm2Keys.length > 0) {
      setSm2Records((prev) => {
        const next = { ...prev };
        for (const k of res.orphanedSm2Keys) delete next[k];
        return next;
      });
      void deleteSm2RecordsByKeysAsync(res.orphanedSm2Keys);
    }

    const nextLine = res.nextUnifiedLine ?? targetLine;
    if (res.replacedNode) {
      const nodePath = findNodePathInLine(nextLine, res.replacedNode.id);
      if (nodePath) {
        const steps = variationNodesToPath(nodePath);
        setStartingFen(nextLine.startingFen);
        setPath(steps);
        setCurrentStepIndex(steps.length - 1);
        setActiveNodeId(res.replacedNode.id);
        setActiveLineId(nextLine.id);
        recordLastOpened(nextLine.id, res.replacedNode.id);
      }
    }

    const moveLabel =
      pendingEditMove.turn === 'w'
        ? `${pendingEditMove.moveNumber}. ${pendingEditMove.san}`
        : `${pendingEditMove.moveNumber}... ${pendingEditMove.san}`;
    const droppedNote =
      res.droppedDescendantsCount > 0
        ? ` (${res.droppedDescendantsCount} ${res.droppedDescendantsCount === 1 ? 'jugada posterior borrada' : 'jugadas posteriores borradas'})`
        : '';
    showToast(
      `Reemplazada ${pendingEditMove.replaceTarget.moveLabel} por ${moveLabel}${droppedNote}.`
    );
  }, [pendingEditMove, unifiedStudyLines, db.lines, activeLine, sm2Records, recordLastOpened, showToast]);

  const handleCancelPendingEditMove = useCallback(() => {
    setPendingEditMove(null);
  }, []);

  const handleUpdateNodeComment = useCallback(
    (nodeId: string, line: ImportedLine, newComment: string) => {
      const res = updateNodeCommentInDatabaseLines({
        dbLines: db.lines,
        unifiedLine: line,
        targetNodeId: nodeId,
        newComment,
      });
      if (!res.changed) return;
      setDb((prev) => ({
        ...prev,
        lines: res.nextDbLines,
      }));
      showToast(newComment.trim() ? 'Comentario guardado.' : 'Comentario eliminado.');
    },
    [db.lines, showToast]
  );

  const handlePlayContinuation = (cont: ContinuationGroup) => {
    const preferredEntry =
      (activeNodeId
        ? cont.entries.find((e) => e.node.parentId === activeNodeId)
        : undefined) ?? cont.entries[0];

    const chess = new Chess(currentFen);
    let moved;
    try {
      moved = chess.move({
        from: cont.from,
        to: cont.to,
        promotion: cont.promotion as 'q' | 'r' | 'b' | 'n' | undefined,
      });
    } catch {
      return;
    }
    if (!moved) return;

    const { moveNumber, turn } = getMoveNumberAndTurn(moved.before);
    const newStep: PathStep = {
      san: moved.san,
      uci: cont.uci,
      from: cont.from,
      to: cont.to,
      promotion: cont.promotion,
      fenBefore: normalizeFen(moved.before),
      fenAfter: normalizeFen(moved.after),
      fullFenAfter: moved.after,
      ply: currentStepIndex + 2,
      moveNumber,
      turn,
      nodeId: preferredEntry.node.id,
      isDocumented: true,
    };

    const newPath = [...path.slice(0, currentStepIndex + 1), newStep];
    setPath(newPath);
    setCurrentStepIndex(newPath.length - 1);
    setActiveNodeId(preferredEntry.node.id);
    setActiveLineId(preferredEntry.line.id);
    setSequenceError(null);
    setMobilePane('board');
  };

  const handleJumpToEntry = (entry: PositionEntry) => {
    if (entry.node) {
      handleSelectNode(entry.node, entry.line);
    } else {
      handleSelectLineRoot(entry.line);
    }
  };

  const handleSearchSequence = (sequenceText: string) => {
    if (!sequenceText.trim()) {
      setStartingFen(STANDARD_STARTING_FEN);
      setPath([]);
      setCurrentStepIndex(-1);
      setActiveNodeId(null);
      setSequenceError(null);
      return;
    }

    const parsed = parseMoveSequence(sequenceText, STANDARD_STARTING_FEN);
    if (parsed.error) {
      setSequenceError(parsed.error);
      return;
    }

    const annotated = annotatePathWithDatabase(parsed.steps, index);
    setStartingFen(STANDARD_STARTING_FEN);
    setPath(annotated);
    setCurrentStepIndex(annotated.length - 1);
    syncActiveNodeForStep(annotated, annotated.length - 1);
    setSequenceError(null);
    setMobilePane('board');
  };

  const handleGoToStep = useCallback(
    (stepIdx: number) => {
      setPendingEditMove(null);
      const clamped = Math.max(-1, Math.min(path.length - 1, stepIdx));
      setCurrentStepIndex(clamped);
      syncActiveNodeForStep(path, clamped);
    },
    [path, syncActiveNodeForStep]
  );

  const handleGoFirst = useCallback(() => handleGoToStep(-1), [handleGoToStep]);
  const handleGoBack = useCallback(
    () => handleGoToStep(currentStepIndex - 1),
    [handleGoToStep, currentStepIndex]
  );
  const handleGoEnd = useCallback(
    () => handleGoToStep(path.length - 1),
    [handleGoToStep, path.length]
  );

  const handleGoForward = useCallback(() => {
    if (currentStepIndex < path.length - 1) {
      handleGoToStep(currentStepIndex + 1);
      return;
    }
    // If at end of current path and there is a documented continuation, follow the first one
    if (positionRecord.continuations.length > 0) {
      const preferred = positionRecord.continuations[0];
      handleMakeMove(preferred.from, preferred.to, preferred.promotion);
    }
  }, [currentStepIndex, path.length, handleGoToStep, positionRecord.continuations, handleMakeMove]);

  const handleReturnToLastDocumented = () => {
    for (let i = path.length - 1; i >= 0; i--) {
      if (annotatedPath[i]?.isDocumented) {
        handleGoToStep(i);
        return;
      }
    }
    handleGoToStep(-1);
  };

  // Global keyboard navigation for study workflow
  useEffect(() => {
    if (activeView !== 'study') return;

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      if (pgnPreviewOpen) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setPgnPreviewOpen(false);
        }
        return;
      }

      if (pendingDeleteTarget) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setPendingDeleteTarget(null);
        }
        return;
      }

      if (pendingEditMove) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setPendingEditMove(null);
        }
        return;
      }

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        handleGoBack();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        handleGoForward();
      } else if (e.key === 'Home') {
        e.preventDefault();
        handleGoFirst();
      } else if (e.key === 'End') {
        e.preventDefault();
        handleGoEnd();
      } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        setOrientation((o) => (o === 'white' ? 'black' : 'white'));
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeView,
    pgnPreviewOpen,
    pendingDeleteTarget,
    pendingEditMove,
    handleGoBack,
    handleGoForward,
    handleGoFirst,
    handleGoEnd,
  ]);

  // Import / Edit / Delete actions
  const handleImportLines = (newLines: ImportedLine[]) => {
    const unifiedNew = mergeLinesByChapter(newLines);
    const toStore = unifiedNew.length > 0 ? unifiedNew : newLines;

    setDb((prev) => ({
      ...prev,
      lines: [...prev.lines, ...toStore],
    }));

    // Ensure target source filter is enabled so the user immediately sees imported lines
    setActiveSourceFilter((prev) => {
      const next = new Set(prev);
      for (const l of toStore) next.add(l.sourceId);
      return next;
    });

    if (toStore[0]) {
      setStartingFen(toStore[0].startingFen);
      setPath([]);
      setCurrentStepIndex(-1);
      setActiveNodeId(null);
      setActiveLineId(toStore[0].id);
    }

    setActiveView('study');
    showToast(
      `Se han incorporado ${toStore.length} ${
        toStore.length === 1 ? 'capítulo' : 'capítulos'
      } a la base de datos.`
    );
  };

  const handleUpdateLineProvenance = (
    lineId: string,
    updates: { chapter: string; page: string; section: string; sourceId: string }
  ) => {
    const updateNodes = (nodes: VariationNode[], sourceId: string): VariationNode[] =>
      nodes.map((n) => ({
        ...n,
        sourceId,
        children: updateNodes(n.children, sourceId),
      }));

    setDb((prev) => ({
      ...prev,
      lines: prev.lines.map((l) => {
        if (l.id !== lineId) return l;
        return {
          ...l,
          sourceId: updates.sourceId,
          provenance: {
            ...l.provenance,
            sourceId: updates.sourceId,
            chapter: updates.chapter,
            page: updates.page,
            section: updates.section || undefined,
          },
          rootNodes: updateNodes(l.rootNodes, updates.sourceId),
        };
      }),
    }));
    showToast('Procedencia editorial actualizada.');
  };

  const handlePromoteVariation = useCallback(
    (node: VariationNode, line: ImportedLine) => {
      const { nextDbLines, changed, promotedLine } = promoteVariationInDatabaseLines(
        db.lines,
        line,
        node.id
      );
      if (!changed || !promotedLine) return;

      setDb((prev) => ({
        ...prev,
        lines: nextDbLines,
      }));

      const nodePath = findNodePathInLine(promotedLine, node.id);
      if (nodePath) {
        const steps = variationNodesToPath(nodePath);
        setStartingFen(promotedLine.startingFen);
        setPath(steps);
        setCurrentStepIndex(steps.length - 1);
        setActiveNodeId(node.id);
        setActiveLineId(promotedLine.id);
        recordLastOpened(promotedLine.id, node.id);
      }

      showToast('Variante convertida en línea principal.');
    },
    [db.lines, recordLastOpened, showToast]
  );

  const executeDeleteFromHere = useCallback(
    (node: VariationNode, line: ImportedLine) => {
      const moveLabel =
        node.turn === 'w'
          ? `${node.moveNumber}. ${node.san}`
          : `${node.moveNumber}... ${node.san}`;

      const result = deleteVariationFromDatabaseLines(
        db.lines,
        line,
        node.id,
        sm2Records
      );
      if (!result.changed) return;

      setDb((prev) => ({
        ...prev,
        lines: result.nextDbLines,
      }));

      if (result.orphanedSm2Keys.length > 0) {
        setSm2Records((prev) => {
          const next = { ...prev };
          for (const k of result.orphanedSm2Keys) delete next[k];
          return next;
        });
        void deleteSm2RecordsByKeysAsync(result.orphanedSm2Keys);
      }

      const activeWasDeleted =
        activeLineId === line.id &&
        activeNodeId !== null &&
        result.deletedIds.has(activeNodeId);

      if (activeWasDeleted) {
        if (result.nextUnifiedLine && result.fallbackParentNode) {
          const parentPath = findNodePathInLine(
            result.nextUnifiedLine,
            result.fallbackParentNode.id
          );
          if (parentPath) {
            const steps = variationNodesToPath(parentPath);
            setStartingFen(result.nextUnifiedLine.startingFen);
            setPath(steps);
            setCurrentStepIndex(steps.length - 1);
            setActiveNodeId(result.fallbackParentNode.id);
            setActiveLineId(result.nextUnifiedLine.id);
            recordLastOpened(result.nextUnifiedLine.id, result.fallbackParentNode.id);
          }
        } else {
          // Deleted a root first move (or emptied the chapter): move cursor to starting root
          const fen = result.nextUnifiedLine?.startingFen ?? line.startingFen;
          const nextLineId = result.nextUnifiedLine?.id ?? null;
          setStartingFen(fen);
          setPath([]);
          setCurrentStepIndex(-1);
          setActiveNodeId(null);
          setActiveLineId(nextLineId);
          if (nextLineId) {
            recordLastOpened(nextLineId, null);
          }
        }
      }

      const sm2Note =
        result.orphanedSm2Keys.length > 0
          ? ` (${result.orphanedSm2Keys.length} ${result.orphanedSm2Keys.length === 1 ? 'tarjeta SM-2 limpiada' : 'tarjetas SM-2 limpiadas'})`
          : '';
      showToast(
        result.totalDeletedMoves === 1
          ? `Jugada ${moveLabel} eliminada${sm2Note}.`
          : `Eliminada ${moveLabel} y ${result.totalDeletedMoves - 1} ${result.totalDeletedMoves - 1 === 1 ? 'siguiente' : 'siguientes'}${sm2Note}.`
      );
    },
    [db.lines, sm2Records, activeLineId, activeNodeId, recordLastOpened, showToast]
  );

  const handleRequestDeleteFromHere = useCallback(
    (node: VariationNode, line: ImportedLine) => {
      const { totalMoves, descendantsCount } = countSubtreeMoves(node);
      if (descendantsCount === 0 && !isEditMode) {
        executeDeleteFromHere(node, line);
        return;
      }
      const moveLabel =
        node.turn === 'w'
          ? `${node.moveNumber}. ${node.san}`
          : `${node.moveNumber}... ${node.san}`;
      setPendingDeleteTarget({
        node,
        line,
        moveLabel,
        descendantsCount,
        totalCount: totalMoves,
      });
    },
    [executeDeleteFromHere, isEditMode]
  );

  const canDeleteCurrentMove = useMemo(() => {
    if (currentStepIndex < 0 || !activeLine || !activeNodeId) return false;
    return Boolean(findNodeWithContext(activeLine, activeNodeId));
  }, [currentStepIndex, activeLine, activeNodeId]);

  const handleDeleteCurrentMoveFromBar = useCallback(() => {
    if (!activeLine || !activeNodeId) return;
    const ctx = findNodeWithContext(activeLine, activeNodeId);
    if (!ctx) return;
    handleRequestDeleteFromHere(ctx.node, activeLine);
  }, [activeLine, activeNodeId, handleRequestDeleteFromHere]);

  const handleDeleteLine = (lineId: string) => {
    setDb((prev) => ({
      ...prev,
      lines: prev.lines.filter((l) => l.id !== lineId),
    }));
    showToast('Entrada eliminada de la base.');
  };

  const collectMatchingRawLineIds = (
    allLines: ImportedLine[],
    targets: ImportedLine[]
  ): Set<string> => {
    const normalizeChapterKey = (val: string) =>
      val
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\s+/g, ' ')
        .trim();

    const targetIdSet = new Set(targets.map((t) => t.id));
    const targetSignatures = new Set(
      targets.map((t) => {
        const ch = normalizeChapterKey(t.provenance.chapter || t.title || 'Sin capítulo');
        const fen = normalizeFen(t.normalizedStartingFen || t.startingFen);
        return `${t.sourceId}::${ch}::${fen}`;
      })
    );

    const matchedIds = new Set<string>();
    for (const line of allLines) {
      if (targetIdSet.has(line.id)) {
        matchedIds.add(line.id);
        continue;
      }
      const ch = normalizeChapterKey(line.provenance.chapter || line.title || 'Sin capítulo');
      const fen = normalizeFen(line.normalizedStartingFen || line.startingFen);
      if (targetSignatures.has(`${line.sourceId}::${ch}::${fen}`)) {
        matchedIds.add(line.id);
      }
    }
    return matchedIds;
  };

  const handleRenameChapterLines = (
    targetLines: ImportedLine[],
    patch: ChapterEntryRenamePatch
  ) => {
    if (targetLines.length === 0) return;
    const matchedIds = collectMatchingRawLineIds(db.lines, targetLines);
    if (matchedIds.size === 0) return;

    const now = new Date().toISOString();
    const shouldRenameTitle = patch.isSingleEntry || targetLines.length === 1;

    setDb((prev) => {
      const nextLines = prev.lines.map((line) => {
        if (!matchedIds.has(line.id)) return line;
        return {
          ...line,
          sourceId: patch.sourceId,
          title: shouldRenameTitle ? patch.chapterLabel : line.title,
          headers: {
            ...line.headers,
            Chapter: patch.chapterLabel,
          },
          provenance: {
            ...line.provenance,
            sourceId: patch.sourceId,
            chapter: patch.chapterLabel,
          },
          rootNodes: updateNodeSourceIdRecursive(line.rootNodes, patch.sourceId),
        };
      });

      const nextChapters = (prev.chapters ?? []).map((ch) => {
        const linkedIds = ch.importedLineIds ?? [];
        if (linkedIds.length === 0) return ch;
        const allLinkedMatched = linkedIds.every((id) => matchedIds.has(id));
        if (!allLinkedMatched) return ch;
        return {
          ...ch,
          bookId: patch.sourceId,
          number: patch.chapterNumber || ch.number,
          title: patch.chapterTitle || patch.chapterLabel,
          updatedAt: now,
        };
      });

      return {
        ...prev,
        lines: nextLines,
        chapters: nextChapters,
      };
    });

    // Ensure the target volume stays visible in the active source filter
    setActiveSourceFilter((prev) => {
      if (prev.has(patch.sourceId)) return prev;
      const next = new Set(prev);
      next.add(patch.sourceId);
      return next;
    });

    showToast(`Entrada actualizada: ${patch.chapterLabel}.`);
  };

  const handleDeleteChapterLines = (
    targetLines: ImportedLine[],
    displayLabel: string
  ) => {
    if (targetLines.length === 0) return;
    const matchedIds = collectMatchingRawLineIds(db.lines, targetLines);
    if (matchedIds.size === 0) return;

    const nextRawLines = db.lines.filter((l) => !matchedIds.has(l.id));
    const remainingUnified = mergeLinesByChapter(nextRawLines);
    const activeLineWasDeleted = Boolean(
      (activeLineId && matchedIds.has(activeLineId)) ||
        (activeNodeId &&
          (() => {
            const owner = index.nodeToLine.get(activeNodeId);
            return owner ? matchedIds.has(owner.id) : false;
          })())
    );

    const nextFallbackLine =
      remainingUnified.find((l) => activeSourceFilter.has(l.sourceId)) ??
      remainingUnified[0] ??
      null;

    setDb((prev) => {
      const filteredLines = prev.lines.filter((l) => !matchedIds.has(l.id));
      const nextChapters = (prev.chapters ?? [])
        .map((ch) => {
          const prevIds = ch.importedLineIds ?? [];
          if (!prevIds.some((id) => matchedIds.has(id))) return ch;
          const remainingIds = prevIds.filter((id) => !matchedIds.has(id));
          return {
            ...ch,
            importedLineIds: remainingIds,
            updatedAt: new Date().toISOString(),
          };
        })
        .filter((ch) => {
          const orig = (prev.chapters ?? []).find((o) => o.id === ch.id);
          const hadLinks = (orig?.importedLineIds ?? []).length > 0;
          const nowEmpty = (ch.importedLineIds ?? []).length === 0;
          return !(hadLinks && nowEmpty);
        });

      const nextLineMeta = { ...(prev.lineMeta ?? {}) };
      const nextOutlineSheets = { ...(prev.outlineSheets ?? {}) };
      for (const id of matchedIds) {
        delete nextLineMeta[id];
        delete nextOutlineSheets[id];
      }

      const nextLastOpened =
        prev.lastOpened && matchedIds.has(prev.lastOpened.lineId)
          ? nextFallbackLine
            ? {
                lineId: nextFallbackLine.id,
                nodeId: null,
                openedAt: new Date().toISOString(),
              }
            : undefined
          : prev.lastOpened;

      return {
        ...prev,
        lines: filteredLines,
        chapters: nextChapters,
        lineMeta: nextLineMeta,
        outlineSheets: nextOutlineSheets,
        lastOpened: nextLastOpened,
      };
    });

    const sm2KeysToDelete: string[] = [];
    const sm2RecordsToUpdate: Sm2Record[] = [];
    for (const r of Object.values(sm2Records)) {
      const allIds = r.lineIds && r.lineIds.length > 0 ? r.lineIds : [r.lineId];
      const hitsDeleted = allIds.some((id) => matchedIds.has(id));
      if (!hitsDeleted) continue;
      const survivingIds = allIds.filter((id) => !matchedIds.has(id));
      if (survivingIds.length === 0) {
        sm2KeysToDelete.push(r.key);
      } else {
        sm2RecordsToUpdate.push({
          ...r,
          lineId: survivingIds[0],
          lineIds: survivingIds,
        });
      }
    }
    if (sm2KeysToDelete.length > 0 || sm2RecordsToUpdate.length > 0) {
      setSm2Records((prev) => {
        const next = { ...prev };
        for (const k of sm2KeysToDelete) delete next[k];
        for (const r of sm2RecordsToUpdate) next[r.key] = r;
        return next;
      });
      if (sm2KeysToDelete.length > 0) void deleteSm2RecordsByKeysAsync(sm2KeysToDelete);
      if (sm2RecordsToUpdate.length > 0) void saveSm2RecordsBulkAsync(sm2RecordsToUpdate);
    }

    if (activeLineWasDeleted) {
      if (nextFallbackLine) {
        setStartingFen(nextFallbackLine.startingFen);
        setPath([]);
        setCurrentStepIndex(-1);
        setActiveNodeId(null);
        setActiveLineId(nextFallbackLine.id);
        setActiveSourceFilter((prev) => {
          if (prev.has(nextFallbackLine.sourceId)) return prev;
          const next = new Set(prev);
          next.add(nextFallbackLine.sourceId);
          return next;
        });
      } else {
        setStartingFen(STANDARD_STARTING_FEN);
        setPath([]);
        setCurrentStepIndex(-1);
        setActiveNodeId(null);
        setActiveLineId(null);
      }
      setSequenceError(null);
    }

    showToast(`Capítulo eliminado de IndexedDB: ${displayLabel}.`);
  };

  const handleImportDatabaseJson = async (file: File) => {
    try {
      const text = await file.text();
      const {
        state: parsed,
        myGames: incomingGames,
        sm2Records: incomingSm2,
      } = parseBackupWithMyGames(text);
      const { merged, stats } = mergeDatabaseBackup(db, parsed);
      setDb(merged);
      setActiveSourceFilter(new Set(merged.sources.map((s) => s.id)));
      let gamesNote = '';
      if (incomingGames.length > 0) {
        const gameMerge = mergeMyGames(myGames, incomingGames);
        setMyGames(gameMerge.merged);
        const existingIds = new Set(myGames.map((g) => g.id));
        const newOnes = gameMerge.merged.filter((g) => !existingIds.has(g.id));
        if (newOnes.length > 0) await saveMyGamesBulkAsync(newOnes);
        gamesNote = `, ${gameMerge.added} partida(s) propia(s) añadida(s)`;
      }
      let sm2Note = '';
      if (Object.keys(incomingSm2).length > 0) {
        const sm2Merge = mergeSm2Records(sm2Records, incomingSm2);
        setSm2Records(sm2Merge.merged);
        const changed = Object.values(sm2Merge.merged).filter(
          (rec) => sm2Records[rec.key]?.updatedAt !== rec.updatedAt
        );
        if (changed.length > 0) await saveSm2RecordsBulkAsync(changed);
        if (sm2Merge.added + sm2Merge.updated > 0) {
          sm2Note = `, ${sm2Merge.added + sm2Merge.updated} registro(s) SM-2`;
        }
      }
      const msg = `Copia restaurada: ${stats.addedChapters} capítulo(s) añadido(s), ${stats.updatedChapters} actualizado(s), ${stats.skippedDuplicateChapters} duplicado(s) omitido(s)${gamesNote}${sm2Note}.`;
      showToast(msg);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'No se pudo leer el archivo JSON.');
    }
  };

  const handleExportLibraryBackup = () => {
    exportDatabaseAsJson(db, myGames, sm2Records);
    const totalChapters = (db.chapters ?? []).length;
    showToast(
      `Copia de seguridad exportada (${totalChapters} capítulo(s), ${db.lines.length} línea(s), ${myGames.length} partida(s) propia(s) y ${Object.keys(sm2Records).length} SM-2).`
    );
  };

  const handleImportLibraryBackup = async (
    file: File
  ): Promise<{ ok: boolean; message: string }> => {
    try {
      const text = await file.text();
      const {
        state: parsed,
        myGames: incomingGames,
        sm2Records: incomingSm2,
      } = parseBackupWithMyGames(text);
      const { merged, stats } = mergeDatabaseBackup(db, parsed);
      setDb(merged);
      setActiveSourceFilter(new Set(merged.sources.map((s) => s.id)));
      const parts: string[] = [];
      parts.push(`${stats.addedChapters} capítulo(s) añadido(s)`);
      if (stats.updatedChapters > 0) parts.push(`${stats.updatedChapters} actualizado(s)`);
      if (stats.skippedDuplicateChapters > 0) {
        parts.push(`${stats.skippedDuplicateChapters} duplicado(s) omitido(s)`);
      }
      if (stats.addedLines > 0) parts.push(`${stats.addedLines} línea(s) PGN añadida(s)`);
      if (incomingGames.length > 0) {
        const gameMerge = mergeMyGames(myGames, incomingGames);
        setMyGames(gameMerge.merged);
        const existingIds = new Set(myGames.map((g) => g.id));
        const newOnes = gameMerge.merged.filter((g) => !existingIds.has(g.id));
        if (newOnes.length > 0) await saveMyGamesBulkAsync(newOnes);
        parts.push(`${gameMerge.added} partida(s) propia(s) añadida(s)`);
      }
      if (Object.keys(incomingSm2).length > 0) {
        const sm2Merge = mergeSm2Records(sm2Records, incomingSm2);
        setSm2Records(sm2Merge.merged);
        const changed = Object.values(sm2Merge.merged).filter(
          (rec) => sm2Records[rec.key]?.updatedAt !== rec.updatedAt
        );
        if (changed.length > 0) await saveSm2RecordsBulkAsync(changed);
        if (sm2Merge.added + sm2Merge.updated > 0) {
          parts.push(`${sm2Merge.added + sm2Merge.updated} registro(s) SM-2`);
        }
      }
      const message = `Copia de seguridad restaurada: ${parts.join(', ')}. Total en biblioteca: ${stats.totalChapters} capítulo(s).`;
      showToast(message);
      return { ok: true, message };
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'No se pudo importar el archivo JSON de copia de seguridad.';
      showToast(message);
      return { ok: false, message };
    }
  };

  const handleOpenImportForSource = (sourceId: string) => {
    setImportTargetSourceId(sourceId);
    setActiveView('import');
  };

  const handleOpenSearchResult = (line: ImportedLine, targetNode: VariationNode | null) => {
    const resolved = resolveTargetInUnifiedLines(unifiedStudyLines, line, targetNode);
    setActiveSourceFilter((prev) => {
      if (prev.has(resolved.line.sourceId)) return prev;
      const next = new Set(prev);
      next.add(resolved.line.sourceId);
      return next;
    });
    if (resolved.node) {
      handleSelectNode(resolved.node, resolved.line);
    } else {
      handleSelectLineRoot(resolved.line);
    }
    setActiveView('study');
  };

  const handleTrainSearchResult = (
    line: ImportedLine,
    targetNode: VariationNode | null,
    side?: 'w' | 'b'
  ) => {
    setTrainLaunchTarget({
      lineId: line.id,
      startNodeId: targetNode?.id ?? null,
      side,
    });
    setActiveView('train');
  };

  const handleOpenLineFromHome = (line: ImportedLine, nodeId?: string | null) => {
    const rawTarget = nodeId
      ? findNodePathInLine(line, nodeId)?.slice(-1)[0] ?? null
      : null;
    const resolved = resolveTargetInUnifiedLines(unifiedStudyLines, line, rawTarget);
    setActiveSourceFilter((prev) => {
      if (prev.has(resolved.line.sourceId)) return prev;
      const next = new Set(prev);
      next.add(resolved.line.sourceId);
      return next;
    });
    if (resolved.node) {
      handleSelectNode(resolved.node, resolved.line);
      setActiveView('study');
      return;
    }
    handleSelectLineRoot(resolved.line);
    setActiveView('study');
  };

  const handleTrainFromHome = (
    line: ImportedLine,
    nodeId?: string | null,
    side?: 'w' | 'b'
  ) => {
    setTrainLaunchTarget({
      lineId: line.id,
      startNodeId: nodeId ?? null,
      side,
    });
    setActiveView('train');
  };

  const handleOpenVolumeInSearch = (volumeId: string) => {
    setSearchInitialVolumeId(volumeId);
    setActiveView('search');
  };

  const handleRecordTrainingProgress = useCallback(
    (entry: { lineId: string; side: 'w' | 'b'; accuracy: number; practicedAt: string }) => {
      const key = `${entry.lineId}:${entry.side}`;
      setDb((prev) => {
        const existing = prev.trainingProgress?.[key];
        return {
          ...prev,
          trainingProgress: {
            ...(prev.trainingProgress ?? {}),
            [key]: {
              lineId: entry.lineId,
              side: entry.side,
              lastPracticedAt: entry.practicedAt,
              bestAccuracy: Math.max(existing?.bestAccuracy ?? 0, entry.accuracy),
              lastAccuracy: entry.accuracy,
              attempts: (existing?.attempts ?? 0) + 1,
            },
          },
        };
      });
    },
    []
  );

  // Biblioteca de Marin handlers
  const handleAddBook = (book: BookSource) => {
    setDb((prev) => ({
      ...prev,
      sources: [...prev.sources, book],
      bookMeta: {
        ...(prev.bookMeta ?? {}),
        [book.id]: { status: 'empty' },
      },
    }));
    setActiveSourceFilter((prev) => {
      const next = new Set(prev);
      next.add(book.id);
      return next;
    });
    showToast(`Libro añadido: ${book.title}.`);
  };

  const handleDeleteBook = (bookId: string) => {
    const target = db.sources.find((s) => s.id === bookId);
    if (!target) return;

    if (target.isBuiltinMarin) {
      // Built-in Marin slots are cleared rather than removed
      setDb((prev) => ({
        ...prev,
        lines: prev.lines.filter((l) => l.sourceId !== bookId),
        chapters: (prev.chapters ?? []).filter((c) => c.bookId !== bookId),
        bookMeta: {
          ...(prev.bookMeta ?? {}),
          [bookId]: { status: 'empty' },
        },
      }));
      showToast(`Capítulos y líneas de ${target.shortLabel} vaciados.`);
    } else {
      setDb((prev) => {
        const nextMeta = { ...(prev.bookMeta ?? {}) };
        delete nextMeta[bookId];
        return {
          ...prev,
          sources: prev.sources.filter((s) => s.id !== bookId),
          lines: prev.lines.filter((l) => l.sourceId !== bookId),
          chapters: (prev.chapters ?? []).filter((c) => c.bookId !== bookId),
          bookMeta: nextMeta,
        };
      });
      setActiveSourceFilter((prev) => {
        const next = new Set(prev);
        next.delete(bookId);
        return next;
      });
      showToast(`Libro eliminado: ${target.title}.`);
    }
  };

  const handleReprocessBook = (bookId: string) => {
    setDb((prev) => ({
      ...prev,
      chapters: (prev.chapters ?? []).map((c) =>
        c.bookId === bookId
          ? { ...c, status: 'pending_review', updatedAt: new Date().toISOString() }
          : c
      ),
      bookMeta: {
        ...(prev.bookMeta ?? {}),
        [bookId]: {
          ...(prev.bookMeta?.[bookId] ?? { status: 'pending_review' }),
          status: 'pending_review',
          lastProcessedAt: new Date().toISOString(),
        },
      },
    }));
    showToast('Capítulos marcados para reprocesar y revisar.');
  };

  const handleSaveChapter = (chapter: ChapterRecord, metaUpdate?: BookProcessingMeta) => {
    setDb((prev) => {
      const existing = prev.chapters ?? [];
      const exists = existing.some((c) => c.id === chapter.id);
      const nextChapters = exists
        ? existing.map((c) => (c.id === chapter.id ? chapter : c))
        : [...existing, chapter];
      return {
        ...prev,
        chapters: nextChapters,
        bookMeta: metaUpdate
          ? {
              ...(prev.bookMeta ?? {}),
              [chapter.bookId]: metaUpdate,
            }
          : prev.bookMeta,
      };
    });
    showToast(
      chapter.status === 'verified'
        ? 'Capítulo guardado y verificado.'
        : 'Capítulo guardado como pendiente de revisión.'
    );
  };

  const handleDeleteChapter = (chapterId: string) => {
    setDb((prev) => {
      const target = (prev.chapters ?? []).find((c) => c.id === chapterId);
      const linkedIds = new Set(target?.importedLineIds ?? []);
      return {
        ...prev,
        chapters: (prev.chapters ?? []).filter((c) => c.id !== chapterId),
        lines:
          linkedIds.size > 0
            ? prev.lines.filter((l) => !linkedIds.has(l.id))
            : prev.lines,
      };
    });
    showToast('Capítulo eliminado.');
  };

  const handleUpdateChapterMeta = (
    chapterId: string,
    patch: {
      bookId: string;
      number: string;
      title: string;
      startPage: number;
      endPage: number;
      printedStartPage: string | null;
      printedEndPage: string | null;
    }
  ) => {
    const safeStart = Math.max(1, Math.floor(patch.startPage) || 1);
    const safeEnd = Math.max(safeStart, Math.floor(patch.endPage) || safeStart);
    const printedLabel =
      patch.printedStartPage && patch.printedEndPage
        ? patch.printedStartPage === patch.printedEndPage
          ? `p. ${patch.printedStartPage}`
          : `pp. ${patch.printedStartPage}–${patch.printedEndPage}`
        : patch.printedStartPage
          ? `p. ${patch.printedStartPage}`
          : safeStart === safeEnd
            ? `PDF p. ${safeStart}`
            : `PDF pp. ${safeStart}–${safeEnd}`;
    const chapterLabel = `${patch.number.trim() || 'Cap.'} — ${patch.title.trim()}`;

    setDb((prev) => {
      const target = (prev.chapters ?? []).find((c) => c.id === chapterId);
      if (!target) return prev;
      const linkedIds = new Set(target.importedLineIds ?? []);
      const nextChapters = (prev.chapters ?? []).map((c) =>
        c.id === chapterId
          ? {
              ...c,
              bookId: patch.bookId,
              number: patch.number.trim() || c.number,
              title: patch.title.trim() || c.title,
              startPage: safeStart,
              endPage: safeEnd,
              printedStartPage: patch.printedStartPage,
              printedEndPage: patch.printedEndPage,
              updatedAt: new Date().toISOString(),
            }
          : c
      );
      const nextLines =
        linkedIds.size > 0
          ? prev.lines.map((line) => {
              if (!linkedIds.has(line.id)) return line;
              return {
                ...line,
                sourceId: patch.bookId,
                rootNodes: updateNodeSourceIdRecursive(line.rootNodes, patch.bookId),
                provenance: {
                  ...line.provenance,
                  sourceId: patch.bookId,
                  chapter: chapterLabel,
                  page: printedLabel,
                },
              };
            })
          : prev.lines;
      return {
        ...prev,
        chapters: nextChapters,
        lines: nextLines,
      };
    });
    showToast('Datos del capítulo guardados en IndexedDB.');
  };

  const handleCommitChapterToDatabase = (
    chapter: ChapterRecord,
    newLines: ImportedLine[]
  ) => {
    const unifiedBatch = mergeLinesByChapter(newLines, {
      forceSingleChapterLabel: `${chapter.number} — ${chapter.title}`,
    });
    const finalLines = unifiedBatch.length > 0 ? unifiedBatch : newLines;
    const syncedChapter: ChapterRecord = {
      ...chapter,
      importedLineIds: finalLines.map((l) => l.id),
    };

    setDb((prev) => {
      const existingChapters = prev.chapters ?? [];
      const prevChapter = existingChapters.find((c) => c.id === syncedChapter.id);
      const oldLineIds = new Set(prevChapter?.importedLineIds ?? []);
      const filteredOldLines = prev.lines.filter((l) => !oldLineIds.has(l.id));
      const nextChapters = prevChapter
        ? existingChapters.map((c) => (c.id === syncedChapter.id ? syncedChapter : c))
        : [...existingChapters, syncedChapter];

      const mappedBookStatus: BookProcessingMeta['status'] =
        syncedChapter.status === 'verified' ? 'verified' : 'pending_review';
      return {
        ...prev,
        chapters: nextChapters,
        lines: [...filteredOldLines, ...finalLines],
        bookMeta: {
          ...(prev.bookMeta ?? {}),
          [syncedChapter.bookId]: {
            ...(prev.bookMeta?.[syncedChapter.bookId] ?? { status: mappedBookStatus }),
            status: mappedBookStatus,
            lastProcessedAt: new Date().toISOString(),
          },
        },
      };
    });

    setActiveSourceFilter((prev) => {
      const next = new Set(prev);
      next.add(syncedChapter.bookId);
      return next;
    });

    showToast(
      syncedChapter.status === 'verified'
        ? `Capítulo incorporado y verificado (${finalLines.length} entrada/s).`
        : `Capítulo incorporado como pendiente de revisión (${finalLines.length} entrada/s).`
    );
  };

  const isLibraryHubView =
    activeView === 'library' || activeView === 'sources' || activeView === 'import';

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[#0F1115] text-[#ECEEF2] max-md:h-[100dvh] max-md:w-full max-md:overflow-x-hidden">
      <TopBar activeView={activeView} onChangeView={setActiveView} />

      {/* Mobile Primary View Switcher */}
      <div className="mobile-tabs-scroll flex shrink-0 items-center gap-1 border-b border-white/[0.08] bg-[#12151B] px-3 py-1.5 max-md:px-2 sm:hidden">
        {(
          [
            { id: 'home', label: 'Inicio' },
            { id: 'study', label: 'Estudio' },
            { id: 'search', label: 'Repertorio' },
            { id: 'train', label: 'Entrenar' },
            { id: 'practice', label: 'IA' },
            { id: 'my-games', label: 'Partidas' },
            { id: 'library', label: 'Biblioteca' },
          ] as Array<{ id: AppView; label: string }>
        ).map((tab) => {
          const active = tab.id === 'library' ? isLibraryHubView : activeView === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveView(tab.id)}
              className={`flex-1 rounded px-1.5 py-1.5 text-[12px] font-medium transition-colors max-md:flex-none max-md:shrink-0 max-md:whitespace-nowrap max-md:px-2.5 ${
                active ? 'bg-[#20242E] text-[#ECEEF2]' : 'text-[#8F98AB]'
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {activeView === 'home' && (
        <HomeView
          sources={db.sources}
          chapters={db.chapters ?? []}
          lines={db.lines}
          trainingProgress={db.trainingProgress ?? {}}
          lineMeta={db.lineMeta ?? {}}
          lastOpened={db.lastOpened}
          onOpenInStudy={handleOpenLineFromHome}
          onTrainLine={handleTrainFromHome}
          onOpenVolumeInSearch={handleOpenVolumeInSearch}
          onOpenLibrary={() => setActiveView('library')}
        />
      )}

      {activeView === 'study' && (
        <>
          {/* Mobile Study Pane Switcher */}
          <div className="flex shrink-0 items-center border-b border-white/[0.08] bg-[#15181E] px-3 py-1.5 max-md:hidden lg:hidden">
            {(
              [
                { id: 'tree', label: 'Índice' },
                { id: 'board', label: 'Tablero' },
                { id: 'info', label: 'Notas y origen' },
              ] as Array<{ id: MobilePane; label: string }>
            ).map((pane) => (
              <button
                key={pane.id}
                type="button"
                onClick={() => setMobilePane(pane.id)}
                className={`flex-1 rounded py-1.5 text-[12px] font-medium transition-colors ${
                  mobilePane === pane.id
                    ? 'bg-[#C9A462]/18 text-[#F4EBD7]'
                    : 'text-[#8F98AB]'
                }`}
              >
                {pane.label}
              </button>
            ))}
          </div>

          <main className="grid min-h-0 flex-1 grid-cols-1 max-md:flex max-md:flex-col max-md:overflow-y-auto max-md:overflow-x-hidden lg:grid-cols-[268px_minmax(0,1fr)_280px] xl:grid-cols-[288px_minmax(0,1fr)_300px]">
            {/* Always-visible compact Variation Tree on desktop */}
            <aside
              className={`${
                mobilePane === 'tree' ? 'flex' : 'hidden'
              } min-h-0 flex-col border-r border-white/[0.08] bg-[#15181E] max-md:order-3 max-md:flex max-md:w-full max-md:shrink-0 max-md:border-r-0 max-md:border-t max-md:border-white/[0.08] lg:flex`}
            >
              <SequenceSearch
                onSearchSequence={handleSearchSequence}
                lastError={sequenceError}
                onClearError={() => setSequenceError(null)}
              />
              <VariationTree
                lines={unifiedStudyLines}
                sources={db.sources}
                index={index}
                activeNodeId={activeNodeId}
                activeLineId={activeLineId}
                currentNormalizedFen={currentNormalizedFen}
                activeSourceFilter={activeSourceFilter}
                canGoBack={currentStepIndex >= 0}
                canGoForward={
                  currentStepIndex < path.length - 1 ||
                  positionRecord.continuations.length > 0
                }
                canGoEnd={currentStepIndex < path.length - 1}
                onToggleSourceFilter={handleToggleSourceFilter}
                onSelectAllSources={handleSelectAllSources}
                onSelectNode={handleSelectNode}
                onSelectLineRoot={handleSelectLineRoot}
                onRenameLines={handleRenameChapterLines}
                onDeleteLines={handleDeleteChapterLines}
                onPromoteVariation={handlePromoteVariation}
                onRequestDeleteFromHere={handleRequestDeleteFromHere}
                onGoFirst={handleGoFirst}
                onGoBack={handleGoBack}
                onGoForward={handleGoForward}
                onGoEnd={handleGoEnd}
              />
            </aside>

            {/* Dominant Center Anchor: Interactive Chessboard */}
            <section
              className={`${
                mobilePane === 'board' ? 'flex' : 'hidden'
              } min-h-0 flex-col overflow-y-auto bg-[#0F1115] max-md:order-1 max-md:flex max-md:w-full max-md:shrink-0 max-md:overflow-visible lg:flex`}
            >
              <StudyBoard
                currentFen={currentFen}
                path={annotatedPath}
                currentStepIndex={currentStepIndex}
                positionRecord={positionRecord}
                globalPositionRecord={globalPositionRecord}
                activeChapterContinuationUcis={
                  prioritizedPosition.hasActiveChapterMoves
                    ? activeChapterContinuationUcis
                    : undefined
                }
                activeLineId={activeLineId}
                activeNodeId={activeNodeId}
                orientation={orientation}
                showContinuationArrows={showContinuationArrows}
                boardTheme={boardTheme}
                onChangeBoardTheme={handleChangeBoardTheme}
                onToggleOrientation={() =>
                  setOrientation((o) => (o === 'white' ? 'black' : 'white'))
                }
                onToggleContinuationArrows={() =>
                  setShowContinuationArrows((v) => !v)
                }
                onMakeMove={handleMakeMove}
                onGoToStep={handleGoToStep}
                onGoFirst={handleGoFirst}
                onGoBack={handleGoBack}
                onGoForward={handleGoForward}
                onGoEnd={handleGoEnd}
                onReturnToLastDocumented={handleReturnToLastDocumented}
                onJumpToEntry={handleJumpToEntry}
                canDeleteFromHere={canDeleteCurrentMove}
                onDeleteFromHere={handleDeleteCurrentMoveFromBar}
                isEditMode={isEditMode}
                onToggleEditMode={handleToggleEditMode}
                pendingEditMove={pendingEditMove}
                onConfirmAddVariation={handleConfirmAddVariation}
                onConfirmReplaceMove={handleConfirmReplaceMove}
                onCancelPendingEditMove={handleCancelPendingEditMove}
                canOpenPgn={Boolean(activeLine)}
                onOpenPgnPreview={() => {
                  setCopiedPgn(false);
                  setPgnPreviewOpen(true);
                }}
              />
            </section>

            {/* Right Panel (38%): Breadcrumbs, Mastery/Favorite, Marin Comments, Mis notas, Continuations & Provenance */}
            <div
              className={`${
                mobilePane === 'info' ? 'flex' : 'hidden'
              } min-h-0 flex-col max-md:order-2 max-md:flex max-md:w-full max-md:shrink-0 lg:flex`}
            >
              <InfoPanel
                currentFen={currentFen}
                positionRecord={positionRecord}
                continuationMeta={prioritizedPosition.metaByUci}
                hasActiveChapterMoves={prioritizedPosition.hasActiveChapterMoves}
                sources={db.sources}
                activeNodeId={activeNodeId}
                activeLine={activeLine}
                lineMeta={db.lineMeta ?? {}}
                commentFontSize={commentFontSize}
                onChangeCommentFontSize={handleChangeCommentFontSize}
                onUpdateLineStudyMeta={handleUpdateLineStudyMeta}
                onPlayContinuation={handlePlayContinuation}
                onJumpToEntry={handleJumpToEntry}
                onUpdateLineProvenance={handleUpdateLineProvenance}
                onPromoteVariation={handlePromoteVariation}
                isEditMode={isEditMode}
                onUpdateNodeComment={handleUpdateNodeComment}
                onRequestDeleteFromHere={handleRequestDeleteFromHere}
                onOpenPgnPreview={() => {
                  setCopiedPgn(false);
                  setPgnPreviewOpen(true);
                }}
              />
            </div>
          </main>
        </>
      )}

      {activeView === 'search' && (
        <SearchView
          sources={db.sources}
          chapters={db.chapters ?? []}
          lines={db.lines}
          lineMeta={db.lineMeta ?? {}}
          boardTheme={boardTheme}
          initialVolumeId={searchInitialVolumeId}
          onClearInitialVolume={() => setSearchInitialVolumeId(null)}
          onUpdateLineStudyMeta={handleUpdateLineStudyMeta}
          onOpenInStudy={handleOpenSearchResult}
          onTrainLine={handleTrainSearchResult}
          onGoToLibrary={() => setActiveView('library')}
        />
      )}

      {activeView === 'train' && (
        <TrainView
          sources={db.sources}
          chapters={db.chapters ?? []}
          lines={db.lines}
          trainingProgress={db.trainingProgress ?? {}}
          sm2Records={sm2Records}
          chapterTrainingStates={db.chapterTrainingStates ?? {}}
          myGames={myGames}
          repertoireIndex={fullRepertoireIndex}
          lineMeta={db.lineMeta ?? {}}
          boardTheme={boardTheme}
          launchTarget={trainLaunchTarget}
          onClearLaunchTarget={() => setTrainLaunchTarget(null)}
          onUpdateLineStudyMeta={handleUpdateLineStudyMeta}
          onUpdateChapterWaveState={handleUpdateChapterWaveState}
          onRecordProgress={handleRecordTrainingProgress}
          onSaveSm2Record={handleSaveSm2Record}
          onOpenInStudy={(line, node) => handleOpenSearchResult(line, node)}
          onGoToLibrary={() => setActiveView('library')}
        />
      )}

      {activeView === 'practice' && (
        <PracticeAiView
          studyCurrentFen={currentFen}
          boardTheme={boardTheme}
          sources={db.sources}
          chapters={db.chapters ?? []}
          lines={db.lines}
          repertoireIndex={fullRepertoireIndex}
          onOpenInStudy={(line, node) => handleOpenSearchResult(line, node)}
        />
      )}

      {activeView === 'my-games' && (
        <MyGamesView
          games={myGames}
          repertoireIndex={fullRepertoireIndex}
          boardTheme={boardTheme}
          username={db.preferences?.myGamesUsername ?? ''}
          onChangeUsername={handleChangeMyGamesUsername}
          onImportGames={handleImportMyGames}
          onUpdateGameColor={handleUpdateMyGameColor}
          onDeleteGame={handleDeleteMyGame}
          onOpenRepertoirePosition={handleOpenSearchResult}
        />
      )}

      {isLibraryHubView && (
        <LibraryHubView
          activeTab={activeView === 'sources' || activeView === 'import' ? activeView : 'library'}
          onChangeTab={setActiveView}
        >
          {activeView === 'library' && (
            <MarinLibraryView
              sources={db.sources}
              chapters={db.chapters ?? []}
              bookMeta={db.bookMeta ?? {}}
              storageBackend={storageBackend}
              onAddBook={handleAddBook}
              onDeleteBook={handleDeleteBook}
              onReprocessBook={handleReprocessBook}
              onSaveChapter={handleSaveChapter}
              onUpdateChapterMeta={handleUpdateChapterMeta}
              onDeleteChapter={handleDeleteChapter}
              onCommitChapterToDatabase={handleCommitChapterToDatabase}
              onExportBackup={handleExportLibraryBackup}
              onImportBackup={handleImportLibraryBackup}
            />
          )}

          {activeView === 'sources' && (
            <SourcesView
              sources={db.sources}
              lines={db.lines}
              onOpenImportForSource={handleOpenImportForSource}
              onDeleteLine={handleDeleteLine}
              onExportDatabaseJson={() => exportDatabaseAsJson(db, myGames, sm2Records)}
              onImportDatabaseJson={handleImportDatabaseJson}
              onOpenLineInStudy={(line) => {
                setActiveSourceFilter((prev) => {
                  const next = new Set(prev);
                  next.add(line.sourceId);
                  return next;
                });
                handleSelectLineRoot(line);
                setActiveView('study');
              }}
            />
          )}

          {activeView === 'import' && (
            <ImportView
              sources={db.sources}
              initialSourceId={importTargetSourceId}
              onImportLines={handleImportLines}
              onCancelToStudy={() => setActiveView('study')}
            />
          )}
        </LibraryHubView>
      )}

      {/* Subtle Transient Toast */}
      {toastMessage && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-5 left-1/2 z-50 -translate-x-1/2 rounded-md border border-white/[0.14] bg-[#1B1F28] px-4 py-2 text-[12.5px] font-medium text-[#ECEEF2] shadow-xl max-md:bottom-4 max-md:max-w-[calc(100vw-1.5rem)] max-md:text-center"
        >
          {toastMessage}
        </div>
      )}
      {pendingDeleteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-[2px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-move-dialog-title"
          onClick={() => setPendingDeleteTarget(null)}
        >
          <div
            className="mobile-modal-fit w-full max-w-md rounded-xl border border-white/[0.12] bg-[#161920] p-5 shadow-2xl shadow-black/60 max-md:p-4"
            onClick={(e) => e.stopPropagation()}
          >
            <h2
              id="delete-move-dialog-title"
              className="font-serif text-[18px] font-semibold text-[#F4EBD7]"
            >
              Eliminar desde aquí
            </h2>
            <p className="mt-2 text-[13.5px] leading-relaxed text-[#C8D0DF]">
              {pendingDeleteTarget.descendantsCount === 0
                ? `¿Eliminar la jugada ${pendingDeleteTarget.moveLabel}?`
                : pendingDeleteTarget.descendantsCount === 1
                  ? `¿Eliminar la jugada ${pendingDeleteTarget.moveLabel} y la jugada siguiente?`
                  : `¿Eliminar la jugada ${pendingDeleteTarget.moveLabel} y las ${pendingDeleteTarget.descendantsCount} siguientes?`}
            </p>
            <p className="mt-1.5 text-[12px] text-[#8F98AB]">
              {pendingDeleteTarget.descendantsCount === 0
                ? 'Esta jugada no tiene continuaciones. Las jugadas anteriores y las variantes hermanas no se tocarán.'
                : `Se borrarán también las subvariantes anidadas que cuelguen de ella (total: ${pendingDeleteTarget.totalCount} jugadas). Las jugadas anteriores y las variantes hermanas no se tocarán.`}
            </p>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingDeleteTarget(null)}
                className="rounded-md border border-white/[0.1] bg-[#1E222C] px-3.5 py-1.5 text-[12.5px] font-medium text-[#C8D0DF] transition-colors hover:bg-[#262B38] hover:text-[#ECEEF2]"
              >
                Cancelar
              </button>
              <button
                type="button"
                autoFocus
                onClick={() => {
                  const target = pendingDeleteTarget;
                  setPendingDeleteTarget(null);
                  executeDeleteFromHere(target.node, target.line);
                }}
                className="rounded-md border border-[#E06C65]/60 bg-[#C94F48] px-3.5 py-1.5 text-[12.5px] font-semibold text-white transition-colors hover:bg-[#D65D56]"
              >
                Eliminar desde aquí
              </button>
            </div>
          </div>
        </div>
      )}
      {pgnPreviewOpen && activeLine && (() => {
        const src = db.sources.find((s) => s.id === activeLine.sourceId);
        const pgnText = exportLineToPgn(activeLine, src?.title);
        const fileName = `${(activeLine.provenance.chapter || activeLine.title || 'variante')
          .toLowerCase()
          .replace(/[^a-z0-9]+/gi, '-')
          .replace(/^-|-$/g, '') || 'variante'}.pgn`;
        return (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-[2px]"
            role="dialog"
            aria-modal="true"
            aria-labelledby="pgn-preview-dialog-title"
            onClick={() => setPgnPreviewOpen(false)}
          >
            <div
              className="mobile-modal-fit flex max-h-[85vh] w-full max-w-2xl flex-col rounded-xl border border-white/[0.12] bg-[#161920] p-5 shadow-2xl shadow-black/60 max-md:p-4"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2
                    id="pgn-preview-dialog-title"
                    className="font-serif text-[18px] font-semibold text-[#F4EBD7]"
                  >
                    PGN actualizado
                  </h2>
                  <p className="mt-0.5 truncate text-[12px] text-[#8F98AB]">
                    {activeLine.provenance.chapter || activeLine.title} · {activeLine.stats.totalMoves} jugadas · {activeLine.stats.totalVariations} variantes
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setPgnPreviewOpen(false)}
                  className="rounded-md border border-white/[0.1] bg-[#1E222C] px-2.5 py-1 text-[12px] text-[#C8D0DF] hover:bg-[#262B38] hover:text-[#ECEEF2]"
                >
                  Cerrar
                </button>
              </div>
              <textarea
                readOnly
                value={pgnText}
                aria-label="Contenido PGN"
                className="study-scroll mt-3.5 min-h-[260px] flex-1 resize-none rounded-md border border-white/[0.09] bg-[#0F1115] p-3 font-mono text-[12px] leading-relaxed text-[#DCE1EC] focus:border-[#C9A462]/50 focus:outline-none"
              />
              <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const blob = new Blob([pgnText], { type: 'application/x-chess-pgn;charset=utf-8' });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = fileName;
                    document.body.appendChild(a);
                    a.click();
                    a.remove();
                    URL.revokeObjectURL(url);
                  }}
                  className="rounded-md border border-white/[0.12] bg-[#1E222C] px-3.5 py-1.5 text-[12.5px] font-medium text-[#ECEEF2] transition-colors hover:bg-[#282D3A]"
                >
                  Descargar .pgn
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(pgnText);
                      setCopiedPgn(true);
                      window.setTimeout(() => setCopiedPgn(false), 1800);
                    } catch {
                      // Clipboard unavailable
                    }
                  }}
                  className="rounded-md border border-[#C9A462]/60 bg-[#C9A462] px-3.5 py-1.5 text-[12.5px] font-semibold text-[#111317] transition-colors hover:bg-[#D8B779]"
                >
                  {copiedPgn ? '¡PGN copiado!' : 'Copiar PGN'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
