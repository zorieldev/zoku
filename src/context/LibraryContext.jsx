import { waitForLibrarySync } from "../utils/librarySyncWait";
import {
  createContext,
  useContext,
  useState,
  useCallback,
  useRef,
  useEffect,
  useMemo,
} from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import i18n from '../i18n';
import {
  clearFileSystemCaches,
  folderHasActiveDownload,
  folderHasTempDownloadFile,
  scanLibrarySnapshot,
  regroupLibrarySnapshot,
} from '../services/fileSystem';
import { useStore } from '../hooks/useStore';
import { normalizeComparablePath } from '../utils/folderIdentity';
import { reconcileUnlinkedLibraryEvents, reconcileLibraryIncidents, removeInvalidLibraryIncidents } from '../utils/activityEvents';
import {
  applyAutoLinkLogic,
  inferLinkedFolderKinds,
  applySuggestionState,
  buildSuggestionMap,
  cleanupStaleIntents,
  hasRecentDownloadIntent,
  mergeLibraryAnimeUpdates,
  updateTrackingModes,
} from '../utils/librarySync';

const LibraryContext = createContext(null);

const DEBOUNCE_MS = 800;
const DOWNLOAD_INTENT_WINDOW_MS = 30 * 60 * 1000;
const ACTIVE_DOWNLOAD_POLL_MS = 20 * 1000;

function buildLocalFilesIndex(localFiles) {
  const byMalId = {};

  Object.values(localFiles || {}).forEach((folder) => {
    const malId = folder?.resolvedMalId ?? folder?.malId ?? folder?.suggestedMalId ?? null;
    if (malId !== null && malId !== undefined && !(String(malId) in byMalId)) {
      byMalId[String(malId)] = folder;
    }
  });

  return byMalId;
}

export function LibraryProvider({ children }) {
  const { data, loading, setLocalFiles, setMyAnimes, setInboxItems, updateTransaction, libraryScopeReady, libraryScopeError, retryLibraryScope, recordActivitySnapshot, registerDataRestore } = useStore();
  const [syncing, setSyncing] = useState(false);
  const [lastSyncTime, setLastSyncTime] = useState(null);
  const [scanErrorState, setScanErrorState] = useState(null);
  const [restoreSyncNonce, setRestoreSyncNonce] = useState(0);
  const restoringRef = useRef(false);
  const [availabilityState, setAvailabilityState] = useState({ root: '', revision: -1, status: 'unknown' });
  const currentRoot = normalizeComparablePath(data.folderPath);
  const currentRootRef = useRef(currentRoot);
  const rootRevisionRef = useRef({ root: currentRoot, revision: 0 });
  if (rootRevisionRef.current.root !== currentRoot) rootRevisionRef.current = { root: currentRoot, revision: rootRevisionRef.current.revision + 1 };
  const rootRevision = rootRevisionRef.current.revision;
  currentRootRef.current = currentRoot;
  const mountedRef = useRef(true);
  const libraryAvailability = !loading && currentRoot && libraryScopeError && !libraryScopeReady ? 'unavailable' : libraryScopeReady && availabilityState.root === currentRoot && availabilityState.revision === rootRevision ? availabilityState.status : 'unknown';
  const scanError = libraryAvailability === 'unavailable' && libraryScopeError ? libraryScopeError : scanErrorState?.root === currentRoot && scanErrorState.revision === rootRevision ? scanErrorState.message : null;

  const dataRef = useRef(data);
  useEffect(() => {
    dataRef.current = data;
  }, [data]);

  const unwatchRef = useRef(null);
  const watcherRevisionRef = useRef(0);
  const debounceRef = useRef(null);
  const activeDownloadPollRef = useRef(null);
  const syncRunIdRef = useRef(0);
  const latestSyncRef = useRef(null);
  const retrySyncRef = useRef(null);
  const performSyncRef = useRef(null);
  const automaticSyncRef = useRef(null);
  const getCompatibleSync = useCallback((reuseCurrentInventory = false) => {
    const run = latestSyncRef.current;
    const state = dataRef.current;
    const reusable = run?.pending || (reuseCurrentInventory && run?.result?.status === 'success' &&
      run.result.files === state.localFiles);
    return reusable && run.id === syncRunIdRef.current && run.root === currentRootRef.current &&
      run.revision === rootRevisionRef.current.revision &&
      run.animes === state.myAnimes && run.settings === state.settings ? run : null;
  }, []);
  const scheduleFreshSync = useCallback((discardedRunId) => {
    const compatible = getCompatibleSync();
    if (retrySyncRef.current || (compatible && compatible.id !== discardedRunId)) return;
    retrySyncRef.current = setTimeout(() => {
      retrySyncRef.current = null;
      automaticSyncRef.current?.();
    }, DEBOUNCE_MS);
  }, [getCompatibleSync]);
  const localFilesIndex = useMemo(() => buildLocalFilesIndex(data.localFiles), [data.localFiles]);

  /**
   * @returns {Promise<
   *   {status: 'success', files: Object} |
   *   {status: 'skipped', reason: 'unconfigured' | 'scope-not-ready' | 'scope-retry-started'} |
   *   {status: 'superseded'} |
   *   {status: 'error', stage: 'scan' | 'publish', message: string, operation?: string, detail?: string}
   * >}
   */
  const runLibrarySync = useCallback(
    async (myAnimesOverride = null, settingsOverride = null) => {
      const currentData = dataRef.current;
      if (!currentData.folderPath) return { status: 'skipped', reason: 'unconfigured' };
      if (!libraryScopeReady) return { status: 'skipped', reason: 'scope-not-ready' };

      // Descartar si el argumento es un evento del DOM/React
      const isEvent =
        Boolean(myAnimesOverride) &&
        (typeof myAnimesOverride.preventDefault === 'function' ||
          Boolean(myAnimesOverride.nativeEvent) ||
          Boolean(myAnimesOverride._reactName) ||
          Boolean(myAnimesOverride.target));
      const safeAnimesOverride = isEvent ? null : myAnimesOverride;

      const runId = ++syncRunIdRef.current;
      setSyncing(true);
      let stage = 'scan';
      let operation = 'read-library';
      let activeSnapshot = safeAnimesOverride || currentData.myAnimes;
      let localFiles;
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const root = normalizeComparablePath(currentData.folderPath);
      const revision = rootRevisionRef.current.revision;
      const isCurrentExecution = () => mountedRef.current && runId === syncRunIdRef.current &&
        currentRootRef.current === root && rootRevisionRef.current.revision === revision;
      const isCurrentSnapshot = (state, snapshot) => isCurrentExecution() &&
        normalizeComparablePath(state.folderPath) === root && state.myAnimes === snapshot;
      const publishFailure = async (failure, snapshot) => {
        let accepted = false;
        stage = 'publish';
        const markScanUnavailable = () => {
          setScanErrorState({ root, revision, message: failure || i18n.t('pages.errors.libraryScanError') });
          setAvailabilityState({ root, revision, status: 'unavailable' });
        };
        try {
          await setInboxItems((previous, state) => {
            if (!isCurrentSnapshot(state, snapshot)) return previous;
            accepted = true;
            return reconcileLibraryIncidents(previous, currentData.folderPath, state.myAnimes, null, { available: false, nowIso });
          }, { awaitSave: true });
        } catch (error) {
          console.error('[Library] No se pudo guardar la notificación:', error);
          if (!isCurrentSnapshot(dataRef.current, snapshot)) {
            scheduleFreshSync(runId);
            return 'superseded';
          }
          markScanUnavailable();
          return 'failed';
        }
        if (!isCurrentExecution()) return 'superseded';
        if (!accepted || !isCurrentSnapshot(dataRef.current, snapshot)) {
          scheduleFreshSync(runId);
          return 'superseded';
        }
        if (accepted) {
          markScanUnavailable();
          return 'published';
        }
        return 'failed';
      };
      const publishScanFailure = async (failure, snapshot) => {
        const outcome = await publishFailure(failure, snapshot);
        if (outcome === 'published' || outcome === 'failed') return { status: 'error', stage: 'scan', message: failure || i18n.t('pages.errors.libraryScanError') };
        if (outcome === 'superseded') return { status: 'superseded' };
        return { status: 'error', stage: 'publish', message: i18n.t('pages.errors.libraryPublishError') };
      };

      try {
        const settingsToUse = settingsOverride || currentData.settings;
        let nextMyAnimes = activeSnapshot;
        const originalMyAnimes = nextMyAnimes;
        const snapshot = await scanLibrarySnapshot(currentData.folderPath, nextMyAnimes, settingsToUse, currentData.localFiles);
        localFiles = snapshot.files;
        if (localFiles?.__scanError) {
          return await publishScanFailure(localFiles.__errorMessage, originalMyAnimes);
        }

        stage = 'publish';
        nextMyAnimes = inferLinkedFolderKinds(nextMyAnimes, localFiles);
        const suggestionMap = buildSuggestionMap(localFiles);
        const suggestionResult = applySuggestionState(nextMyAnimes, suggestionMap, nowIso);
        nextMyAnimes = suggestionResult.myAnimes;

        const autoLinkResult = applyAutoLinkLogic(nextMyAnimes, suggestionMap, {
          nowMs,
          windowMs: DOWNLOAD_INTENT_WINDOW_MS,
          localFiles,
        });
        nextMyAnimes = autoLinkResult.myAnimes;

        const staleIntentResult = cleanupStaleIntents(localFiles, nextMyAnimes, {
          nowMs,
          nowIso,
          folderHasActiveDownload,
          folderHasTempDownloadFile,
        });
        nextMyAnimes = staleIntentResult.myAnimes;

        const trackingModeResult = updateTrackingModes(localFiles, nextMyAnimes, {
          nowIso,
          folderHasTempDownloadFile,
        });
        nextMyAnimes = trackingModeResult.myAnimes;

        if (!isCurrentExecution()) return { status: 'superseded' };

        let publishedMyAnimes = originalMyAnimes;
        if (nextMyAnimes !== originalMyAnimes) {
          let acceptedMerge = false;
          operation = 'save-animes';
          const mergedMyAnimes = await setMyAnimes((latestMyAnimes, state) => {
            if (!isCurrentExecution() || normalizeComparablePath(state.folderPath) !== root) return latestMyAnimes;
            acceptedMerge = true;
            return mergeLibraryAnimeUpdates(latestMyAnimes, originalMyAnimes, nextMyAnimes);
          }, { awaitSave: true });

          if (!acceptedMerge || !isCurrentExecution()) return { status: 'superseded' };

          publishedMyAnimes = mergedMyAnimes;
          activeSnapshot = mergedMyAnimes;
          if (mergedMyAnimes !== originalMyAnimes) {
            operation = 'read-library';
            stage = 'scan';
            const res = regroupLibrarySnapshot(snapshot.entries, mergedMyAnimes, localFiles);
            if (!isCurrentExecution()) return { status: 'superseded' };
            if (res?.__scanError) return await publishScanFailure(res.__errorMessage, mergedMyAnimes);
            localFiles = res;
            stage = 'publish';
          }
        }

        if (!isCurrentExecution()) return { status: 'superseded' };
        let discarded = false;
        const isCurrent = (state) => isCurrentSnapshot(state, publishedMyAnimes);
        if (typeof updateTransaction === 'function') {
          operation = 'save-inventory';
          await updateTransaction((state) => {
            if (!isCurrent(state)) {
              discarded = true;
              return {};
            }
            const prevInbox = state.inboxItems;
            const reconciled = reconcileUnlinkedLibraryEvents(prevInbox, localFiles, publishedMyAnimes, {
              nowIso,
              minFileThreshold: 3,
              dismissedFolders: state.settings?.dismissedUnlinkedFolders || {},
            });
            const nextInbox = reconcileLibraryIncidents(reconciled, currentData.folderPath, state.myAnimes, localFiles, { available: true, nowIso });
            return nextInbox === prevInbox
              ? { localFiles }
              : { localFiles, inboxItems: nextInbox };
          });
          if (discarded) {
            scheduleFreshSync(runId);
            return { status: 'superseded' };
          }
          if (!isCurrentExecution()) return { status: 'superseded' };
        } else {
          operation = 'save-inventory';
          await setLocalFiles((previous, state) => {
            if (!isCurrent(state)) {
              discarded = true;
              return previous;
            }
            return localFiles;
          });
          if (discarded) {
            scheduleFreshSync(runId);
            return { status: 'superseded' };
          }
          if (!isCurrentExecution()) return { status: 'superseded' };

          if (setInboxItems && localFiles) {
            operation = 'save-notifications';
            await setInboxItems((prevInbox, state) => {
              if (!isCurrent(state)) {
                discarded = true;
                return prevInbox;
              }
              const reconciled = reconcileUnlinkedLibraryEvents(prevInbox, localFiles, publishedMyAnimes, {
                nowIso,
                minFileThreshold: 3,
                dismissedFolders: state.settings?.dismissedUnlinkedFolders || {},
              });
              return reconcileLibraryIncidents(reconciled, currentData.folderPath, state.myAnimes, localFiles, { available: true, nowIso });
            }, { awaitSave: true });
          }
          if (discarded) {
            scheduleFreshSync(runId);
            return { status: 'superseded' };
          }
        }

        if (!isCurrentExecution()) return { status: 'superseded' };
        // Solo el inventario final aceptado llega al registro; el productor no
        // condiciona el resultado del escaneo ni se espera para publicarlo.
        try {
          recordActivitySnapshot?.(
            { root: currentData.folderPath, localFiles, at: nowMs },
            { isCurrent: isCurrentExecution },
          )?.catch(() => {});
        } catch {
          // Un productor defectuoso no debe alterar el resultado del escaneo.
        }
        setScanErrorState(null);
        setAvailabilityState({ root, revision, status: 'available' });
        setLastSyncTime(nowIso);
        // La reconciliación puede haber persistido vínculos inferidos; conservar la
        // identidad del snapshot aceptado para reutilizar este inventario al navegar.
        const run = latestSyncRef.current;
        if (run?.id === runId) run.animes = publishedMyAnimes;
        return { status: 'success', files: localFiles };
      } catch (error) {
        console.error('[Library] Error sincronizando:', error);
        if (!isCurrentExecution()) return { status: 'superseded' };
        if (stage === 'scan') return await publishScanFailure(error?.message || i18n.t('pages.errors.libraryScanError'), activeSnapshot);
        return { status: 'error', stage: 'publish', operation, message: i18n.t('pages.errors.libraryPublishError'), detail: error?.message || String(error) };
      } finally {
        if (runId === syncRunIdRef.current) {
          setSyncing(false);
        }
      }
    },
    [libraryScopeReady, setInboxItems, setLocalFiles, setMyAnimes, updateTransaction, scheduleFreshSync, recordActivitySnapshot],
  );

  const syncLibraryDetailed = useCallback((myAnimesOverride = null, settingsOverride = null) => {
    if (retrySyncRef.current) { clearTimeout(retrySyncRef.current); retrySyncRef.current = null; }
    const previous = latestSyncRef.current;
    let notifyReplaced;
    const replaced = new Promise(resolve => { notifyReplaced = resolve; });
    const run = { root: normalizeComparablePath(dataRef.current.folderPath), revision: rootRevisionRef.current.revision, replaced, notifyReplaced,
      animes: myAnimesOverride || dataRef.current.myAnimes, settings: settingsOverride || dataRef.current.settings, pending: true };
    latestSyncRef.current = run;
    run.promise = runLibrarySync(myAnimesOverride, settingsOverride);
    run.id = syncRunIdRef.current;
    run.promise.then((result) => { run.result = result; run.pending = false; }, () => { run.pending = false; });
    previous?.notifyReplaced();
    return run.promise;
  }, [runLibrarySync]);

  // Los editores esperan la ejecución aceptada; las llamadas en segundo plano conservan el contrato detallado.
  const syncLibrarySettled = useCallback((myAnimesOverride = null, settingsOverride = null, options = {}) => {
    const root = currentRootRef.current;
    const revision = rootRevisionRef.current.revision;
    const isCurrent = () => mountedRef.current && currentRootRef.current === root &&
      rootRevisionRef.current.revision === revision && (!options.isCurrent || options.isCurrent());
    const start = (animes = null, settings = null) => {
      syncLibraryDetailed(animes, settings);
      return latestSyncRef.current;
    };
    return waitForLibrarySync({ initialRun: start(myAnimesOverride, settingsOverride),
      getLatestRun: () => latestSyncRef.current, restart: () => start(), isCurrent });
  }, [syncLibraryDetailed]);

  const performSync = useCallback(async (myAnimesOverride = null, settingsOverride = null) => {
    const result = await syncLibraryDetailed(myAnimesOverride, settingsOverride);
    return result.status === 'success' ? result.files : null;
  }, [syncLibraryDetailed]);

  const detailedSyncRef = useRef(syncLibraryDetailed);
  detailedSyncRef.current = syncLibraryDetailed;

  // La navegación reutiliza un inventario completado aún vigente; los eventos del
  // watcher, las ediciones y los refrescos explícitos inician un inventario físico nuevo.
  const performAutomaticSync = useCallback(async ({ reuseCurrentInventory = false } = {}) => {
    const result = await (getCompatibleSync(reuseCurrentInventory)?.promise || detailedSyncRef.current());
    return result.status === 'success' ? result.files : null;
  }, [getCompatibleSync]);

  useEffect(() => {
    performSyncRef.current = performSync;
    automaticSyncRef.current = performAutomaticSync;
  }, [performSync, performAutomaticSync]);

  const debouncedSync = useCallback(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      performSyncRef.current();
    }, DEBOUNCE_MS);
  }, []);

  const stopWatcher = useCallback(() => {
    watcherRevisionRef.current += 1;
    if (unwatchRef.current) {
      unwatchRef.current();
      unwatchRef.current = null;
    }
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    if (activeDownloadPollRef.current) {
      clearInterval(activeDownloadPollRef.current);
      activeDownloadPollRef.current = null;
    }
  }, []);

  const startWatcher = useCallback(
    async (folderPath) => {
      if (!folderPath || !libraryScopeReady) return;
      stopWatcher();
      const watcherRevision = watcherRevisionRef.current;

      try {
        const unlisten = await getCurrentWindow().listen('library-changed', (event) => {
          if (!mountedRef.current || watcherRevisionRef.current !== watcherRevision) return;
          const activeFolder = dataRef.current.folderPath;
          const rootPath = event.payload?.rootPath;
          if (!activeFolder || !libraryScopeReady) return;
          if (rootPath && normalizeComparablePath(rootPath) !== normalizeComparablePath(activeFolder))
            return;
          debouncedSync();
        });

        if (!mountedRef.current || watcherRevisionRef.current !== watcherRevision) {
          unlisten();
          return;
        }

        unwatchRef.current = unlisten;
      } catch (error) {
        console.error('[Library] Watcher backend fallo:', error);
      }
    },
    [libraryScopeReady, stopWatcher, debouncedSync],
  );

  useEffect(() => {
    if (restoringRef.current) {
      stopWatcher();
      return;
    }
    const folderPath = data.folderPath;
    const compatible = folderPath && libraryScopeReady ? getCompatibleSync() : null;
    if (!compatible) {
      latestSyncRef.current?.notifyReplaced();
      syncRunIdRef.current += 1;
      setSyncing(false);
    }
    if (retrySyncRef.current) { clearTimeout(retrySyncRef.current); retrySyncRef.current = null; }
    setScanErrorState(null);
    if (!folderPath || !libraryScopeReady) {
      stopWatcher();
      return;
    }

    // Siempre restaurar el watcher al reejecutar el efecto; solo compartir un escaneo vivo y actual.
    if (!compatible) clearFileSystemCaches();
    startWatcher(folderPath);
    automaticSyncRef.current();
  }, [data.folderPath, libraryScopeReady, restoreSyncNonce, startWatcher, stopWatcher, getCompatibleSync]);

  useEffect(
    () =>
      registerDataRestore?.(async () => {
        restoringRef.current = true;
        latestSyncRef.current?.notifyReplaced();
        syncRunIdRef.current += 1;
        if (retrySyncRef.current) {
          clearTimeout(retrySyncRef.current);
          retrySyncRef.current = null;
        }
        setSyncing(false);
        stopWatcher();
        return {
          abort: () => {
            restoringRef.current = false;
            if (mountedRef.current) setRestoreSyncNonce((n) => n + 1);
          },
          reload: async () => {
            restoringRef.current = false;
            clearFileSystemCaches();
            if (mountedRef.current) {
              setScanErrorState(null);
              setAvailabilityState({ root: '', revision: -1, status: 'unknown' });
              setRestoreSyncNonce((n) => n + 1);
            }
          },
        };
      }),
    [registerDataRestore, stopWatcher],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      latestSyncRef.current?.notifyReplaced();
      syncRunIdRef.current += 1;
      stopWatcher();
      if (retrySyncRef.current) clearTimeout(retrySyncRef.current);
    };
  }, [stopWatcher]);

  useEffect(() => {
    const nowMs = Date.now();
    const hasActiveDownloadIntent = Object.values(data.myAnimes || {}).some((anime) =>
      hasRecentDownloadIntent(anime, nowMs, DOWNLOAD_INTENT_WINDOW_MS),
    );

    if (!data.folderPath || !libraryScopeReady || !hasActiveDownloadIntent) {
      if (activeDownloadPollRef.current) {
        clearInterval(activeDownloadPollRef.current);
        activeDownloadPollRef.current = null;
      }
      return;
    }

    if (activeDownloadPollRef.current) return;

    activeDownloadPollRef.current = setInterval(() => {
      // Si la ventana está oculta (segundo plano mientras se juega), no gastar CPU/GPU/disco
      if (typeof document !== 'undefined' && document.hidden) return;
      performSyncRef.current();
    }, ACTIVE_DOWNLOAD_POLL_MS);

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        performSyncRef.current();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      if (activeDownloadPollRef.current) {
        clearInterval(activeDownloadPollRef.current);
        activeDownloadPollRef.current = null;
      }
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [data.myAnimes, data.folderPath, libraryScopeReady]);

  useEffect(() => {
    const items = data.inboxItems || [];
    if (removeInvalidLibraryIncidents(items, data.myAnimes).length === items.length) return;
    void setInboxItems((previous, state) => removeInvalidLibraryIncidents(previous, state.myAnimes), { awaitSave: true })
      .catch((error) => console.error('[Library] No se pudo actualizar la notificación:', error));
  }, [data.inboxItems, data.myAnimes, setInboxItems]);

  useEffect(() => {
    if (loading || restoringRef.current || libraryScopeReady || !libraryScopeError || !currentRoot) return;
    setAvailabilityState((previous) => previous.root === currentRoot && previous.revision === rootRevision && previous.status === 'unavailable' ? previous : { root: currentRoot, revision: rootRevision, status: 'unavailable' });
    if ((data.inboxItems || []).some((item) => item.type === 'library_unavailable' && item.meta?.rootKey === currentRoot)) return;
    const root = currentRoot;
    const snapshot = data.myAnimes;
    const revision = rootRevision;
    const runId = syncRunIdRef.current;
    void setInboxItems((previous, state) => {
      if (!mountedRef.current || syncRunIdRef.current !== runId || currentRootRef.current !== root || rootRevisionRef.current.revision !== revision ||
          normalizeComparablePath(state.folderPath) !== root || state.myAnimes !== snapshot) return previous;
      return reconcileLibraryIncidents(previous, state.folderPath, state.myAnimes, null, { available: false });
    }, { awaitSave: true }).catch((error) => console.error('[Library] No se pudo guardar la notificación:', error));
  }, [loading, libraryScopeReady, libraryScopeError, currentRoot, rootRevision, data.inboxItems, data.myAnimes, setInboxItems]);

  const recheckLibraryDetailed = useCallback(async () => {
    if (!libraryScopeReady) {
      const root = currentRootRef.current;
      const revision = rootRevisionRef.current.revision;
      if (!root) return { status: 'skipped', reason: 'unconfigured' };
      try {
        const result = await retryLibraryScope?.();
        if (!mountedRef.current || currentRootRef.current !== root || rootRevisionRef.current.revision !== revision) return { status: 'superseded' };
        return result ? { status: 'skipped', reason: 'scope-retry-started' } : { status: 'error', stage: 'scan', message: libraryScopeError || i18n.t('pages.errors.libraryPrepareError') };
      } catch (error) {
        if (!mountedRef.current || currentRootRef.current !== root || rootRevisionRef.current.revision !== revision) return { status: 'superseded' };
        console.error('[Library] Error al preparar la biblioteca:', error);
        return { status: 'error', stage: 'scan', message: error?.message || i18n.t('pages.errors.libraryPrepareError') };
      }
    }
    return await syncLibraryDetailed();
  }, [libraryScopeReady, libraryScopeError, retryLibraryScope, syncLibraryDetailed]);

  const recheckLibrary = useCallback(async () => {
    const result = await recheckLibraryDetailed();
    if (result.status === 'skipped' && result.reason === 'scope-retry-started') return { __scopeRetried: true };
    return result.status === 'success' ? result.files : null;
  }, [recheckLibraryDetailed]);

  const clearScanError = useCallback(() => setScanErrorState(null), []);

  const value = useMemo(
    () => ({ performSync, performAutomaticSync, syncLibraryDetailed, syncLibrarySettled, recheckLibrary, recheckLibraryDetailed, syncing, localFilesIndex, lastSyncTime, scanError, clearScanError, libraryAvailability }),
    [performSync, performAutomaticSync, syncLibraryDetailed, syncLibrarySettled, recheckLibrary, recheckLibraryDetailed, syncing, localFilesIndex, lastSyncTime, scanError, clearScanError, libraryAvailability],
  );

  return <LibraryContext.Provider value={value}>{children}</LibraryContext.Provider>;
}

export function useLibrary() {
  const context = useContext(LibraryContext);
  if (!context) throw new Error('useLibrary debe usarse dentro de LibraryProvider');
  return context;
}
