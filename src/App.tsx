import { useCallback, useEffect, useMemo, useState } from 'react';
import { Chess } from 'chess.js';
import type {
  AppView,
  BookProcessingMeta,
  BookSource,
  ChapterRecord,
  ContinuationGroup,
  DatabaseState,
  ImportedLine,
  PathStep,
  PositionEntry,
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
import { findNodePathInLine, parsePgnText } from './lib/pgnParser';
import { DEMO_TEST_PGN } from './data/demoPgn';
import {
  exportDatabaseAsJson,
  loadDatabaseState,
  saveDatabaseState,
} from './lib/storage';
import { TopBar } from './components/TopBar';
import { SequenceSearch } from './components/SequenceSearch';
import { VariationTree } from './components/VariationTree';
import { StudyBoard } from './components/StudyBoard';
import { InfoPanel } from './components/InfoPanel';
import { SourcesView } from './components/SourcesView';
import { ImportView } from './components/ImportModal';
import { MarinLibraryView } from './components/MarinLibraryView';

type MobilePane = 'board' | 'tree' | 'info';

export default function App() {
  const [db, setDb] = useState<DatabaseState>(() => loadDatabaseState());
  const [activeView, setActiveView] = useState<AppView>('study');
  const [importTargetSourceId, setImportTargetSourceId] = useState<string>('marin-vol-1');
  const [activeSourceFilter, setActiveSourceFilter] = useState<Set<string>>(
    () => new Set(db.sources.map((s) => s.id))
  );

  // Board & navigation state
  const [startingFen, setStartingFen] = useState<string>(STANDARD_STARTING_FEN);
  const [path, setPath] = useState<PathStep[]>([]);
  const [currentStepIndex, setCurrentStepIndex] = useState<number>(-1);
  const [activeNodeId, setActiveNodeId] = useState<string | null>(null);
  const [orientation, setOrientation] = useState<'white' | 'black'>('white');
  const [showContinuationArrows, setShowContinuationArrows] = useState<boolean>(true);
  const [sequenceError, setSequenceError] = useState<string | null>(null);
  const [mobilePane, setMobilePane] = useState<MobilePane>('board');
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
  }, []);

  useEffect(() => {
    if (!toastMessage) return;
    const t = window.setTimeout(() => setToastMessage(null), 3200);
    return () => window.clearTimeout(t);
  }, [toastMessage]);

  // Persist database automatically in localStorage
  useEffect(() => {
    saveDatabaseState(db);
  }, [db]);

  // Build transposition-aware index across all active sources
  const index = useMemo(
    () => buildDatabaseIndex(db.sources, db.lines, activeSourceFilter),
    [db.sources, db.lines, activeSourceFilter]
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

  const positionRecord = useMemo(
    () => queryPosition(index, currentFen),
    [index, currentFen]
  );

  // Sync activeNodeId when jumping along the path via arrows/breadcrumb
  const syncActiveNodeForStep = useCallback(
    (steps: PathStep[], stepIdx: number) => {
      if (stepIdx < 0) {
        setActiveNodeId(null);
        return;
      }
      const step = steps[stepIdx];
      if (step?.nodeId && index.nodeById.has(step.nodeId)) {
        setActiveNodeId(step.nodeId);
        return;
      }
      // Fallback: pick first documented arriving node matching this FEN
      const posRec = queryPosition(index, step.fullFenAfter);
      const firstArrivingNode = posRec.arrivingEntries.find((e) => e.node !== null)?.node;
      setActiveNodeId(firstArrivingNode?.id ?? null);
    },
    [index]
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

  const handleSelectNode = (node: VariationNode, line: ImportedLine) => {
    const nodePath = findNodePathInLine(line, node.id);
    if (!nodePath) return;
    const steps = variationNodesToPath(nodePath);
    setStartingFen(line.startingFen);
    setPath(steps);
    setCurrentStepIndex(steps.length - 1);
    setActiveNodeId(node.id);
    setSequenceError(null);
    setMobilePane('board');
  };

  const handleSelectLineRoot = (line: ImportedLine) => {
    setStartingFen(line.startingFen);
    setPath([]);
    setCurrentStepIndex(-1);
    setActiveNodeId(null);
    setSequenceError(null);
    setMobilePane('board');
  };

  const handleMakeMove = useCallback(
    (from: string, to: string, promotion?: string): boolean => {
      try {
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
        setSequenceError(null);
        return true;
      } catch {
        return false;
      }
    },
    [currentFen, path, currentStepIndex, positionRecord, activeNodeId, syncActiveNodeForStep]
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
  }, [activeView, handleGoBack, handleGoForward, handleGoFirst, handleGoEnd]);

  // Import / Edit / Delete actions
  const handleImportLines = (newLines: ImportedLine[]) => {
    setDb((prev) => ({
      ...prev,
      lines: [...prev.lines, ...newLines],
    }));

    // Ensure target source filter is enabled so the user immediately sees imported lines
    setActiveSourceFilter((prev) => {
      const next = new Set(prev);
      for (const l of newLines) next.add(l.sourceId);
      return next;
    });

    if (newLines[0]) {
      setStartingFen(newLines[0].startingFen);
      setPath([]);
      setCurrentStepIndex(-1);
      setActiveNodeId(null);
    }

    setActiveView('study');
    showToast(
      `Se han incorporado ${newLines.length} ${
        newLines.length === 1 ? 'entrada' : 'entradas'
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

  const handleDeleteLine = (lineId: string) => {
    setDb((prev) => ({
      ...prev,
      lines: prev.lines.filter((l) => l.id !== lineId),
    }));
    showToast('Entrada eliminada de la base.');
  };

  const handleRemoveDemoLines = () => {
    setDb((prev) => ({
      ...prev,
      lines: prev.lines.filter((l) => l.sourceId !== 'demo-test'),
    }));
    setPath([]);
    setCurrentStepIndex(-1);
    setActiveNodeId(null);
    showToast('PGN de prueba retirado.');
  };

  const handleRestoreDemoLines = () => {
    const parsed = parsePgnText(DEMO_TEST_PGN, {
      sourceId: 'demo-test',
      defaultChapter: 'Prueba técnica',
      defaultPage: 'Demo',
    });
    setDb((prev) => ({
      ...prev,
      lines: [...prev.lines.filter((l) => l.sourceId !== 'demo-test'), ...parsed.lines],
    }));
    setActiveSourceFilter((prev) => {
      const next = new Set(prev);
      next.add('demo-test');
      return next;
    });
    showToast('PGN de prueba restaurado.');
  };

  const handleImportDatabaseJson = async (file: File) => {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as DatabaseState;
      if (!parsed || !Array.isArray(parsed.sources) || !Array.isArray(parsed.lines)) {
        showToast('El archivo JSON no tiene un formato válido.');
        return;
      }
      setDb(parsed);
      setActiveSourceFilter(new Set(parsed.sources.map((s) => s.id)));
      setStartingFen(STANDARD_STARTING_FEN);
      setPath([]);
      setCurrentStepIndex(-1);
      setActiveNodeId(null);
      showToast('Copia de seguridad restaurada correctamente.');
    } catch {
      showToast('No se pudo leer el archivo JSON.');
    }
  };

  const handleOpenImportForSource = (sourceId: string) => {
    setImportTargetSourceId(sourceId);
    setActiveView('import');
  };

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

  const handleCommitChapterToDatabase = (
    chapter: ChapterRecord,
    newLines: ImportedLine[]
  ) => {
    setDb((prev) => {
      const existingChapters = prev.chapters ?? [];
      const prevChapter = existingChapters.find((c) => c.id === chapter.id);
      const oldLineIds = new Set(prevChapter?.importedLineIds ?? []);
      const filteredOldLines = prev.lines.filter((l) => !oldLineIds.has(l.id));
      const nextChapters = prevChapter
        ? existingChapters.map((c) => (c.id === chapter.id ? chapter : c))
        : [...existingChapters, chapter];

      const mappedBookStatus: BookProcessingMeta['status'] =
        chapter.status === 'verified' ? 'verified' : 'pending_review';
      return {
        ...prev,
        chapters: nextChapters,
        lines: [...filteredOldLines, ...newLines],
        bookMeta: {
          ...(prev.bookMeta ?? {}),
          [chapter.bookId]: {
            ...(prev.bookMeta?.[chapter.bookId] ?? { status: mappedBookStatus }),
            status: mappedBookStatus,
            lastProcessedAt: new Date().toISOString(),
          },
        },
      };
    });

    setActiveSourceFilter((prev) => {
      const next = new Set(prev);
      next.add(chapter.bookId);
      return next;
    });

    showToast(
      chapter.status === 'verified'
        ? `Capítulo incorporado y verificado (${newLines.length} entrada/s).`
        : `Capítulo incorporado como pendiente de revisión (${newLines.length} entrada/s).`
    );
  };

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[#0F1115] text-[#ECEEF2]">
      <TopBar
        activeView={activeView}
        onChangeView={setActiveView}
        onOpenImport={() => setActiveView('import')}
      />

      {/* Mobile Primary View Switcher */}
      <div className="flex shrink-0 items-center gap-1 border-b border-white/[0.08] bg-[#12151B] px-3 py-1.5 sm:hidden">
        {(
          [
            { id: 'study', label: 'Estudio' },
            { id: 'library', label: 'Biblioteca' },
            { id: 'sources', label: 'Fuentes' },
            { id: 'import', label: 'Importar' },
          ] as Array<{ id: AppView; label: string }>
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveView(tab.id)}
            className={`flex-1 rounded px-2 py-1.5 text-[12px] font-medium transition-colors ${
              activeView === tab.id
                ? 'bg-[#20242E] text-[#ECEEF2]'
                : 'text-[#8F98AB]'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {activeView === 'study' && (
        <>
          {/* Mobile Study Pane Switcher */}
          <div className="flex shrink-0 items-center border-b border-white/[0.08] bg-[#15181E] px-3 py-1.5 lg:hidden">
            {(
              [
                { id: 'tree', label: 'Árbol' },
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

          <main className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[320px_minmax(0,1fr)_360px] xl:grid-cols-[340px_minmax(0,1fr)_390px]">
            {/* Left Sidebar: Move Sequence Search + Hierarchical Variation Tree */}
            <aside
              className={`${
                mobilePane === 'tree' ? 'flex' : 'hidden'
              } min-h-0 flex-col border-r border-white/[0.08] bg-[#15181E] lg:flex`}
            >
              <SequenceSearch
                onSearchSequence={handleSearchSequence}
                lastError={sequenceError}
                onClearError={() => setSequenceError(null)}
              />
              <VariationTree
                lines={db.lines}
                sources={db.sources}
                index={index}
                activeNodeId={activeNodeId}
                currentNormalizedFen={currentNormalizedFen}
                activeSourceFilter={activeSourceFilter}
                onToggleSourceFilter={handleToggleSourceFilter}
                onSelectAllSources={handleSelectAllSources}
                onSelectNode={handleSelectNode}
                onSelectLineRoot={handleSelectLineRoot}
              />
            </aside>

            {/* Center Anchor: Interactive Chessboard */}
            <section
              className={`${
                mobilePane === 'board' ? 'flex' : 'hidden'
              } min-h-0 flex-col overflow-y-auto bg-[#0F1115] lg:flex`}
            >
              <StudyBoard
                currentFen={currentFen}
                path={annotatedPath}
                currentStepIndex={currentStepIndex}
                positionRecord={positionRecord}
                orientation={orientation}
                showContinuationArrows={showContinuationArrows}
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
              />
            </section>

            {/* Right Panel: Continuations, Verbatim Commentary, Editorial Provenance */}
            <div
              className={`${
                mobilePane === 'info' ? 'flex' : 'hidden'
              } min-h-0 flex-col lg:flex`}
            >
              <InfoPanel
                currentFen={currentFen}
                positionRecord={positionRecord}
                sources={db.sources}
                activeNodeId={activeNodeId}
                onPlayContinuation={handlePlayContinuation}
                onJumpToEntry={handleJumpToEntry}
                onUpdateLineProvenance={handleUpdateLineProvenance}
              />
            </div>
          </main>
        </>
      )}

      {activeView === 'library' && (
        <MarinLibraryView
          sources={db.sources}
          chapters={db.chapters ?? []}
          bookMeta={db.bookMeta ?? {}}
          onAddBook={handleAddBook}
          onDeleteBook={handleDeleteBook}
          onReprocessBook={handleReprocessBook}
          onSaveChapter={handleSaveChapter}
          onDeleteChapter={handleDeleteChapter}
          onCommitChapterToDatabase={handleCommitChapterToDatabase}
        />
      )}

      {activeView === 'sources' && (
        <SourcesView
          sources={db.sources}
          lines={db.lines}
          onOpenImportForSource={handleOpenImportForSource}
          onDeleteLine={handleDeleteLine}
          onRemoveDemoLines={handleRemoveDemoLines}
          onRestoreDemoLines={handleRestoreDemoLines}
          onExportDatabaseJson={() => exportDatabaseAsJson(db)}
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

      {/* Subtle Transient Toast */}
      {toastMessage && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-5 left-1/2 z-50 -translate-x-1/2 rounded-md border border-white/[0.14] bg-[#1B1F28] px-4 py-2 text-[12.5px] font-medium text-[#ECEEF2] shadow-xl"
        >
          {toastMessage}
        </div>
      )}
    </div>
  );
}
