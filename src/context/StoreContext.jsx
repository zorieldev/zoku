import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
  useMemo,
  useSyncExternalStore,
} from 'react';
import { invoke } from '@tauri-apps/api/core';
import i18n, { normalizeUiLanguage, setUiLanguage } from '../i18n';
import { getStore, setStore, setStoreValues, clearStore, saveStore, resetStoreCache } from '../services/store';
import { createBackup, restoreBackup, runScheduledBackupIfDue } from '../services/backup';
import { DEFAULT_BACKUP_SETTINGS, normalizeBackupSettings } from '../utils/backupConfig';
import { clearSeasonalCache } from '../services/seasonalCache';
import { hydrateLocalFilesFromAnimes } from '../utils/localFilesPersistence';
import { createRecentActivityService } from '../services/recentActivity';
import { normalizeUserPreferences } from '../utils/userPreferences';
import { buildPlayerConfig, isValidPlayerConfig } from '../utils/playerDetection';
import { DEFAULT_DIARY_CONFIG } from '../utils/ratings';
import { sanitizeInboxItems } from '../utils/activityEvents';
import { normalizeStoredAnimeKeys, normalizeTitleLanguage } from '../utils/animeEntry';
import {
  normalizeActivityRoot,
  recordRecentOpen,
  recordRecentSnapshot,
  removeRecentActivity,
  restoreRecentActivity,
} from '../utils/recentActivity';
import { markTiming } from '../utils/devTiming';

export const StoreContext = createContext();
export const TitleLanguageContext = createContext(null);
export const RecentActivityServiceContext = createContext(null);

const NOOP_ACTIVITY_SUBSCRIBE = () => () => {};
const NOOP_ACTIVITY_SNAPSHOT = () => null;

export function useRecentActivity() {
  const service = useContext(RecentActivityServiceContext);
  const snapshot = useSyncExternalStore(
    service ? service.subscribe : NOOP_ACTIVITY_SUBSCRIBE,
    service ? service.getSnapshot : NOOP_ACTIVITY_SNAPSHOT,
    service ? service.getSnapshot : NOOP_ACTIVITY_SNAPSHOT,
  );
  return service ? snapshot : null;
}

const DEFAULT_PLAYBACK_BAR_CONFIG = {
  showInfo: true,
  showNotes: true,
  showHistory: true,
  showProgressBar: true,
  showTimer: true,
};

const DEFAULT_SETTINGS = {
  player: '',
  playerConfig: null,
  playbackStatusBarHidden: false,
  playbackBarConfig: DEFAULT_PLAYBACK_BAR_CONFIG,
  playbackNotice: null,
  onboardingComplete: false,
  onboardingDismissed: false,
  diaryConfig: DEFAULT_DIARY_CONFIG,
  enableEpisodeRatings: true,
  mutedRatingAnimeIds: [],
  dismissedUnlinkedFolders: {},
  airingReminders: {},
  skippedUpdateVersion: null,
  uiLanguage: normalizeUiLanguage(undefined),
  backup: DEFAULT_BACKUP_SETTINGS,
  ...normalizeUserPreferences({}),
};

function normalizeSettings(settings, folderPath, myAnimes = null) {
  const nextSettings = settings || DEFAULT_SETTINGS;
  const normalizedPlayerConfig = isValidPlayerConfig(nextSettings?.playerConfig)
    ? buildPlayerConfig(nextSettings.playerConfig)
    : null;
  const hasValidSetup = Boolean(folderPath) && isValidPlayerConfig(normalizedPlayerConfig);
  const rawDiaryConfig = nextSettings?.diaryConfig || DEFAULT_DIARY_CONFIG;
  const normalizedDiaryConfig = {
    ...rawDiaryConfig,
    mode: rawDiaryConfig.mode === 'simple' ? 'simple' : 'criteria',
    ratingStep: [0.1, 0.5, 1].includes(rawDiaryConfig.ratingStep) ? rawDiaryConfig.ratingStep : 0.5,
    criteria:
      Array.isArray(rawDiaryConfig.criteria) && rawDiaryConfig.criteria.length > 0
        ? rawDiaryConfig.criteria
        : DEFAULT_DIARY_CONFIG.criteria,
  };
  const rawPb = nextSettings?.playbackBarConfig || {};
  const normalizedPlaybackBarConfig = {
    showInfo: rawPb.showInfo !== undefined ? Boolean(rawPb.showInfo) : !rawPb.hideInfo,
    showNotes: rawPb.showNotes !== undefined ? Boolean(rawPb.showNotes) : !rawPb.hideNotes,
    showHistory: rawPb.showHistory !== undefined ? Boolean(rawPb.showHistory) : !rawPb.hideHistory,
    showProgressBar:
      rawPb.showProgressBar !== undefined
        ? Boolean(rawPb.showProgressBar)
        : !rawPb.hideTopProgressBar,
    showTimer: rawPb.showTimer !== undefined ? Boolean(rawPb.showTimer) : !rawPb.hideTimer,
  };
  const rawMuted = nextSettings?.mutedRatingAnimeIds;
  const normalizedMuted = Array.isArray(rawMuted) ? rawMuted.map(String) : [];

  const rawSkippedVersion = typeof nextSettings?.skippedUpdateVersion === 'string'
    ? nextSettings.skippedUpdateVersion.trim()
    : '';
  const rawReminders = nextSettings?.airingReminders;
  const airingReminders = {};
  const hasKnownAnimes = myAnimes && typeof myAnimes === 'object' && !Array.isArray(myAnimes);
  if (rawReminders && typeof rawReminders === 'object' && !Array.isArray(rawReminders)) {
    for (const [rawId, value] of Object.entries(rawReminders)) {
      const normalizedId = String(rawId);
      if (hasKnownAnimes && !Object.hasOwn(myAnimes, normalizedId)) continue;
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const enabled = Boolean(value.enabled);
      const parsedEp = Number(value.lastNotifiedEpisode);
      const lastNotifiedEpisode =
        Number.isSafeInteger(parsedEp) && parsedEp > 0 ? parsedEp : null;
      if (enabled || lastNotifiedEpisode !== null) {
        airingReminders[normalizedId] = { enabled, lastNotifiedEpisode };
      }
    }
  }

  return {
    ...DEFAULT_SETTINGS,
    ...nextSettings,
    ...normalizeUserPreferences(nextSettings),
    uiLanguage: normalizeUiLanguage(nextSettings?.uiLanguage),
    playerConfig: normalizedPlayerConfig,
    playbackStatusBarHidden: Boolean(nextSettings?.playbackStatusBarHidden),
    playbackBarConfig: normalizedPlaybackBarConfig,
    onboardingComplete: Boolean(nextSettings?.onboardingComplete && hasValidSetup),
    onboardingDismissed: Boolean(nextSettings?.onboardingDismissed || nextSettings?.onboardingComplete),
    diaryConfig: normalizedDiaryConfig,
    enableEpisodeRatings: nextSettings?.enableEpisodeRatings !== false,
    mutedRatingAnimeIds: normalizedMuted,
    dismissedUnlinkedFolders: nextSettings?.dismissedUnlinkedFolders || {},
    airingReminders,
    skippedUpdateVersion: rawSkippedVersion || null,
    backup: normalizeBackupSettings(nextSettings?.backup),
  };
}

export function StoreProvider({ children }) {
  const [data, setData] = useState({
    folderPath: '',
    myAnimes: {},
    localFiles: {},
    inboxItems: [],
    settings: DEFAULT_SETTINGS,
  });
  const storeStateRef = useRef(data);
  const [loading, setLoading] = useState(true);
  const [libraryScopeReady, setLibraryScopeReady] = useState(false);
  const [libraryScopeError, setLibraryScopeError] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [reloadToken, setReloadToken] = useState(0);

  const isLoadedRef = useRef(false);
  const writeQueue = useRef([]);
  const isWriting = useRef(false);
  const loadSeqRef = useRef(0);
  const scopeGenerationRef = useRef(0);
  const requestedScopeRootRef = useRef(null);
  const scopeQueueRef = useRef(Promise.resolve());
  const rootTransitionsRef = useRef(new Set());

  // Una unica instancia de actividad por StoreProvider, independiente de la
  // hidratacion principal y nunca mezclada con el documento de `data`.
  const activityServiceRef = useRef(null);
  if (activityServiceRef.current === null) {
    activityServiceRef.current = createRecentActivityService();
  }
  const activityService = activityServiceRef.current;
  const clearAllDataPromiseRef = useRef(null);
  const restorePromiseRef = useRef(null);
  const isRestoringRef = useRef(false);
  const scheduledBackupTriggeredRef = useRef(false);
  const dataResetParticipants = useRef(new Set());
  const dataRestoreParticipants = useRef(new Set());
  const registerDataReset = useCallback((reset) => {
    dataResetParticipants.current.add(reset);
    return () => dataResetParticipants.current.delete(reset);
  }, []);
  const registerDataRestore = useCallback((restore) => {
    dataRestoreParticipants.current.add(restore);
    return () => dataRestoreParticipants.current.delete(restore);
  }, []);

  const normalizeLibraryPath = useCallback((path) => {
    if (!path) return '';
    return String(path).replace(/\\/g, '/').replace(/\/+$/, '');
  }, []);

  const ensureLibraryScope = useCallback(
    (folderPath, generation, { onStatus } = {}) => {
      const applyStatus = onStatus ?? ((ready, err) => {
        setLibraryScopeError(err);
        setLibraryScopeReady(ready);
      });
      const operation = scopeQueueRef.current.then(async () => {
        if (scopeGenerationRef.current !== generation) return null;
        try {
          const result = await invoke('ensure_library_scope', { path: folderPath || '' });
          if (scopeGenerationRef.current !== generation) return null;
          applyStatus(true, null);
          return normalizeLibraryPath(result?.rootPath || folderPath || '');
        } catch (error) {
          if (scopeGenerationRef.current !== generation) return null;
          console.error('[Store] Error asegurando scope de biblioteca:', error);
          applyStatus(false, i18n.t('errors.store.scopeAuthorizeCurrent'));
          return null;
        }
      });
      scopeQueueRef.current = operation.catch(() => null);
      return operation;
    },
    [normalizeLibraryPath],
  );

  const processQueue = useCallback(async () => {
    if (isWriting.current || !isLoadedRef.current || writeQueue.current.length === 0) return;
    isWriting.current = true;
    while (writeQueue.current.length > 0) {
      const task = writeQueue.current.shift();
      try {
        await task();
      } catch (error) {
        console.error('[Store] Error procesando tarea en cola:', error);
      }
    }
    isWriting.current = false;
  }, []);

  const persistAnimeKeyMigration = useCallback(
    (sourceMap, normalizedMap, seq, expectedCurrentMap) => new Promise((resolve) => {
      writeQueue.current.push(async () => {
        if (
          seq !== loadSeqRef.current ||
          storeStateRef.current.myAnimes !== expectedCurrentMap
        ) {
          resolve(false);
          return;
        }

        try {
          await setStore('myAnimes', normalizedMap);
          if (
            seq !== loadSeqRef.current ||
            storeStateRef.current.myAnimes !== expectedCurrentMap ||
            sourceMap === normalizedMap
          ) {
            resolve(false);
            return;
          }
          storeStateRef.current = { ...storeStateRef.current, myAnimes: normalizedMap };
          resolve(true);
        } catch (error) {
          console.error('[Store] Error al persistir la migración de IDs MAL:', error);
          resolve(false);
        }
      });
      processQueue();
    }),
    [processQueue],
  );

  const loadData = useCallback(async ({ silent = false, deferPublish = false } = {}) => {
    const seq = ++loadSeqRef.current;
    const isInitialHydration = !isLoadedRef.current;
    const storeStateAtLoadStart = storeStateRef.current;
    const myAnimesAtLoadStart = storeStateAtLoadStart.myAnimes;
    setLoadError(null);
    if (!silent) setLoading(true);
    // La hidratación inicial debe inicializar la cola antes de procesar cambios de raíz pendientes.
    if (isLoadedRef.current) {
      while (rootTransitionsRef.current.size > 0) {
        await Promise.all(rootTransitionsRef.current);
      }
      if (seq !== loadSeqRef.current) return { ok: false, superseded: true };
    }
    const scopeGeneration = ++scopeGenerationRef.current;
    let deferredScopeStatus = null;
    try {
      const [folderPathValue, myAnimesValue, localFilesValue, inboxItemsValue, settingsValue] =
        await Promise.all([
          getStore('folderPath', { clone: false }),
          getStore('myAnimes', { clone: false }),
          getStore('localFiles', { clone: false }),
          getStore('inboxItems', { clone: false }),
          getStore('settings', { clone: false }),
        ]);
      const folderPath = folderPathValue || '';
      if (scopeGenerationRef.current === scopeGeneration) requestedScopeRootRef.current = normalizeLibraryPath(folderPath);
      const myAnimes = myAnimesValue || {};
      const normalizedMyAnimes = normalizeStoredAnimeKeys(myAnimes);
      const localFiles = hydrateLocalFilesFromAnimes(localFilesValue || {}, normalizedMyAnimes);
      const rawInboxItems = Array.isArray(inboxItemsValue) ? inboxItemsValue : [];
      const settings = normalizeSettings(settingsValue, folderPath, normalizedMyAnimes);
      const canonicalFolderPath =
        (await ensureLibraryScope(
          folderPath,
          scopeGeneration,
          deferPublish
            ? { onStatus: (ready, err) => { deferredScopeStatus = { ready, err }; } }
            : undefined,
        )) ?? normalizeLibraryPath(folderPath);

      if (scopeGenerationRef.current === scopeGeneration) requestedScopeRootRef.current = canonicalFolderPath;
      const inboxItems = sanitizeInboxItems(rawInboxItems, {
        localFiles,
        myAnimes,
      });

      // Una solicitud de scope posterior ya controla la raíz visible; la hidratación inicial
      // sigue preparando la cola sin publicar la raíz obsoleta.
      if (seq !== loadSeqRef.current) return { ok: false, superseded: true };
      const loadedData = {
        folderPath: canonicalFolderPath,
        myAnimes,
        localFiles,
        inboxItems,
        settings,
      };
      let migrationQueued = false;
      const concurrentMyAnimeUpdate =
        !isInitialHydration && storeStateRef.current.myAnimes !== myAnimesAtLoadStart;
      if (normalizedMyAnimes !== myAnimes && !concurrentMyAnimeUpdate) {
        if (isInitialHydration) {
          storeStateRef.current = loadedData;
          isLoadedRef.current = true;
        }
        const expectedCurrentMap = isInitialHydration ? myAnimes : myAnimesAtLoadStart;
        migrationQueued = true;
        await persistAnimeKeyMigration(myAnimes, normalizedMyAnimes, seq, expectedCurrentMap);
        if (seq !== loadSeqRef.current) return { ok: false, superseded: true };
        loadedData.myAnimes = storeStateRef.current.myAnimes;
      } else if (concurrentMyAnimeUpdate) {
        loadedData.myAnimes = storeStateRef.current.myAnimes;
      }

      if (!isInitialHydration) {
        for (const key of Object.keys(loadedData)) {
          if (storeStateRef.current[key] !== storeStateAtLoadStart[key]) {
            loadedData[key] = storeStateRef.current[key];
          }
        }
      }

      if (scopeGenerationRef.current !== scopeGeneration) {
        if (!isLoadedRef.current || isInitialHydration) {
          const currentData = migrationQueued && isInitialHydration
            ? storeStateRef.current
            : loadedData;
          storeStateRef.current = currentData;
          isLoadedRef.current = true;
          const pendingRoot = requestedScopeRootRef.current ?? '';
          const pendingData = {
            ...currentData,
            folderPath: pendingRoot,
            localFiles: pendingRoot === normalizeLibraryPath(folderPath) ? currentData.localFiles : {},
          };
          const commitPending = () => {
            if (deferredScopeStatus) {
              setLibraryScopeError(deferredScopeStatus.err);
              setLibraryScopeReady(deferredScopeStatus.ready);
            }
            storeStateRef.current = pendingData;
            setData(pendingData);
            processQueue();
          };
          if (deferPublish) {
            storeStateRef.current = pendingData;
            return { ok: true, commit: commitPending };
          }
          commitPending();
        }
        return { ok: true, commit: () => {} };
      }
      isLoadedRef.current = true;
      const finalData = migrationQueued && isInitialHydration ? storeStateRef.current : loadedData;
      const shouldSaveSanitizedInbox =
        inboxItems.length !== rawInboxItems.length ||
        JSON.stringify(inboxItems) !== JSON.stringify(rawInboxItems);
      const commit = () => {
        if (deferredScopeStatus) {
          setLibraryScopeError(deferredScopeStatus.err);
          setLibraryScopeReady(deferredScopeStatus.ready);
        }
        storeStateRef.current = finalData;
        setData(finalData);
        if (shouldSaveSanitizedInbox) {
          writeQueue.current.push(async () => {
            if (storeStateRef.current.inboxItems !== inboxItems) return;
            try {
              await setStore('inboxItems', inboxItems);
            } catch (err) {
              console.error('[Store] Error al guardar inboxItems saneados:', err);
            }
          });
        }
        processQueue();
      };
      if (deferPublish) {
        storeStateRef.current = finalData;
        return { ok: true, commit };
      }
      commit();
      return { ok: true, commit };
    } catch (error) {
      console.error('[Store] Error al cargar datos:', error);
      if (seq !== loadSeqRef.current) return { ok: false, superseded: true };
      setLoadError('No se pudieron cargar los datos guardados.');
      if (scopeGenerationRef.current === scopeGeneration) setLibraryScopeReady(false);
      return { ok: false, error };
    } finally {
      if (!silent && seq === loadSeqRef.current) setLoading(false);
    }
  }, [ensureLibraryScope, normalizeLibraryPath, persistAnimeKeyMigration, processQueue]);

  const reloadStore = useCallback(() => {
    setReloadToken((token) => token + 1);
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData, reloadToken]);

  // Carga aislada: el exito o fallo de actividad nunca condiciona el store principal.
  useEffect(() => {
    activityService.resume();
    void activityService.load().catch((error) => {
      console.error('[Store] Error al cargar la actividad reciente:', error);
    });
    return () => {
      // Solo el desmontaje del provider invalida la cola de productores: un
      // cierre normal de la app usa beginActivityClose, que drena lo aceptado.
      activityService.beginClose();
      scopeGenerationRef.current += 1;
    };
  }, [activityService]);

  useEffect(() => {
    if (loading || loadError || scheduledBackupTriggeredRef.current) return undefined;
    const timerId = window.setTimeout(() => {
      scheduledBackupTriggeredRef.current = true;
      void runScheduledBackupIfDue().catch(() => {});
    }, 1500);
    return () => window.clearTimeout(timerId);
  }, [loading, loadError]);

  const updateStore = useCallback(
    (key, valueOrAction, options) => {
      if (isRestoringRef.current) {
        return Promise.reject(
          Object.assign(new Error(i18n.t('config.data.backups.errors.busy')), { code: 'busy' }),
        );
      }
      return new Promise((resolve, reject) => {
        const timing = options?.timing;
        markTiming(timing, 'enqueue');
        writeQueue.current.push(async () => {
          try {
            markTiming(timing, 'taskStart');
            const currentValue =
              storeStateRef.current[key] ??
              (key === 'folderPath' ? '' : key === 'inboxItems' ? [] : {});
            const newValue =
              typeof valueOrAction === 'function'
                ? valueOrAction(currentValue, storeStateRef.current)
                : valueOrAction;
            markTiming(timing, 'updaterEnd');

            // Protección de integridad: evitar que valores nulos, arrays o tipos no-objeto corrompan myAnimes
            if (
              key === 'myAnimes' &&
              (!newValue || typeof newValue !== 'object' || Array.isArray(newValue))
            ) {
              console.warn('[Store] Protección de integridad: valor inválido para myAnimes bloqueado', newValue);
              resolve(currentValue);
              return;
            }

            if (Object.is(newValue, currentValue)) {
              if (!options?.awaitSave && key !== 'settings') {
                resolve(currentValue);
                return;
              }
              await saveStore(timing);
              markTiming(timing, 'persistenceEnd');
              resolve(currentValue);
              return;
            }

            if (options?.awaitSave) await setStore(key, newValue, timing ? { awaitSave: true, timing } : { awaitSave: true });
            else if (key === 'settings' && timing) await setStore(key, newValue, { timing });
            else await setStore(key, newValue);
            markTiming(timing, 'persistenceEnd');
            storeStateRef.current = { ...storeStateRef.current, [key]: newValue };
            markTiming(timing, 'publishRequested');
            setData(storeStateRef.current);
            resolve(newValue);
          } catch (error) {
            console.error(`[Store] Error actualizando ${key}:`, error);
            reject(error);
          }
        });
        processQueue();
      });
    },
    [processQueue],
  );

  const updateTransaction = useCallback(updater => {
    if (isRestoringRef.current) {
      return Promise.reject(
        Object.assign(new Error(i18n.t('config.data.backups.errors.busy')), { code: 'busy' }),
      );
    }
    return new Promise((resolve, reject) => {
    if (!isLoadedRef.current) {
      reject(new Error(i18n.t('errors.store.storeNotReady')));
      return;
    }
    writeQueue.current.push(async () => {
      try {
        const patch = updater(storeStateRef.current);
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error(i18n.t('errors.store.invalidTransaction'));
        if (!Object.keys(patch).length) {
          resolve(storeStateRef.current);
          return;
        }
        if (Object.hasOwn(patch, 'myAnimes') && (!patch.myAnimes || typeof patch.myAnimes !== 'object' || Array.isArray(patch.myAnimes))) throw new Error(i18n.t('errors.store.invalidLibrary'));
        await setStoreValues(patch, {
          awaitSave: true
        });
        storeStateRef.current = {
          ...storeStateRef.current,
          ...patch
        };
        setData(storeStateRef.current);
        resolve(storeStateRef.current);
      } catch (error) {
        reject(error);
      }
    });
    processQueue();
  });
  }, [processQueue]);

  const setFolderPath = useCallback(
    async (path) => {
      let finishTransition;
      const transition = new Promise((resolve) => { finishTransition = resolve; });
      rootTransitionsRef.current.add(transition);
      try {
        const generation = ++scopeGenerationRef.current;
        const isCurrent = () => scopeGenerationRef.current === generation;
        let previousPath = storeStateRef.current.folderPath || '';
        let previousLocalFiles = storeStateRef.current.localFiles || {};
        setLibraryScopeReady(false);
        setLibraryScopeError(null);
        const requestedPath = normalizeLibraryPath(path);
        requestedScopeRootRef.current = requestedPath;
        await updateStore('folderPath', (current, state) => {
          if (!isCurrent()) return current;
          previousPath = current;
          previousLocalFiles = state.localFiles || {};
          return requestedPath;
        });
        if (!isCurrent()) return null;
        await updateStore('localFiles', (current) => isCurrent() ? {} : current);
        if (!isCurrent()) return null;
        const canonicalPath = await ensureLibraryScope(requestedPath, generation);
        if (!isCurrent()) return null;
        if (canonicalPath === null) {
          requestedScopeRootRef.current = previousPath;
          await updateStore('folderPath', (current) => isCurrent() ? previousPath : current);
          if (!isCurrent()) return null;
          await updateStore('localFiles', (current) => isCurrent() ? previousLocalFiles : current);
          if (!isCurrent()) return null;
          await ensureLibraryScope(previousPath, generation);
          if (!isCurrent()) return null;
          throw new Error(i18n.t('errors.store.scopeAuthorizeSelected'));
        }
        requestedScopeRootRef.current = canonicalPath;
        if (canonicalPath !== requestedPath) {
          await updateStore('folderPath', (current) => isCurrent() && current === requestedPath ? canonicalPath : current);
        }
        return isCurrent() ? canonicalPath : null;
      } finally {
        rootTransitionsRef.current.delete(transition);
        finishTransition();
      }
    },
    [ensureLibraryScope, normalizeLibraryPath, updateStore],
  );
  const setMyAnimes = useCallback((action, options) => updateStore('myAnimes', action, options), [updateStore]);
  const setLocalFiles = useCallback((files) => updateStore('localFiles', files), [updateStore]);
  const setInboxItems = useCallback(
    (itemsOrAction, options) => updateStore('inboxItems', itemsOrAction, options),
    [updateStore],
  );
  const setSettings = useCallback(
    (settings) => updateStore('settings', (previous) => {
      const next = typeof settings === 'function' ? settings(previous) : settings;
      if (next === previous) return previous;
      return {
        ...next,
        ...normalizeUserPreferences(next),
        uiLanguage: normalizeUiLanguage(next?.uiLanguage),
      };
    }),
    [updateStore],
  );

  useEffect(() => {
    void setUiLanguage(data.settings?.uiLanguage);
  }, [data.settings?.uiLanguage]);

  const flushPendingWrites = useCallback(() => {
    // No se habilitan ediciones hasta completar la hidratación para no sobreescribir datos ilegibles con valores por defecto.
    if (!isLoadedRef.current) return Promise.resolve();
    return new Promise((resolve, reject) => {
      writeQueue.current.push(async () => {
        try {
          await saveStore();
          resolve();
        } catch (error) {
          reject(error);
        }
      });
      processQueue();
    });
  }, [processQueue]);

  const clearAllData = useCallback(() => {
    if (clearAllDataPromiseRef.current) return clearAllDataPromiseRef.current;
    if (restorePromiseRef.current) {
      return Promise.reject(
        Object.assign(new Error(i18n.t('config.data.backups.errors.busy')), { code: 'busy' }),
      );
    }
    // Invalidar primero los tokens de scope: productores viejos y Undo quedan
    // descartados aunque el reset de actividad falle.
    const generation = ++scopeGenerationRef.current;
    const previousScopeReady = libraryScopeReady;
    const previousScopeError = libraryScopeError;
    const previousRequestedRoot = requestedScopeRootRef.current;
    const run = (async () => {
      let activityReset = false;
      let mainCleared = false;
      let draftsCleared = false;
      let resetStage = 'prepare';
      const prepared = [];
      try {
        for (const prepare of dataResetParticipants.current) prepared.push(await prepare());
        await flushPendingWrites().catch(() => {});
        await createBackup('pre-clear').catch((error) => {
          console.warn('[Store] Respaldo pre-borrado omitido:', error);
        });
        resetStage = 'activity';
        await activityService.reset();
        activityReset = true;
        requestedScopeRootRef.current = '';
        setLibraryScopeReady(false);
        return await new Promise((resolve, reject) => {
          writeQueue.current.push(async () => {
            try {
              resetStage = 'main';
              await clearStore();
              mainCleared = true;
              void clearSeasonalCache();
              const clearedData = {
                folderPath: '',
                myAnimes: {},
                localFiles: {},
                inboxItems: [],
                settings: DEFAULT_SETTINGS,
              };
              // Publicar el vaciado antes de autorizar el scope: si el scope
              // falla, no debe quedar en memoria la data borrada.
              storeStateRef.current = clearedData;
              setData(clearedData);
              resetStage = 'drafts';
              for (const reset of prepared) await reset.commit();
              draftsCleared = true;
              resetStage = 'scope';
              const authorized = await ensureLibraryScope('', generation);
              if (scopeGenerationRef.current === generation && authorized === null) throw new Error(i18n.t('errors.store.scopeAuthorizeLibrary'));
              resolve(true);
            } catch (error) {
              if (!mainCleared && scopeGenerationRef.current === generation) {
                requestedScopeRootRef.current = previousRequestedRoot;
                setLibraryScopeReady(previousScopeReady);
                setLibraryScopeError(previousScopeError);
              }
              console.error('[Store] Error al limpiar datos:', error);
              reject(error);
            }
          });
          processQueue();
        });
      } catch (error) {
        if (!activityReset && !mainCleared) throw error;
        console.error('[Store] La actividad se vació pero falló el resto del reset:', error);
        const partial = new Error(!mainCleared
          ? i18n.t('errors.store.partialResetActivity')
          : !draftsCleared
            ? i18n.t('errors.store.partialResetDrafts')
            : i18n.t('errors.store.partialResetScope'));
        partial.code = 'partial_reset';
        partial.resetStage = resetStage;
        partial.completed = { activity: activityReset, main: mainCleared, drafts: draftsCleared };
        partial.cause = error;
        throw partial;
      } finally {
        for (const reset of prepared.reverse()) {
          try { reset.abort(); } catch (error) { console.error('[Store] No se pudo liberar el restablecimiento:', error); }
        }
        // El servicio mantiene su barrera hasta que el store principal termina.
        activityService.resume();
      }
    })();
    const tracked = run.finally(() => {
      if (clearAllDataPromiseRef.current === tracked) clearAllDataPromiseRef.current = null;
    });
    clearAllDataPromiseRef.current = tracked;
    return tracked;
  }, [processQueue, ensureLibraryScope, activityService, libraryScopeReady, libraryScopeError, flushPendingWrites]);

  const restoreFromBackup = useCallback(
    (source) => {
      if (restorePromiseRef.current) return restorePromiseRef.current;
      if (clearAllDataPromiseRef.current) {
        return Promise.reject(
          Object.assign(new Error(i18n.t('config.data.backups.errors.busy')), { code: 'busy' }),
        );
      }
      isRestoringRef.current = true;
      const run = (async () => {
        const prepared = [];
        let activityClosed = false;
        let reloadSucceeded = false;
        try {
          await flushPendingWrites();
          scopeGenerationRef.current += 1;
          for (const prepare of dataRestoreParticipants.current) {
            prepared.push(await prepare());
          }
          await activityService.drainForRestore();
          activityClosed = true;

          const result = await restoreBackup(source);

          await resetStoreCache();

          const loaded = await loadData({ silent: true, deferPublish: true });
          if (!loaded?.ok) {
            throw loaded?.error || new Error(i18n.t('config.data.backups.errors.io'));
          }
          await Promise.all([
            activityService.reload(),
            ...prepared.map((entry) => entry.reload()),
          ]);
          reloadSucceeded = true;
          isRestoringRef.current = false;
          loaded.commit();

          return {
            ...result,
            restoredSettings: storeStateRef.current.settings,
          };
        } finally {
          isRestoringRef.current = false;
          if (!reloadSucceeded) {
            for (const entry of prepared.reverse()) {
              try {
                entry.abort();
              } catch (error) {
                console.error('[Store] No se pudo liberar la restauración:', error);
              }
            }
            if (activityClosed) activityService.resume();
          }
        }
      })();
      const tracked = run.finally(() => {
        if (restorePromiseRef.current === tracked) restorePromiseRef.current = null;
      });
      restorePromiseRef.current = tracked;
      return tracked;
    },
    [activityService, flushPendingWrites, loadData],
  );

  const getLatestStoreSnapshot = useCallback(() => storeStateRef.current, []);

  const retryLibraryScope = useCallback(async () => {
    const generation = ++scopeGenerationRef.current;
    const initialPath = storeStateRef.current.folderPath || '';
    const requestedPath = requestedScopeRootRef.current ?? initialPath;
    requestedScopeRootRef.current = requestedPath;
    setLibraryScopeReady(false);
    const canonicalPath = await ensureLibraryScope(requestedPath, generation);
    if (scopeGenerationRef.current !== generation || canonicalPath === null) return null;
    requestedScopeRootRef.current = canonicalPath;
    if (canonicalPath !== initialPath) {
      await updateStore('folderPath', (current) =>
        scopeGenerationRef.current === generation && (current === initialPath || current === requestedPath) ? canonicalPath : current,
      );
    }
    return scopeGenerationRef.current === generation ? canonicalPath : null;
  }, [ensureLibraryScope, updateStore]);

  const getActivityScopeToken = useCallback(() => scopeGenerationRef.current, []);

  const recordActivityOpen = useCallback(
    ({ root, scopeToken, filePath, fileName = null, animeId = null, episodeNumber = null, at } = {}) => {
      const token = scopeToken === undefined || scopeToken === null ? scopeGenerationRef.current : scopeToken;
      const isCurrent = () => {
        if (scopeGenerationRef.current !== token) return false;
        return normalizeActivityRoot(storeStateRef.current.folderPath) === normalizeActivityRoot(root);
      };
      let attempt;
      try {
        attempt = activityService.mutate(
          (document) => ({
            document: recordRecentOpen(document, { root, filePath, fileName, animeId, episodeNumber, at }),
            value: true,
          }),
          { isCurrent },
        );
      } catch (error) {
        const rejected = Promise.reject(error);
        rejected.catch(() => {});
        return rejected;
      }
      attempt.catch(() => {});
      return attempt;
    },
    [activityService],
  );

  const recordActivitySnapshot = useCallback(
    ({ root, localFiles, at } = {}, { isCurrent: callerIsCurrent } = {}) => {
      const token = scopeGenerationRef.current;
      const isCurrent = () => {
        if (scopeGenerationRef.current !== token) return false;
        if (normalizeActivityRoot(storeStateRef.current.folderPath) !== normalizeActivityRoot(root)) return false;
        return typeof callerIsCurrent === 'function' ? callerIsCurrent() : true;
      };
      let attempt;
      try {
        attempt = activityService.mutate(
          (document) => ({
            document: recordRecentSnapshot(document, { root, localFiles, at }),
            value: true,
          }),
          { isCurrent, coalesceKey: 'library-snapshot' },
        );
      } catch (error) {
        const rejected = Promise.reject(error);
        rejected.catch(() => {});
        return rejected;
      }
      attempt.catch(() => {});
      return attempt;
    },
    [activityService],
  );

  const removeActivity = useCallback(
    async ({ type, relativePath = null, relativePaths = null } = {}) => {
      const snapshot = activityService.getSnapshot();
      if ((snapshot.pending && snapshot.error) || snapshot.busy) {
        throw new Error(i18n.t('errors.store.activityBusy'));
      }
      const scopeToken = scopeGenerationRef.current;
      const rootKey = normalizeActivityRoot(storeStateRef.current.folderPath);
      const targetSet = Array.isArray(relativePaths)
        ? new Set(
            relativePaths
              .filter((path) => typeof path === 'string' && path.length > 0)
              .map((path) => path.replace(/\\/g, '/').toLowerCase()),
          )
        : typeof relativePath === 'string' && relativePath.length > 0
          ? new Set([relativePath.replace(/\\/g, '/').toLowerCase()])
          : null;
      if (Array.isArray(relativePaths) && targetSet.size === 0) {
        return {
          type,
          rootKey,
          records: [],
          scopeToken,
        };
      }
      let records = [];
      const attempt = activityService.mutate(
        (document) => {
          records = document[type].filter((entry) => {
            if (normalizeActivityRoot(entry.rootKey) !== rootKey) return false;
            return targetSet === null || targetSet.has(entry.relativePath.replace(/\\/g, '/').toLowerCase());
          });
          const result = removeRecentActivity(document, {
            type,
            rootKey: storeStateRef.current.folderPath,
            relativePath,
            relativePaths,
          });
          return { document: result.document, value: result.removed };
        },
        {
          isCurrent: () =>
            scopeGenerationRef.current === scopeToken &&
            normalizeActivityRoot(storeStateRef.current.folderPath) === rootKey,
        },
      );
      const value = await attempt;
      if (value === undefined) throw new Error(i18n.t('errors.store.libraryChangedDelete'));
      return {
        type,
        rootKey,
        records,
        scopeToken,
        serviceGeneration: activityService.getGeneration(),
        used: false,
      };
    },
    [activityService],
  );

  const undoActivity = useCallback(
    async (token) => {
      if (!token || token.used) throw new Error(i18n.t('errors.store.activityCannotUndo'));
      const currentRootKey = normalizeActivityRoot(storeStateRef.current.folderPath);
      if (
        scopeGenerationRef.current !== token.scopeToken ||
        currentRootKey !== token.rootKey ||
        activityService.getGeneration() !== token.serviceGeneration
      ) {
        throw new Error(i18n.t('errors.store.activityChangedUndo'));
      }
      token.used = true;
      let restoredCount = 0;
      try {
        const attempt = activityService.mutate(
          (document) => {
            const result = restoreRecentActivity(document, { type: token.type, records: token.records });
            restoredCount = result.restoredCount;
            return { document: result.document, value: result.restoredCount };
          },
          {
            isCurrent: () =>
              scopeGenerationRef.current === token.scopeToken &&
              normalizeActivityRoot(storeStateRef.current.folderPath) === token.rootKey,
          },
        );
        await attempt;
      } catch (error) {
        if (
          scopeGenerationRef.current === token.scopeToken &&
          activityService.getGeneration() === token.serviceGeneration
        ) {
          token.used = false;
        }
        throw error;
      }
      return { restoredCount, totalCount: token.records.length };
    },
    [activityService],
  );

  const retryActivity = useCallback(() => {
    const snapshot = activityService.getSnapshot();
    if (snapshot.document === null && !snapshot.pending) return activityService.load();
    return activityService.retry();
  }, [activityService]);

  const recoverActivity = useCallback(() => activityService.recoverCorrupt(), [activityService]);

  const beginActivityClose = useCallback(() => activityService.beginClose(), [activityService]);
  const resumeActivity = useCallback(() => activityService.resume(), [activityService]);
  const flushActivityForExit = useCallback(() => activityService.flushForExit(), [activityService]);

  const value = useMemo(
    () => ({
      data,
      loading,
      libraryScopeReady,
      libraryScopeError,
      loadError,
      setFolderPath,
      setMyAnimes,
      setLocalFiles,
      setInboxItems,
      setSettings,
      updateTransaction,
      registerDataReset,
      registerDataRestore,
      flushPendingWrites,
      clearAllData,
      restoreFromBackup,
      getLatestStoreSnapshot,
      retryLibraryScope,
      reloadStore,
      getActivityScopeToken,
      recordActivityOpen,
      recordActivitySnapshot,
      removeActivity,
      undoActivity,
      retryActivity,
      recoverActivity,
      beginActivityClose,
      resumeActivity,
      flushActivityForExit,
    }),
    [
      data,
      loading,
      libraryScopeReady,
      libraryScopeError,
      loadError,
      setFolderPath,
      setMyAnimes,
      setLocalFiles,
      setInboxItems,
      setSettings,
      updateTransaction,
      registerDataReset,
      registerDataRestore,
      flushPendingWrites,
      clearAllData,
      restoreFromBackup,
      getLatestStoreSnapshot,
      retryLibraryScope,
      reloadStore,
      getActivityScopeToken,
      recordActivityOpen,
      recordActivitySnapshot,
      removeActivity,
      undoActivity,
      retryActivity,
      recoverActivity,
      beginActivityClose,
      resumeActivity,
      flushActivityForExit,
    ],
  );

  const titleLanguage = normalizeTitleLanguage(data.settings?.titleLanguage);

  return (
    <RecentActivityServiceContext.Provider value={activityService}>
      <TitleLanguageContext.Provider value={titleLanguage}>
        <StoreContext.Provider value={value}>{children}</StoreContext.Provider>
      </TitleLanguageContext.Provider>
    </RecentActivityServiceContext.Provider>
  );
}
