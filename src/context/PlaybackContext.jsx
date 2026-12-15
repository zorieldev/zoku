import { findFolderByIdentity, normalizeComparablePath } from "../utils/folderIdentity";
import { isVideoFileName } from "../utils/fileParsing";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useNavigate, useInRouterContext } from 'react-router-dom';
import i18n from '../i18n';
import { useStore } from '../hooks/useStore';
import { useToast } from '../hooks/useToast';
import { useLibrary } from './LibraryContext';
import { getAvailableLinkedFolderMatch } from '../utils/libraryView';
import { getPreferredAnimeTitle, normalizeTitleLanguage } from '../utils/animeEntry';
import ConfirmModal from '../components/ui/ConfirmModal';
import {
  checkPlayerStatus,
  closeConfiguredPlayer,
  launchConfiguredPlayer,
} from '../services/fileSystem';
import {
  buildPlayerConfig,
  getConfiguredPlayerProcessNames,
  getPlayerKeyFromProcessName,
  isValidPlayerConfig,
  normalizePlayerKey,
} from '../utils/playerDetection';
import { updateAnimeWatchProgress } from '../utils/watchProgress';
import { resolveEpisodeDuration } from '../utils/animeEntry';
import {
  startPlayerTracking,
  replaceMpvFile,
  stopPlayerTracking,
} from '../services/playerTrackingService';

const PlaybackContext = createContext(null);
const PlaybackTelemetryContext = createContext(null);

const NOOP_TELEMETRY_SUBSCRIBE = () => () => {};
const NOOP_TELEMETRY_SNAPSHOT = () => null;

function haveTelemetrySnapshotsChanged(previous, next) {
  if (previous === next) return false;
  if (!previous || !next) return true;
  return (
    previous.animeId !== next.animeId ||
    previous.isLocal !== next.isLocal ||
    previous.epNumber !== next.epNumber ||
    previous.filePath !== next.filePath ||
    previous.status !== next.status ||
    previous.targetWatchDurationMs !== next.targetWatchDurationMs ||
    previous.thresholdPercent !== next.thresholdPercent ||
    previous.estimatedWatch?.elapsedMs !== next.estimatedWatch?.elapsedMs ||
    previous.estimatedWatch?.targetMs !== next.estimatedWatch?.targetMs ||
    previous.estimatedWatch?.receivedAtMonotonic !== next.estimatedWatch?.receivedAtMonotonic ||
    previous.estimatedWatch?.sampleAgeMs !== next.estimatedWatch?.sampleAgeMs ||
    previous.estimatedWatch?.canAdvance !== next.estimatedWatch?.canAdvance ||
    previous.liveTelemetry !== next.liveTelemetry
  );
}

function toTelemetrySnapshot(state) {
  if (!state) return null;
  return {
    animeId: state.animeId,
    isLocal: state.isLocal,
    epNumber: state.epNumber,
    filePath: state.filePath,
    status: state.status,
    targetWatchDurationMs: state.targetWatchDurationMs,
    thresholdPercent: state.thresholdPercent,
    estimatedWatch: state.estimatedWatch,
    liveTelemetry: state.liveTelemetry,
  };
}

function createPlaybackTelemetryStore() {
  let snapshot = null;
  const listeners = new Set();

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    publish: (next) => {
      if (!haveTelemetrySnapshotsChanged(snapshot, next)) return;
      snapshot = next;
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch {
          // Un listener defectuoso no interrumpe al resto.
        }
      }
    },
  };
}

export function usePlaybackTelemetry() {
  const store = useContext(PlaybackTelemetryContext);
  const snapshot = useSyncExternalStore(
    store ? store.subscribe : NOOP_TELEMETRY_SUBSCRIBE,
    store ? store.getSnapshot : NOOP_TELEMETRY_SNAPSHOT,
    store ? store.getSnapshot : NOOP_TELEMETRY_SNAPSHOT,
  );
  return store ? snapshot : null;
}

export function calculateTargetWatchDurationMs(anime, thresholdPercent = 80) {
  const durationMinutes = resolveEpisodeDuration(anime);
  const percent = Number.isFinite(thresholdPercent) && thresholdPercent > 0 ? thresholdPercent : 80;
  return Math.round(durationMinutes * 60 * 1000 * (percent / 100));
}

const MAX_ESTIMATED_INTERVAL_MS = 4000;

function getAnimeFromStore(data, animeId) {
  if (!animeId) return null;
  const id = String(animeId);
  return data?.myAnimes?.[id] || null;
}

export function resolveCandidateFilesFromStore(data, animeId, initialFilePath, localFolderName = null, localGroupId = null) {
  const anime = getAnimeFromStore(data, animeId);
  const all = data?.localFiles || {};
  const selected = anime?.folderName
    ? findFolderByIdentity(all, anime.folderName, { kind: anime.linkedFolderKind, animeId: anime.malId ?? animeId })?.[1]
    : localGroupId ? all[localGroupId] : null;
  if (selected) return selected.isMissing || selected.isAmbiguous ? [] : selected.files || [];
  // El archivo lanzado manda cuando una ruta local carece de groupId.
  const normalizedInitialPath = normalizeComparablePath(initialFilePath);
  const matching = Object.values(all).filter(folder => folder?.files?.some(file => normalizeComparablePath(file.path) === normalizedInitialPath));
  if (matching.length === 1) return matching[0].files;
  const legacy = !anime && localFolderName ? findFolderByIdentity(all, localFolderName)?.[1] : null;
  return legacy?.files || [];
}

function sortCandidateFiles(files, currentEpisodeNumber, currentFilePath) {
  const normalizedCurrentPath = normalizeComparablePath(currentFilePath);

  return [...files].sort((first, second) => {
    const firstIsCurrent = normalizeComparablePath(first.path) === normalizedCurrentPath ? 0 : 1;
    const secondIsCurrent = normalizeComparablePath(second.path) === normalizedCurrentPath ? 0 : 1;
    if (firstIsCurrent !== secondIsCurrent) return firstIsCurrent - secondIsCurrent;

    const firstDistance = Number.isFinite(first.episodeNumber)
      ? Math.abs(first.episodeNumber - currentEpisodeNumber)
      : Number.MAX_SAFE_INTEGER;
    const secondDistance = Number.isFinite(second.episodeNumber)
      ? Math.abs(second.episodeNumber - currentEpisodeNumber)
      : Number.MAX_SAFE_INTEGER;
    if (firstDistance !== secondDistance) return firstDistance - secondDistance;

    return first.name.localeCompare(second.name);
  });
}

function normalizeCandidates(rawFiles, initialPath, currentEpisodeNumber, anime, isLocal = false) {
  if (isLocal) {
    return sortCandidateFiles(rawFiles, currentEpisodeNumber, initialPath);
  }

  const singleEpisodeAnime = (anime?.totalEpisodes || anime?.episodes || 0) === 1;
  const playableCount = rawFiles.filter(
    (file) => !file.isDownloading && isVideoFileName(file.path),
  ).length;

  const normalizedFiles = rawFiles
    .map((file) => {
      const isInitialFile = file.path === initialPath;
      let nextEpisodeNumber = Number.isFinite(file.episodeNumber) ? file.episodeNumber : null;

      if (!Number.isFinite(nextEpisodeNumber)) {
        if (isInitialFile) {
          nextEpisodeNumber = currentEpisodeNumber;
        } else if (singleEpisodeAnime || playableCount <= 1) {
          nextEpisodeNumber = 1;
        }
      }

      return {
        ...file,
        episodeNumber: Number.isFinite(nextEpisodeNumber) ? nextEpisodeNumber : null,
      };
    })
    .filter((file) => {
      if (file.path === initialPath) return true;
      if (!isVideoFileName(file.path)) return false;
      return Number.isFinite(file.episodeNumber);
    });

  return sortCandidateFiles(normalizedFiles, currentEpisodeNumber, initialPath);
}

function buildCandidateSnapshot({ data, animeId, episodeNumber, filePath, candidateFiles, isLocal = false }) {
  const anime = getAnimeFromStore(data, animeId);
  const initialPath = normalizeComparablePath(filePath);
  const resolvedFiles = candidateFiles?.length
    ? candidateFiles
    : resolveCandidateFilesFromStore(data, animeId, filePath);
  const uniqueByPath = new Map();

  resolvedFiles.forEach((file) => {
    const normalizedPath = normalizeComparablePath(file?.path);
    if (!normalizedPath || uniqueByPath.has(normalizedPath)) return;
    uniqueByPath.set(normalizedPath, {
      name: file?.name || '',
      path: normalizedPath,
      episodeNumber: Number.isFinite(file?.episodeNumber) ? file.episodeNumber : null,
      isDownloading: Boolean(file?.isDownloading),
    });
  });

  if (!uniqueByPath.has(initialPath)) {
    uniqueByPath.set(initialPath, {
      name: filePath?.split(/[\\/]/).pop() || '',
      path: initialPath,
      episodeNumber,
      isDownloading: false,
    });
  }

  return normalizeCandidates([...uniqueByPath.values()], initialPath, episodeNumber, anime, isLocal);
}

function setForSession(mapLike, episodeNumber, shouldAdd) {
  if (!Number.isFinite(episodeNumber)) return;
  if (shouldAdd) {
    mapLike.add(episodeNumber);
  } else {
    mapLike.delete(episodeNumber);
  }
}

function refreshCandidateSnapshot(session, data) {
  const freshFiles = session.isLocal
    ? resolveCandidateFilesFromStore(data, null, session.currentFilePath, session.localFolderName, session.localGroupId)
    : resolveCandidateFilesFromStore(data, session.animeId, session.currentFilePath);
  const uniqueByPath = new Map();

  freshFiles.forEach((file) => {
    const normalizedPath = normalizeComparablePath(file?.path);
    if (!normalizedPath || uniqueByPath.has(normalizedPath)) return;
    uniqueByPath.set(normalizedPath, {
      name: file?.name || '',
      path: normalizedPath,
      episodeNumber: Number.isFinite(file?.episodeNumber) ? file.episodeNumber : null,
      isDownloading: Boolean(file?.isDownloading),
    });
  });

  // 2. Preservar paths del snapshot original que no estén en el store
  //    (cubre casos donde playEpisode recibió candidateFiles externos
  //    no vinculados al anime en data.localFiles, ej: Recent.jsx)
  const originalSnapshot = session.candidateFilesSnapshot || [];
  for (const candidate of originalSnapshot) {
    if (!uniqueByPath.has(candidate.path)) {
      uniqueByPath.set(candidate.path, {
        name: candidate.name,
        path: candidate.path,
        episodeNumber: candidate.episodeNumber,
        isDownloading: candidate.isDownloading,
      });
    }
  }

  if (!uniqueByPath.has(session.currentFilePath)) {
    uniqueByPath.set(session.currentFilePath, {
      name: session.currentFilePath.split(/[\\/]/).pop() || '',
      path: session.currentFilePath,
      episodeNumber: session.currentEpisodeNumber,
      isDownloading: false,
    });
  }

  const anime = getAnimeFromStore(data, session.animeId);
  const rawFiles = [...uniqueByPath.values()];
  const refreshed = normalizeCandidates(
    rawFiles,
    session.currentFilePath,
    session.currentEpisodeNumber,
    anime,
    session.isLocal,
  );
  const refreshedMap = new Map(refreshed.map((c) => [c.path, c]));

  session.candidateFilesSnapshot = refreshed;
  session.candidateByPath = refreshedMap;
}

function getCurrentPlayerConfig(data) {
  return data?.settings?.playerConfig || null;
}

function getAdjacentCandidate(candidates, currentEpisodeNumber, direction) {
  const isPlayable = (candidate) =>
    !candidate?.isDownloading &&
    isVideoFileName(candidate.path) &&
    Number.isFinite(candidate.episodeNumber) &&
    candidate.episodeNumber !== currentEpisodeNumber;

  return (
    candidates
      .filter(isPlayable)
      .filter((candidate) =>
        direction === 'next'
          ? candidate.episodeNumber > currentEpisodeNumber
          : candidate.episodeNumber < currentEpisodeNumber,
      )
      .sort((first, second) =>
        direction === 'next'
          ? first.episodeNumber - second.episodeNumber
          : second.episodeNumber - first.episodeNumber,
      )[0] || null
  );
}

function getDownloadingNextCandidate(candidates, currentEpisodeNumber) {
  return (
    candidates
      .filter(
        (candidate) =>
          candidate?.isDownloading &&
          Number.isFinite(candidate.episodeNumber) &&
          candidate.episodeNumber > currentEpisodeNumber,
      )
      .sort((first, second) => first.episodeNumber - second.episodeNumber)[0] || null
  );
}

function getPlayingEpState(session, statusOverride = null, data = null) {
  if (!session) return null;

  const candidateFiles = session.candidateFilesSnapshot || [];
  const status =
    statusOverride ||
    (session.mode === 'fallback'
      ? 'trackingLimited'
      : session.mode === 'advanced'
        ? 'activeFileConfirmed'
        : 'detecting');

  const currentAnime = getAnimeFromStore(data, session.animeId);
  const thresholdPercent = session.isLocal ? null : data?.settings?.watchProgressPercent ?? 80;
  const targetWatchDurationMs = session.isLocal
    ? null
    : calculateTargetWatchDurationMs(currentAnime, thresholdPercent);

  const estimatedWatch = !session.isLocal && data?.settings?.watchMarkingMode !== 'manual' &&
    !session.liveTelemetry && !session.pendingSwitch && session.estimatedObservation
    ? {
      ...session.estimatedObservation,
      elapsedMs: session.estimatedPositionMs,
      targetMs: targetWatchDurationMs,
      canAdvance: !session.finalizing && Boolean(session.lastIdentityObservation) && session.estimatedObservation.canAdvance,
    }
    : null;

  return {
    animeId: session.isLocal ? null : String(session.animeId),
    isLocal: Boolean(session.isLocal),
    folderName: session.isLocal ? session.localFolderName : undefined,
    groupId: session.isLocal ? session.localGroupId : undefined,
    fileName: session.currentFileName,
    epNumber: session.currentEpisodeNumber,
    filePath: session.currentFilePath,
    status,
    viewedEpisodes: [...(session.markedEpisodes || [])]
      .filter(Number.isFinite)
      .sort((first, second) => first - second),
    candidateFiles,
    previousEpisode: session.isLocal ? null : getAdjacentCandidate(candidateFiles, session.currentEpisodeNumber, 'previous'),
    nextEpisode: session.isLocal ? null : getAdjacentCandidate(candidateFiles, session.currentEpisodeNumber, 'next'),
    nextDownloading: getDownloadingNextCandidate(candidateFiles, session.currentEpisodeNumber),
    targetWatchDurationMs,
    thresholdPercent,
    estimatedWatch,
    liveTelemetry: session.liveTelemetry || null,
  };
}

function havePlayingStatesChanged(previous, next) {
  if (!previous || !next) return true;
  if (
    previous.animeId !== next.animeId ||
    previous.isLocal !== next.isLocal ||
    previous.folderName !== next.folderName ||
    previous.groupId !== next.groupId ||
    previous.fileName !== next.fileName ||
    previous.epNumber !== next.epNumber ||
    previous.filePath !== next.filePath ||
    previous.status !== next.status ||
    previous.targetWatchDurationMs !== next.targetWatchDurationMs ||
    previous.thresholdPercent !== next.thresholdPercent
  ) {
    return true;
  }

  const prevViewed = previous.viewedEpisodes || [];
  const nextViewed = next.viewedEpisodes || [];
  if (prevViewed.length !== nextViewed.length || prevViewed.some((ep, i) => ep !== nextViewed[i])) {
    return true;
  }

  const getCandidateSignature = (candidate) =>
    candidate
      ? `${candidate.episodeNumber}:${candidate.path}:${Boolean(candidate.isDownloading)}`
      : '';

  return (
    [
      getCandidateSignature(previous.previousEpisode),
      getCandidateSignature(previous.nextEpisode),
      getCandidateSignature(previous.nextDownloading),
    ].join('|') !==
    [
      getCandidateSignature(next.previousEpisode),
      getCandidateSignature(next.nextEpisode),
      getCandidateSignature(next.nextDownloading),
    ].join('|')
  );
}

function SafeRouterBridgeInner({ onNavigateReady }) {
  const navigate = useNavigate();
  useEffect(() => {
    onNavigateReady(navigate);
  }, [navigate, onNavigateReady]);
  return null;
}

function SafeRouterBridge({ onNavigateReady }) {
  const inRouter = useInRouterContext();
  if (!inRouter) return null;
  return <SafeRouterBridgeInner onNavigateReady={onNavigateReady} />;
}

export function PlaybackProvider({ children }) {
  const { data, setMyAnimes, recordActivityOpen, getActivityScopeToken, registerDataRestore } = useStore();
  const { libraryAvailability } = useLibrary();
  const availabilityRef = useRef(libraryAvailability);
  availabilityRef.current = libraryAvailability;
  const { showToast } = useToast();
  const [playingEp, setPlayingEp] = useState(null);
  const [finishedPlayback, setFinishedPlayback] = useState(null);
  const [playerLaunchError, setPlayerLaunchError] = useState(null);
  const telemetryStoreRef = useRef(null);
  if (telemetryStoreRef.current === null) {
    telemetryStoreRef.current = createPlaybackTelemetryStore();
  }

  const navigateRef = useRef(null);
  const handleNavigateReady = useCallback((nav) => {
    navigateRef.current = nav;
  }, []);

  const handleOpenConfiguration = useCallback(() => {
    if (typeof navigateRef.current === 'function') {
      navigateRef.current('/configuration#playback');
    }
  }, []);

  const dataRef = useRef(data);
  dataRef.current = data;
  const sessionRef = useRef(null);
  const sessionIdRef = useRef(0);
  const manualEpisodeRevisions = useRef(new Map());
  const launchRequestRef = useRef(null);
  const closeRequestRef = useRef(null);
  const isMountedRef = useRef(true);
  const getPlaybackIdentity = useCallback(() => {
    const session = sessionRef.current;
    return session ? JSON.stringify([session.token, session.currentFilePath, session.animeId, session.currentEpisodeNumber]) : null;
  }, []);

  useEffect(() => {
    dataRef.current = data;
  }, [data]);

  const clearSession = useCallback(() => {
    const current = sessionRef.current;
    sessionRef.current = null;
    if (current?.controller) void current.controller.stop().catch(() => {});
    else if (current?.trackingId) void stopPlayerTracking(current.trackingId).catch(() => {});
    telemetryStoreRef.current?.publish(null);
    setPlayingEp(null);
  }, []);

  useEffect(
    () =>
      registerDataRestore?.(async () => {
        if (launchRequestRef.current) launchRequestRef.current.cancelled = true;
        sessionIdRef.current += 1;
        const current = sessionRef.current;
        sessionRef.current = null;
        if (current?.controller) await current.controller.stop().catch(() => {});
        else if (current?.trackingId) await stopPlayerTracking(current.trackingId).catch(() => {});
        telemetryStoreRef.current?.publish(null);
        setPlayingEp(null);
        setFinishedPlayback(null);
        setPlayerLaunchError(null);
        manualEpisodeRevisions.current.clear();
        return {
          abort: () => {},
          reload: async () => {},
        };
      }),
    [registerDataRestore],
  );

  const syncPlayingState = useCallback((session, statusOverride = null) => {
    const nextState = getPlayingEpState(session, statusOverride, dataRef.current);
    if (session?.finalizing) {
      const finishedState = {
        ...nextState,
        status: 'finished',
        liveTelemetry: nextState.liveTelemetry
          ? { ...nextState.liveTelemetry, state: 'Ended', playbackRate: null }
          : null,
      };
      telemetryStoreRef.current?.publish(toTelemetrySnapshot(finishedState));
      setFinishedPlayback(finishedState);
    } else {
      telemetryStoreRef.current?.publish(toTelemetrySnapshot(nextState));
      setPlayingEp((previousState) =>
        havePlayingStatesChanged(previousState, nextState) ? nextState : previousState,
      );
    }
  }, []);

  const updateAnimeEpisodeProgress = useCallback(
    async (animeId, episodeNumber, markWatched, metadata = {}) => {
      const watchedAt = new Date().toISOString();
      let allowed = false;
      await setMyAnimes((previous, storeSnapshot) => {
        if (metadata.automatic && (
          (storeSnapshot?.settings || dataRef.current?.settings)?.watchMarkingMode === 'manual' ||
          !metadata.isCurrent?.()
        )) return previous;
        const currentAnime = previous?.[animeId];
        if (!currentAnime) return previous;
        allowed = true;

        const updatedAnime = updateAnimeWatchProgress(currentAnime, episodeNumber, {
          markWatched,
          watchedAt,
          source: metadata.source || (markWatched ? 'player' : 'manual'),
          durationMinutes: metadata.durationMinutes,
          isExact: metadata.isExact,
        });

        if (updatedAnime === currentAnime) return previous;
        return { ...previous, [animeId]: updatedAnime };
      });
      return allowed;
    },
    [setMyAnimes],
  );

  const maybeMarkEpisodeWatched = useCallback(
    async (sessionId, sessionSnapshot, evidence, options = {}) => {
      if (sessionSnapshot?.isLocal) return false;
      if (dataRef.current?.settings?.watchMarkingMode === 'manual') return false;
      if (!evidence || !Number.isFinite(evidence.episodeNumber)) return false;
      if (sessionId !== sessionIdRef.current) return false;

      const activeSession = sessionRef.current;
      if (!activeSession || activeSession.token !== sessionSnapshot.token) return false;
      const eligible = () => {
        const manualRevision = manualEpisodeRevisions.current.get(`${activeSession.animeId}:${evidence.episodeNumber}`) || 0;
        const sealed = activeSession.sealedEvidence.has(evidence);
        return isMountedRef.current && sessionId === sessionIdRef.current &&
          sessionRef.current === activeSession && dataRef.current.folderPath === activeSession.libraryRoot &&
          manualRevision === evidence.manualRevision &&
          (sealed || (activeSession.generation === evidence.generation &&
            activeSession.decisionRevision === evidence.decisionRevision &&
            normalizeComparablePath(evidence.path) === activeSession.currentFilePath &&
            !activeSession.pendingSwitch && activeSession.pendingManualRevision !== activeSession.decisionRevision));
      };
      if (!evidence.path || !eligible()) return false;
      const episodeNumber = evidence.episodeNumber;
      if (
        activeSession.markedEpisodes.has(episodeNumber) ||
        activeSession.suppressedEpisodes.has(episodeNumber)
      ) {
        return false;
      }

      const currentAnime = dataRef.current?.myAnimes?.[activeSession.animeId];
      const thresholdPercent = dataRef.current?.settings?.watchProgressPercent ?? 80;
      const targetWatchDurationMs = calculateTargetWatchDurationMs(currentAnime, thresholdPercent);

      let hasReachedGoal = false;
      if (evidence.source === 'telemetry' && evidence.durationMs > 0) {
        const liveProgressPercent =
          (evidence.positionMs / evidence.durationMs) * 100;
        const sealed = activeSession.sealedEvidence.has(evidence);
        if (!sealed && activeSession.unmarkedLive) {
          if (liveProgressPercent < thresholdPercent) {
            activeSession.unmarkedLive = false;
          }
        }
        hasReachedGoal = !(sealed ? evidence.suppressed : activeSession.unmarkedLive) && liveProgressPercent >= thresholdPercent;
      } else {
        hasReachedGoal = evidence.source === 'estimated' && evidence.positionMs >= targetWatchDurationMs;
      }

      if (!hasReachedGoal) return false;

      // Detectar re-ver de un episodio ya visto para no confirmar un marcado
      // que la guarda de watchProgress no realizará (y no re-flotarlo a HOY
      // en History POR DÍAS).
      const alreadyWatched = Boolean(
        currentAnime &&
        ((Array.isArray(currentAnime.watchedEpisodes) &&
          currentAnime.watchedEpisodes.includes(episodeNumber)) ||
          (Array.isArray(currentAnime.watchHistory) &&
            currentAnime.watchHistory.some((entry) => entry.episode === episodeNumber))),
      );

      let durationMinutes = null;
      let isExact = false;
      if (evidence.source === 'telemetry' && evidence.durationMs > 0) {
        durationMinutes = Math.round((evidence.durationMs / 60000) * 10) / 10;
        isExact = true;
      } else if (evidence.source === 'estimated') {
        durationMinutes = Math.round((evidence.positionMs / 60000) * 10) / 10;
        isExact = false;
      }

      const isCurrent = eligible;
      const allowed = await updateAnimeEpisodeProgress(activeSession.animeId, episodeNumber, true, {
        automatic: true,
        source: 'player',
        durationMinutes,
        isExact,
        isCurrent,
      });

      if (!allowed || !isCurrent()) {
        return false;
      }

      sessionRef.current.markedEpisodes.add(episodeNumber);
      if (alreadyWatched) {
        sessionRef.current.alreadyWatchedEpisodes?.add(episodeNumber);
      } else {
        sessionRef.current.newlyWatchedEpisodes?.add(episodeNumber);
      }

      if (!options.silent) {
        const epLabel = String(episodeNumber).padStart(2, '0');
        const titleLanguage = normalizeTitleLanguage(dataRef.current?.settings?.titleLanguage);
        const animeTitle = getPreferredAnimeTitle(currentAnime, titleLanguage, '');
        const coverSrc =
          currentAnime?.coverImage ||
          currentAnime?.images?.jpg?.large_image_url ||
          currentAnime?.images?.jpg?.small_image_url ||
          '';

        showToast(
          alreadyWatched
            ? i18n.t('pages.playback.bar.epAlreadyWatchedToast', { ep: epLabel })
            : i18n.t('pages.playback.bar.epMarkedToast', { ep: epLabel }),
          'success',
          3500,
          {
            dismissible: false,
            passive: true,
            title: animeTitle,
            subtitle: i18n.t('pages.playback.bar.progressSavedLocalSubtitle'),
            poster: coverSrc,
          },
        );
      }

      syncPlayingState(activeSession);
      return true;
    },
    [showToast, updateAnimeEpisodeProgress, syncPlayingState],
  );

  const queueAutomaticMark = useCallback((sessionId, session, evidence, options) => {
    if (!evidence) return Promise.resolve(false);
    const key = `${evidence.generation}:${evidence.episodeNumber}:${evidence.decisionRevision}`;
    const existing = session.pendingMarks.get(key);
    if (existing) return existing.promise;
    const entry = { evidence, promise: null };
    entry.promise = maybeMarkEpisodeWatched(sessionId, session, evidence, options).catch((error) => {
      console.error('[Playback] No se pudo guardar el progreso automático:', error);
      return false;
    }).finally(() => { if (session.pendingMarks.get(key) === entry) session.pendingMarks.delete(key); });
    session.pendingMarks.set(key, entry);
    return entry.promise;
  }, [maybeMarkEpisodeWatched]);

  const finalizeSession = useCallback(
    async (sessionId) => {
      if (sessionId !== sessionIdRef.current) return;

      const activeSession = sessionRef.current;
      if (!activeSession || activeSession.finalizing) return;
      activeSession.finalizing = true;
      setPlayingEp(null);
      syncPlayingState(activeSession);
      if (!activeSession.pendingSwitch && activeSession.acceptedEvidence) {
        void queueAutomaticMark(sessionId, activeSession, activeSession.acceptedEvidence, { silent: true });
      }
      await Promise.allSettled([...activeSession.pendingMarks.values()].map(entry => entry.promise));

      if (sessionId !== sessionIdRef.current) return;
      syncPlayingState(activeSession);
      clearSession();
    },
    [clearSession, queueAutomaticMark, syncPlayingState],
  );

  const consumeObservation = useCallback((sessionId, observation, manualAtReceipt) => {
    const session = sessionRef.current;
    if (!session || session.finalizing || sessionId !== sessionIdRef.current || session.trackingId !== observation.trackingId) return;
    if (observation.sequence < session.lastSequence || observation.revision < session.transportRevision) return;
    const duplicate = observation.sequence === session.lastSequence;
    if (duplicate && !observation.snapshot) return;
    session.lastSequence = observation.sequence;
    if (observation.processId > 0) session.playerProcessId = observation.processId;
    if (observation.kind === 'processExited' && observation.isRunning === false) {
      void finalizeSession(sessionId).catch(error => console.error('[Playback] Error al finalizar:', error));
      return;
    }
    // Una decisión manual delimita las observaciones ya encoladas, sin detener la E/S.
    if (!duplicate && observation.kind === 'sample' && (manualAtReceipt !== session.manualRevision ||
        observation.observedAtMonotonic <= (session.manualDecisionAt ?? -Infinity))) return;
    const revisionChanged = observation.revision !== session.transportRevision;
    session.transportRevision = observation.revision;
    if (revisionChanged) session.lastIdentityObservation = null;
    const path = observation.identityConfirmed && observation.filepath
      ? normalizeComparablePath(observation.filepath) : null;
    const candidate = path ? session.candidateByPath.get(path) : null;
    const validIdentity = candidate && !candidate.isDownloading && isVideoFileName(path);
    const telemetryValid = Boolean(validIdentity && observation.isLive && observation.sampleStatus === 'valid' &&
      ['Playing', 'Paused', 'Stopped', 'Ended'].includes(observation.state) &&
      Number.isFinite(observation.positionMs) && observation.positionMs >= 0 &&
      Number.isFinite(observation.durationMs) && observation.durationMs > 0 &&
      (observation.state === 'Paused' || observation.sampleAgeMs <= 10000));

    if (!validIdentity) {
      session.pendingSwitch = observation.kind === 'transition' ? { path: observation.filepath } : null;
      session.lastIdentityObservation = null;
      if (!session.pendingSwitch) session.acceptedEvidence = null;
      session.liveTelemetry = null;
      session.mode = observation.connectionStatus === 'connecting' ? 'detecting' : 'fallback';
      syncPlayingState(session);
      return;
    }
    const fileChanged = path !== session.currentFilePath;
    if (fileChanged) {
      const outgoing = session.acceptedEvidence;
      session.pendingSwitch = null;
      // Sella solo la evidencia previa aceptada; las ediciones manuales del episodio
      // siguen invalidando escrituras pendientes mediante su barrera de revisión.
      const seal = (evidence) => {
        evidence.suppressed = session.unmarkedLive;
        session.sealedEvidence.add(evidence);
      };
      if (outgoing) seal(outgoing);
      for (const entry of session.pendingMarks.values()) {
        if (entry.evidence.generation === session.generation) seal(entry.evidence);
      }
      if (outgoing) void queueAutomaticMark(sessionId, session, outgoing);
      if (sessionRef.current !== session || sessionId !== sessionIdRef.current) return;
      session.generation += 1;
      session.decisionRevision += 1;
      session.currentFilePath = path;
      session.currentFileName = candidate.name || path.split('/').pop() || '';
      session.currentEpisodeNumber = candidate.episodeNumber;
      session.estimatedPositionMs = 0;
      session.estimatedObservation = null;
      session.unmarkedLive = false;
      session.lastIdentityObservation = null;
      session.acceptedEvidence = null;
    } else if (revisionChanged) {
      session.generation += 1;
      session.acceptedEvidence = null;
    }
    session.pendingSwitch = null;
    session.mode = observation.isLive && telemetryValid ? 'advanced' : 'fallback';
    if (telemetryValid) {
      session.estimatedObservation = null;
      session.liveTelemetry = observation;
      session.lastIdentityObservation = null;
      if (!duplicate) {
        session.acceptedEvidence = {
          generation: session.generation, decisionRevision: session.decisionRevision,
          manualRevision: manualEpisodeRevisions.current.get(`${session.animeId}:${candidate.episodeNumber}`) || 0,
          path, episodeNumber: candidate.episodeNumber, positionMs: observation.positionMs,
          durationMs: observation.durationMs, observedAt: observation.updatedAt, source: 'telemetry',
        };
      }
    } else {
      session.liveTelemetry = null;
      const mayEstimate = !observation.isLive && observation.isRunning === true &&
        !['Paused', 'Loading', 'Stopped', 'Ended'].includes(observation.state);
      if (!observation.isLive) {
        session.estimatedObservation = {
          receivedAtMonotonic: observation.receivedAtMonotonic,
          sampleAgeMs: observation.sampleAgeMs,
          canAdvance: mayEstimate,
        };
      }
      if (mayEstimate && !duplicate) {
        const previous = session.lastIdentityObservation;
        const elapsed = previous && previous.path === path && previous.revision === observation.revision
          ? observation.observedAtMs - previous.at : 0;
        if (elapsed > 0 && elapsed <= MAX_ESTIMATED_INTERVAL_MS) session.estimatedPositionMs += elapsed;
        session.lastIdentityObservation = { path, revision: observation.revision, at: observation.observedAtMs };
        session.acceptedEvidence = {
          generation: session.generation, decisionRevision: session.decisionRevision,
          manualRevision: manualEpisodeRevisions.current.get(`${session.animeId}:${candidate.episodeNumber}`) || 0,
          path, episodeNumber: candidate.episodeNumber, positionMs: session.estimatedPositionMs,
          durationMs: null, observedAt: observation.updatedAt, source: 'estimated',
        };
      } else if (!duplicate) {
        session.lastIdentityObservation = null;
        session.acceptedEvidence = null;
      }
    }
    syncPlayingState(session);
    if (!duplicate && session.acceptedEvidence) {
      void queueAutomaticMark(sessionId, session, session.acceptedEvidence);
    }
  }, [finalizeSession, queueAutomaticMark, syncPlayingState]);

  const getTrackingOptions = useCallback((session) => ({
    candidatePaths: session.candidateFilesSnapshot
      .filter(file => !file.isDownloading && isVideoFileName(file.path)).map(file => file.path),
    port: dataRef.current?.settings?.telemetryPortMode === 'custom'
      ? Number(dataRef.current.settings.customTelemetryPort) || null : null,
  }), []);

  const beginTracking = useCallback((sessionId, session) => {
    session.observationQueue = Promise.resolve();
    session.controller = startPlayerTracking({ trackingId: session.trackingId, ...getTrackingOptions(session) },
      (observation) => {
        const manualAtReceipt = session.manualRevision;
        session.observationQueue = session.observationQueue.then(() =>
          consumeObservation(sessionId, observation, manualAtReceipt)).catch((error) => {
          console.error('[Playback] Error procesando telemetría:', error);
        });
      }, () => {
        if (sessionRef.current !== session) return;
        session.liveTelemetry = null;
        session.lastIdentityObservation = null;
        session.mode = 'fallback';
        syncPlayingState(session);
      });
  }, [consumeObservation, getTrackingOptions, syncPlayingState]);

  useEffect(() => {
    if (launchRequestRef.current && launchRequestRef.current.root !== data.folderPath) launchRequestRef.current.cancelled = true;
    const session = sessionRef.current;
    if (!session) return;
    if (session.libraryRoot !== data.folderPath) {
      sessionIdRef.current += 1;
      clearSession();
      setFinishedPlayback(null);
      return;
    }
    refreshCandidateSnapshot(session, dataRef.current);
    void session.controller?.update(getTrackingOptions(session)).catch(() => {});
    syncPlayingState(session);
  }, [data.localFiles, data.folderPath, data.settings?.telemetryPortMode, data.settings?.customTelemetryPort,
    clearSession, getTrackingOptions, syncPlayingState]);

  useEffect(() => {
    const refresh = () => {
      const session = sessionRef.current;
      if (document.hidden || !session?.controller) return;
      if (session.liveTelemetry) session.liveTelemetry = { ...session.liveTelemetry, awaitingSnapshot: true };
      syncPlayingState(session);
      void session.controller.refresh().catch(() => {
        if (sessionRef.current !== session) return;
        session.liveTelemetry = null;
        syncPlayingState(session);
      });
    };
    document.addEventListener('visibilitychange', refresh);
    return () => document.removeEventListener('visibilitychange', refresh);
  }, [syncPlayingState]);

  const cancelPlayback = useCallback(() => {
    if (launchRequestRef.current) launchRequestRef.current.cancelled = true;
    sessionIdRef.current += 1;
    clearSession();
    setFinishedPlayback(null);
  }, [clearSession]);

  const closePlayback = useCallback(() => {
    const pendingLaunch = launchRequestRef.current;
    if (pendingLaunch) {
      pendingLaunch.cancelled = true;
      pendingLaunch.closeWhenReady = true;
    }
    if (closeRequestRef.current) return closeRequestRef.current;
    const closeRequest = (async () => {
      const activeSession = sessionRef.current;
      if (!activeSession) return false;

      const sessionId = sessionIdRef.current;
      const closeResult = await closeConfiguredPlayer(
        activeSession.playerProcessId,
        activeSession.currentFilePath,
        activeSession.preferredProcessNames,
      );

      if (!closeResult.ok) {
        showToast(i18n.t('pages.playback.bar.closePlayerErrorToast'), 'error');
        return false;
      }

      await finalizeSession(sessionId);
      return true;
    })();
    closeRequestRef.current = closeRequest;
    return closeRequest.finally(() => {
      if (closeRequestRef.current === closeRequest) closeRequestRef.current = null;
    });
  }, [finalizeSession, showToast]);

  const playEpisode = useCallback(
    async ({
      animeId,
      episodeNumber,
      filePath,
      candidateFiles,
      isLocal = false,
      localFolderName = null,
      localGroupId = null,
      playerConfigOverride = null,
    }) => {
      if (!filePath || (!isLocal && (!animeId || !Number.isFinite(episodeNumber)))) return false;
      const isAvailable = () => {
        if (availabilityRef.current !== 'available') return false;
        const snapshot = dataRef.current;
        const folder = isLocal
          ? Object.values(snapshot.localFiles || {}).find((entry) => !entry?.isMissing && !entry?.isTracking &&
              (entry.files || []).some((file) => normalizeComparablePath(file.path) === normalizeComparablePath(filePath)))
          : getAvailableLinkedFolderMatch(snapshot.myAnimes?.[animeId], snapshot.localFiles, null, { libraryAvailability: availabilityRef.current });
        return Boolean(folder && (folder.files || []).some((file) => normalizeComparablePath(file.path) === normalizeComparablePath(filePath)));
      };
      if (!isAvailable()) { showToast(i18n.t('pages.playback.bar.libraryAccessWarnToast'), 'warn'); return false; }

      // Anti doble-submit: si un lanzamiento esta en vuelo, no spawnear un
      // segundo reproductor por el mismo click repetido.
      if (launchRequestRef.current) return false;
      // Capturar raiz y token antes de cualquier await: el registro debe usar
      // el scope vigente al pedir el lanzamiento, no el que exista al terminar.
      const activityRoot = dataRef.current.folderPath;
      const activityScopeToken = typeof getActivityScopeToken === 'function'
        ? getActivityScopeToken()
        : null;
      const launchRequest = { cancelled: false, closeWhenReady: false, root: activityRoot };
      launchRequestRef.current = launchRequest;

      try {
      const pendingClose = closeRequestRef.current;
      if (pendingClose) {
        await pendingClose;
        if (launchRequest.cancelled || launchRequestRef.current !== launchRequest || !isMountedRef.current) return false;
      }
      const playerConfig = isValidPlayerConfig(playerConfigOverride)
        ? buildPlayerConfig(playerConfigOverride)
        : getCurrentPlayerConfig(dataRef.current);
      if (!isValidPlayerConfig(playerConfig)) {
        setPlayerLaunchError(i18n.t('pages.playback.bar.noValidPlayerError'));
        return false;
      }

      // Si ya estamos reproduciendo exactamente este episodio y el player
      // sigue vivo, no duplicar. Si el player ya no corre (se cerró o crasheó),
      // dejar que se cree una nueva sesión.
      const activeSession = sessionRef.current;
      const sameSession = activeSession && (isLocal
        ? activeSession.isLocal && activeSession.currentFilePath === normalizeComparablePath(filePath)
        : !activeSession.isLocal && String(activeSession.animeId) === String(animeId) &&
          activeSession.currentEpisodeNumber === episodeNumber);
      if (sameSession) {
        const processNames = getConfiguredPlayerProcessNames(playerConfig);
        if (processNames.length > 0) {
          try {
            const status = await checkPlayerStatus(
              activeSession.candidateFilesSnapshot.map((f) => f.path),
              processNames,
            );
            if (launchRequest.cancelled || launchRequestRef.current !== launchRequest) return false;
            if (status.isRunning) return true;
          } catch (_error) {
            // Si falla la comprobación nativa, continúa con la creación de una sesión nueva.
          }
        } else {
          return true;
        }
      }
      if (launchRequest.cancelled || launchRequestRef.current !== launchRequest) return false;

      const normalizedCandidates = buildCandidateSnapshot({
        data: dataRef.current,
        animeId: isLocal ? null : String(animeId),
        episodeNumber,
        filePath,
        candidateFiles,
        isLocal,
      });

      if (!isAvailable()) { showToast(i18n.t('pages.playback.bar.libraryAccessWarnToast'), 'warn'); return false; }
      const canReuseMpv = activeSession?.playerKey === 'mpv' && activeSession.trackingId &&
        !activeSession.finalizing && activeSession.libraryRoot === activityRoot &&
        normalizeComparablePath(activeSession.playerExecutablePath) === normalizeComparablePath(playerConfig.executablePath) &&
        (isLocal ? activeSession.isLocal && activeSession.localGroupId === localGroupId
          : !activeSession.isLocal && String(activeSession.animeId) === String(animeId));
      if (canReuseMpv) {
        try {
          await activeSession.controller?.ready;
          if (launchRequest.cancelled || sessionRef.current !== activeSession) return false;
          const reused = await replaceMpvFile(activeSession.trackingId, filePath);
          if (reused) {
            // Las observaciones nativas ejecutan el cambio y sellan la evidencia saliente.
            // La confirmación IPC indica aceptación, no que el archivo ya cargó.
            if (!launchRequest.cancelled && sessionRef.current === activeSession) {
              recordActivityOpen?.({ root: activityRoot, scopeToken: activityScopeToken, filePath,
                fileName: filePath.split(/[\\/]/).pop() || '', animeId: isLocal ? null : String(animeId),
                episodeNumber, at: Date.now() })?.catch(() => {});
            }
            return !launchRequest.cancelled;
          }
          // Solo una salida confirmada del proceso permite iniciar otra reproducción.
        } catch (error) {
          if (!launchRequest.cancelled) {
            showToast(i18n.t('pages.playback.bar.mpvSwitchErrorToast'), 'error');
            console.error('[Playback] MPV episode switch failed:', error);
          }
          return false;
        }
      }
      const launchResult = await launchConfiguredPlayer(playerConfig.executablePath, filePath);
      if (launchRequest.cancelled || launchRequestRef.current !== launchRequest || dataRef.current.folderPath !== activityRoot) {
        if (launchRequest.closeWhenReady && launchResult?.ok) {
          const latePath = normalizeComparablePath(filePath);
          const processNames = getConfiguredPlayerProcessNames(playerConfig);
          try {
            const closeResult = await closeConfiguredPlayer(launchResult.processId, latePath, processNames);
            if (!closeResult?.ok && isMountedRef.current) {
              showToast(i18n.t('pages.playback.bar.closeStoppedPlayerErrorToast'), 'error');
            }
          } catch {
            if (isMountedRef.current) {
              showToast(i18n.t('pages.playback.bar.closeStoppedPlayerErrorToast'), 'error');
            }
          }
        }
        if (launchResult?.trackingId) void stopPlayerTracking(launchResult.trackingId).catch(() => {});
        return false;
      }

      if (!launchResult.ok) {
        setPlayerLaunchError(i18n.t('pages.playback.bar.playerOpenFailedError'));
        return false;
      }

      const nextSessionId = sessionIdRef.current + 1;
      sessionIdRef.current = nextSessionId;
      clearSession();
      setFinishedPlayback(null);

      const normalizedFilePath = normalizeComparablePath(filePath);
      const candidateMap = new Map(
        normalizedCandidates.map((candidate) => [candidate.path, candidate]),
      );
      if (!candidateMap.has(normalizedFilePath)) {
        candidateMap.set(normalizedFilePath, {
          name: filePath.split(/[\\/]/).pop() || '',
          path: normalizedFilePath,
          episodeNumber,
          isDownloading: false,
        });
      }

      const session = {
        token: nextSessionId,
        trackingId: launchResult.trackingId,
        libraryRoot: activityRoot,
        lastSequence: -1,
        transportRevision: -1,
        manualRevision: 0,
        pendingMarks: new Map(),
        sealedEvidence: new WeakSet(),
        generation: 1,
        decisionRevision: 0,
        animeId: isLocal ? null : String(animeId),
        isLocal,
        localFolderName: isLocal ? localFolderName : null,
        localGroupId: isLocal ? localGroupId : null,
        playerKey: normalizePlayerKey(
          playerConfig?.key || getPlayerKeyFromProcessName(playerConfig?.processName),
        ),
        currentEpisodeNumber: episodeNumber,
        currentFilePath: normalizedFilePath,
        currentFileName: candidateMap.get(normalizedFilePath)?.name || filePath.split(/[\\/]/).pop() || '',
        playerProcessId: launchResult.processId,
        playerExecutablePath: playerConfig.executablePath,
        preferredProcessNames: getConfiguredPlayerProcessNames(playerConfig),
        candidateFilesSnapshot: sortCandidateFiles(
          [...candidateMap.values()],
          episodeNumber,
          normalizedFilePath,
        ),
        candidateByPath: candidateMap,
        watchStartedAt: Date.now(),
        markedEpisodes: new Set(),
        newlyWatchedEpisodes: new Set(),
        alreadyWatchedEpisodes: new Set(),
        suppressedEpisodes: new Set(),
        pendingSwitch: null,
        missingLockPolls: 0,
        mode: 'detecting',
        liveTelemetry: null,
        acceptedEvidence: null,
        estimatedPositionMs: 0,
        estimatedObservation: null,
        lastIdentityObservation: null,
        unmarkedLive: false,
      };

      sessionRef.current = session;
      syncPlayingState(session);
      beginTracking(nextSessionId, session);
      // Solo se registra un lanzamiento realmente confirmado y con la solicitud
      // todavia vigente; el productor no altera el resultado de playEpisode.
      try {
        recordActivityOpen?.({
          root: activityRoot,
          scopeToken: activityScopeToken,
          filePath,
          fileName: filePath.split(/[\\/]/).pop() || '',
          animeId: isLocal ? null : String(animeId),
          episodeNumber,
          at: Date.now(),
        })?.catch(() => {});
      } catch {
        // Un productor defectuoso no debe afectar la sesion de reproduccion.
      }
      return true;
      } finally {
        if (launchRequestRef.current === launchRequest) launchRequestRef.current = null;
      }
    },
    [clearSession, beginTracking, showToast, syncPlayingState, recordActivityOpen, getActivityScopeToken],
  );

  const toggleEpisodeWatched = useCallback(
    async (animeId, episodeNumber, currentlyWatched) => {
      if (!animeId || !Number.isFinite(episodeNumber)) return;

      const manualKey = `${animeId}:${episodeNumber}`;
      manualEpisodeRevisions.current.set(manualKey, (manualEpisodeRevisions.current.get(manualKey) || 0) + 1);
      const markWatched = !currentlyWatched;
      const sessionAtToggle = sessionRef.current;
      const targetsCurrentPlayback = Boolean(
        sessionAtToggle?.animeId === String(animeId) &&
        sessionAtToggle.currentEpisodeNumber === episodeNumber,
      );
      const generationAtToggle = sessionAtToggle?.generation;
      let operationRevision = null;
      if (targetsCurrentPlayback) {
        sessionAtToggle.manualRevision += 1;
        sessionAtToggle.manualDecisionAt = performance.now();
        sessionAtToggle.decisionRevision += 1;
        operationRevision = sessionAtToggle.decisionRevision;
        sessionAtToggle.pendingManualRevision = operationRevision;
      }
      let allowed;
      try {
        allowed = await updateAnimeEpisodeProgress(String(animeId), episodeNumber, markWatched);
      } finally {
        if (sessionAtToggle?.pendingManualRevision === operationRevision) {
          delete sessionAtToggle.pendingManualRevision;
        }
      }
      if (!allowed) throw new Error(i18n.t('pages.playback.bar.epUpdateError'));

      if (!targetsCurrentPlayback || !sessionAtToggle) return;
      if (
        sessionRef.current !== sessionAtToggle ||
        sessionAtToggle.generation !== generationAtToggle ||
        sessionAtToggle.decisionRevision !== operationRevision ||
        sessionAtToggle.currentEpisodeNumber !== episodeNumber
      ) return;

      setForSession(sessionAtToggle.suppressedEpisodes, episodeNumber, false);
      setForSession(sessionAtToggle.markedEpisodes, episodeNumber, markWatched);
      if (!markWatched) {
        // Reinicia la evidencia del marcado automático sin alterar la línea de tiempo del reproductor.
        sessionAtToggle.watchStartedAt = Date.now();
        sessionAtToggle.estimatedPositionMs = 0;
        sessionAtToggle.lastIdentityObservation = null;
        sessionAtToggle.acceptedEvidence = null;
        sessionAtToggle.unmarkedLive = true;
      }
      syncPlayingState(sessionAtToggle);
    },
    [syncPlayingState, updateAnimeEpisodeProgress],
  );

  const syncSessionBatch = useCallback(
    (animeId, episodeNumbers, markWatched) => {
      const activeSession = sessionRef.current;
      if (!activeSession) return;
      if (activeSession.isLocal) return;
      if (activeSession.animeId !== String(animeId)) return;

      episodeNumbers.forEach(ep => {
        const key = `${animeId}:${ep}`;
        manualEpisodeRevisions.current.set(key, (manualEpisodeRevisions.current.get(key) || 0) + 1);
      });
      if (episodeNumbers.includes(activeSession.currentEpisodeNumber)) {
        activeSession.manualRevision += 1;
        activeSession.manualDecisionAt = performance.now();
      }
      activeSession.decisionRevision += 1;

      episodeNumbers.forEach((epNum) => {
        if (markWatched) {
          setForSession(activeSession.suppressedEpisodes, epNum, false);
          setForSession(activeSession.markedEpisodes, epNum, true);
        } else {
          setForSession(activeSession.suppressedEpisodes, epNum, false);
          setForSession(activeSession.markedEpisodes, epNum, false);
          if (activeSession.currentEpisodeNumber === epNum) {
            activeSession.watchStartedAt = Date.now();
            activeSession.estimatedPositionMs = 0;
            activeSession.lastIdentityObservation = null;
            activeSession.acceptedEvidence = null;
            activeSession.unmarkedLive = true;
          }
        }
      });
      syncPlayingState(activeSession);
    },
    [syncPlayingState],
  );

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (launchRequestRef.current) launchRequestRef.current.cancelled = true;
      sessionIdRef.current += 1;
      const session = sessionRef.current;
      sessionRef.current = null;
      if (session?.controller) void session.controller.stop().catch(() => {});
    };
  }, []);

  const value = useMemo(
    () => ({
      playingEp,
      playbackSnapshot: playingEp || finishedPlayback,
      showToast,
      playEpisode,
      cancelPlayback,
      closePlayback,
      getPlaybackIdentity,
      toggleEpisodeWatched,
      syncSessionBatch,
    }),
    [
      playingEp,
      finishedPlayback,
      showToast,
      playEpisode,
      cancelPlayback,
      closePlayback,
      getPlaybackIdentity,
      toggleEpisodeWatched,
      syncSessionBatch,
    ],
  );

  return (
    <PlaybackTelemetryContext.Provider value={telemetryStoreRef.current}>
      <PlaybackContext.Provider value={value}>
        <SafeRouterBridge onNavigateReady={handleNavigateReady} />
        {children}
        {playerLaunchError && (
          <ConfirmModal
            title={i18n.t('pages.playback.bar.playerUnavailableTitle')}
            message={playerLaunchError}
            onConfirm={() => {
              setPlayerLaunchError(null);
              handleOpenConfiguration();
            }}
            onCancel={() => setPlayerLaunchError(null)}
            confirmLabel={i18n.t('pages.playback.bar.goToConfigBtn')}
          />
        )}
      </PlaybackContext.Provider>
    </PlaybackTelemetryContext.Provider>
  );
}

export function usePlaybackContext() {
  const context = useContext(PlaybackContext);
  if (!context) {
    throw new Error('usePlayback debe usarse dentro de PlaybackProvider');
  }
  return context;
}

export function useOptionalPlaybackContext() {
  return useContext(PlaybackContext);
}
