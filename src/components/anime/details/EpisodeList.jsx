import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  getReleasedEpisodeCount,
  getAnimeTotalEpisodes,
  isAnimeActivelyAiring,
  isAnimeFinalEpisode,
} from '../../../utils/airingStatus';
import { getEpisodeTorrentAvailabilityMap } from '../../../utils/torrentAvailability';
import { normalizeEpisodeRatings } from '../../../utils/ratings';
import { extractEpisodeNumber } from '../../../utils/fileParsing';
import { formatTime24h, getDateLocale } from '../../../utils/dateFormat';
import { normalizeComparablePath } from '../../../services/fileSystem';
import { CheckIcon, TrashIcon } from '../../icons';
import Tooltip from '../../ui/Tooltip';
import styles from '../../../pages/AnimeDetails.module.css';
import { EpisodeRow } from './EpisodeRow';

const EMPTY_MATCHES = [];
const EMPTY_EPISODES = [];
const EMPTY_FILES = [];
const EMPTY_FILE_MAP = new Map();
const NOOP = () => {};

const LEFT_MOUSE_BUTTON = 0;
const RIGHT_MOUSE_BUTTON = 2;
const RIGHT_MOUSE_BUTTON_MASK = 2;
const SELECT_DRAG_THRESHOLD = 5;
const AUTO_SCROLL_EDGE_PX = 42;
const AUTO_SCROLL_MAX_STEP = 16;

function areNumberArraysEqual(first, second) {
  if (first.length !== second.length) return false;
  return first.every((value, index) => value === second[index]);
}

function buildSortedUniqueNumbers(values) {
  return Array.from(new Set(values.filter((value) => Number.isFinite(value)))).sort(
    (a, b) => a - b,
  );
}

function isNotYetReleased(status) {
  const normalized = String(status || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[_-]+/g, ' ');
  return normalized.includes('not yet') || normalized.includes('proximamente');
}

function isFinished(status) {
  const normalized = String(status || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return normalized.includes('finished') || normalized.includes('finalizado');
}

function getPositiveEpisode(value) {
  const episode = Number(value);
  return Number.isInteger(episode) && episode > 0 ? episode : null;
}

function getAiringPresentation(anime, nowMs) {
  const schedule = Array.isArray(anime?.airingSchedule) ? anime.airingSchedule : [];
  const nextAiring = anime?.nextAiringEpisode;
  const nextEpisode = getPositiveEpisode(nextAiring?.episode);
  const nextAiringAt = Number(nextAiring?.airingAt) * 1000;
  const hasValidNext = Boolean(nextEpisode && Number.isFinite(nextAiringAt) && nextAiringAt > 0);
  const validSchedule = schedule
    .map((entry) => ({ episode: getPositiveEpisode(entry?.episode ?? entry?.ep), airedAt: Number(entry?.airedAt) }))
    .filter((entry) => entry.episode && Number.isFinite(entry.airedAt) && entry.airedAt > 0);
  const hasEvidence = hasValidNext || validSchedule.length > 0;
  const upcoming = !isFinished(anime?.status) && (isAnimeActivelyAiring(anime) || isNotYetReleased(anime?.status));

  if (!upcoming) return { upcoming: false, known: true, released: Infinity, total: 0, next: null };

  const notYetReleased = isNotYetReleased(anime?.status);
  const released = !hasEvidence
    ? (notYetReleased ? 0 : null)
    : notYetReleased
      ? Math.max(
          0,
          ...validSchedule.filter((entry) => entry.airedAt <= nowMs).map((entry) => entry.episode),
          ...(hasValidNext && nextAiringAt <= nowMs ? [nextEpisode] : []),
        )
      : getReleasedEpisodeCount({ ...anime, totalEpisodes: 0, episodes: 0, episodeList: [] }, nowMs);
  const total = getAnimeTotalEpisodes(anime);
  const futureSchedule = validSchedule.filter((entry) => entry.airedAt > nowMs);
  const next = [
    ...(hasValidNext && nextAiringAt > nowMs ? [{ episode: nextEpisode, airedAt: nextAiringAt }] : []),
    ...futureSchedule.map(({ episode, airedAt }) => ({ episode, airedAt })),
  ]
    .filter((entry) => released === null || entry.episode > released)
    .sort((first, second) => first.airedAt - second.airedAt)[0] || null;

  return { upcoming, known: released !== null, released: released ?? 0, total, next };
}

function formatLocalAiringDate(timestamp, locale) {
  const dateLocale = getDateLocale(locale);
  const date = new Date(timestamp);
  const day = date.toLocaleDateString(dateLocale, { weekday: 'long', day: 'numeric', month: 'long' });
  const time = formatTime24h(date);
  return `${day.charAt(0).toLocaleUpperCase(dateLocale)}${day.slice(1)} · ${time}`;
}

function useAiringClock(enabled, active) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled || !active) return undefined;
    const update = () => setNowMs(Date.now());
    let timer = null;
    const startTimer = () => {
      if (timer !== null) clearInterval(timer);
      timer = setInterval(update, 60_000);
    };
    if (!document.hidden) {
      update();
      startTimer();
    }
    const onVisibilityChange = () => {
      if (document.hidden) {
        if (timer !== null) clearInterval(timer);
        timer = null;
      } else {
        update();
        startTimer();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      if (timer !== null) clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [enabled, active]);
  return nowMs;
}

export function EpisodeList({
  mainAnime,
  episodes,
  episodeFileMap = EMPTY_FILE_MAP,
  torrentData,
  playingEp,
  handlePlayEpisode,
  handleContextMenu,
  principalFansub,
  activeFansub,
  setTorrentModalItems,
  setTorrentModalEpisode,
  setTorrentModalOpen,
  canManageFiles,
  selectedEpisodes,
  deletableEpisodeNumbers = EMPTY_EPISODES,
  onReplaceEpisodeSelection,
  onClearEpisodeSelection,
  onBatchToggleWatched,
  onBatchDeleteEpisodes,
  onRateEpisode,
  onDeleteEpisodeFile,
  isActive = true,
  localFiles = null,
  folderName = '',
  handlePlayLocalFile,
  playbackDisabled = false,
}) {
  const { t, i18n } = useTranslation();
  const listRef = useRef(null);
  const cardRefs = useRef(new Map());
  const selectionDragRef = useRef(null);
  const suppressLeftClickRef = useRef(false);
  const autoScrollFrameRef = useRef(null);
  const selectedEpisodesRef = useRef(selectedEpisodes);
  const positionedListRef = useRef(null);
  const [selectionMode, setSelectionMode] = useState(false);
  const lastSelectedEpRef = useRef(null);
  const displayEpisodesRef = useRef(EMPTY_EPISODES);
  const registerCard = useCallback((epNum, node) => {
    if (node) cardRefs.current.set(epNum, node);
    else cardRefs.current.delete(epNum);
  }, []);

  useEffect(() => {
    selectedEpisodesRef.current = selectedEpisodes;
  }, [selectedEpisodes]);

  useEffect(() => {
    if (localFiles !== null) return undefined;
    const listKey = `${mainAnime?.malId || mainAnime?.mal_id || ''}:${episodes.length}`;
    if (!isActive || positionedListRef.current === listKey || !listRef.current || episodes.length === 0) return;
    const watched = mainAnime?.watchedEpisodes || [];
    const targetEp = watched.length > 0 ? Math.max(...watched) : 1;
    const targetNode = cardRefs.current.get(targetEp);
    const container = listRef.current;
    if (targetNode && container) {
      const timer = setTimeout(() => {
        positionedListRef.current = listKey;
        const containerHeight = container.clientHeight;
        const nodeTop = targetNode.offsetTop;
        const nodeHeight = targetNode.clientHeight;
        const scrollTopTarget = nodeTop - containerHeight / 2 + nodeHeight / 2;

        if (typeof container.scrollTo === 'function') {
          container.scrollTo({
            top: Math.max(0, scrollTopTarget),
            behavior: 'smooth',
          });
        } else {
          container.scrollTop = Math.max(0, scrollTopTarget);
        }
      }, 150);
      return () => clearTimeout(timer);
    }
    // Intencional: este efecto solo posiciona la lista al montar/cambiar de
    // anime, y espera a que sea visible. Excluir watchedEpisodes evita re-scrolls mientras el usuario
    // marca episodios y navega la lista.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mainAnime?.malId, mainAnime?.mal_id, episodes.length, isActive, localFiles]);

  const { title, title_english, torrentAlias, torrentSearchTerm, torrentTitle, synonyms } = mainAnime || {};
  const preferredFansub = activeFansub || principalFansub;
  const activePlaybackPath = useMemo(
    () => playingEp?.filePath ? normalizeComparablePath(playingEp.filePath) : '',
    [playingEp?.filePath],
  );
  const activeLocalPlaybackPath = playingEp?.isLocal ? activePlaybackPath : '';
  const currentAnimeId = String(mainAnime?.malId || mainAnime?.mal_id || '');
  const activeTrackedEpNumber = !playingEp?.isLocal && String(playingEp?.animeId || '') === currentAnimeId
    ? playingEp?.epNumber
    : null;
  const torrentMatchesByEpisode = useMemo(
    () => getEpisodeTorrentAvailabilityMap({
      episodes,
      anime: { title, title_english, torrentAlias, torrentSearchTerm, torrentTitle, synonyms },
      torrentItems: torrentData,
      preferredFansub,
    }),
    [episodes, title, title_english, torrentAlias, torrentSearchTerm, torrentTitle, synonyms, torrentData, preferredFansub],
  );

  const episodeRatings = useMemo(
    () => normalizeEpisodeRatings(mainAnime?.episodeRatings),
    [mainAnime?.episodeRatings],
  );
  const watchedEpisodes = mainAnime?.watchedEpisodes || EMPTY_EPISODES;
  const watchedEpisodeSet = useMemo(() => new Set(watchedEpisodes.map(Number)), [watchedEpisodes]);
  const selectedEpisodeSet = useMemo(() => new Set(selectedEpisodes), [selectedEpisodes]);
  const fileStatusByNumber = useMemo(() => {
    const statusMap = new Map();
    const candidateNumbers = new Set([...episodes, ...episodeFileMap.keys()]);
    candidateNumbers.forEach((epNum) => {
      const localFiles = episodeFileMap.get(epNum) || [];
      const isActiveEp = Boolean(
        activeLocalPlaybackPath ||
        (activePlaybackPath && activeTrackedEpNumber === epNum),
      );
      const activeFile = isActiveEp
        ? localFiles.find((file) => normalizeComparablePath(file.path) === activePlaybackPath)
        : null;
      const nonDownloading = localFiles.filter((file) => !file.isDownloading);
      const playableFile = activeFile || nonDownloading[0] || null;
      const downloadingFile = localFiles.find((file) => file.isDownloading) || null;
      statusMap.set(epNum, {
        file: playableFile || downloadingFile,
        hasFile: Boolean(playableFile),
        hasDeletableFiles: nonDownloading.length > 0,
        playableFiles: nonDownloading,
      });
    });
    return statusMap;
  }, [activeLocalPlaybackPath, activePlaybackPath, activeTrackedEpNumber, episodeFileMap, episodes]);

  const { status: animeStatus, nextAiringEpisode, airingSchedule, totalEpisodes, episodes: declaredEpisodes, episodeList, format, type } = mainAnime || {};
  const airingAnime = useMemo(() => ({
    status: animeStatus, nextAiringEpisode, airingSchedule, totalEpisodes,
    episodes: declaredEpisodes, episodeList, format, type,
  }), [animeStatus, nextAiringEpisode, airingSchedule, totalEpisodes, declaredEpisodes, episodeList, format, type]);
  const releasedEpisodes = getReleasedEpisodeCount(airingAnime);
  const isAiring = isAnimeActivelyAiring(airingAnime);
  const nowMs = useAiringClock(isAiring || isNotYetReleased(animeStatus), isActive);
  const airingPresentation = useMemo(() => getAiringPresentation(airingAnime, nowMs), [airingAnime, nowMs]);
  const progressEpisodeNumbers = useMemo(() => {
    const ratingNumbers = Object.keys(episodeRatings)
      .map((number) => Number(number))
      .filter(Number.isFinite);
    const historyNumbers = (mainAnime?.watchHistory || []).map((entry) => Number(entry?.episode)).filter(Number.isFinite);
    const watchedNumbers = (mainAnime?.watchedEpisodes || []).map(Number).filter(Number.isFinite);
    return new Set([...watchedNumbers, ...historyNumbers, ...ratingNumbers]);
  }, [episodeRatings, mainAnime?.watchHistory, mainAnime?.watchedEpisodes]);
  const displayEpisodes = useMemo(() => {
    const allNumbers = new Set([...fileStatusByNumber.keys(), ...progressEpisodeNumbers]);
    return Array.from(allNumbers)
      .filter((episodeNumber) => Number.isFinite(episodeNumber) && episodeNumber >= 0)
      .filter((episodeNumber) => !airingPresentation.upcoming ||
        (airingPresentation.known && episodeNumber > 0 && episodeNumber <= airingPresentation.released) ||
        fileStatusByNumber.get(episodeNumber)?.file ||
        progressEpisodeNumbers.has(episodeNumber))
      .sort((first, second) => second - first);
  }, [airingPresentation, fileStatusByNumber, progressEpisodeNumbers]);
  const nextEpisodeRow = airingPresentation.upcoming && airingPresentation.next &&
    !(airingPresentation.total > 0 && airingPresentation.known && airingPresentation.released >= airingPresentation.total) &&
    !displayEpisodes.includes(airingPresentation.next.episode)
    ? airingPresentation.next
    : null;
  const finalEpisodes = useMemo(() => {
    // Estas funciones dependen del reloj; recalcular si cambió la emisión
    // evita retener un estado anterior al cruzar una fecha de estreno.
    if (!isAiring && releasedEpisodes === 0 && !totalEpisodes && !declaredEpisodes) return new Set();
    return new Set(episodes.filter((epNum) => isAnimeFinalEpisode(airingAnime, epNum)));
  }, [airingAnime, episodes, isAiring, releasedEpisodes, totalEpisodes, declaredEpisodes]);

  const selectableEpisodes = useMemo(
    () =>
      new Set(
        displayEpisodes.filter((epNum) => Number.isFinite(epNum) && epNum >= 0),
      ),
    [displayEpisodes],
  );
  const selectableEpisodesRef = useRef(selectableEpisodes);
  selectableEpisodesRef.current = selectableEpisodes;

  const replaceSelectionIfChanged = useCallback(
    (nextEpisodes) => {
      const next = buildSortedUniqueNumbers(nextEpisodes).filter((epNum) =>
        selectableEpisodesRef.current.has(epNum),
      );
      if (areNumberArraysEqual(next, selectedEpisodesRef.current)) return;
      selectedEpisodesRef.current = next;
      onReplaceEpisodeSelection(next);
    },
    [onReplaceEpisodeSelection],
  );

  const stopAutoScroll = useCallback(() => {
    if (!autoScrollFrameRef.current) return;
    cancelAnimationFrame(autoScrollFrameRef.current);
    autoScrollFrameRef.current = null;
  }, []);

  const selectRangeToPoint = useCallback(
    (clientY) => {
      const state = selectionDragRef.current;
      if (!state) return;

      const orderedEpisodes = displayEpisodesRef.current;
      let targetEp = state.lastTargetEp;
      for (const epNum of orderedEpisodes) {
        if (!selectableEpisodesRef.current.has(epNum)) continue;
        const card = cardRefs.current.get(epNum);
        if (!card) continue;
        const rect = card.getBoundingClientRect();
        if (clientY >= rect.top && clientY <= rect.bottom) {
          targetEp = epNum;
          break;
        }
      }

      state.lastTargetEp = targetEp;
      const startIndex = orderedEpisodes.indexOf(state.startEp);
      const endIndex = orderedEpisodes.indexOf(targetEp);
      if (startIndex < 0 || endIndex < 0) return;

      const minIndex = Math.min(startIndex, endIndex);
      const maxIndex = Math.max(startIndex, endIndex);
      const rangeEpisodes = orderedEpisodes
        .slice(minIndex, maxIndex + 1)
        .filter((epNum) => selectableEpisodesRef.current.has(epNum));

      replaceSelectionIfChanged(
        state.shouldSelect
          ? [...state.baseSelection, ...rangeEpisodes]
          : state.baseSelection.filter((epNum) => !rangeEpisodes.includes(epNum)),
      );
    },
    [replaceSelectionIfChanged],
  );

  const runAutoScroll = useCallback(
    (clientY) => {
      const list = listRef.current;
      const state = selectionDragRef.current;
      if (!list || !state?.didDrag) return;

      const getStep = (currentY) => {
        const rect = list.getBoundingClientRect();
        if (currentY < rect.top + AUTO_SCROLL_EDGE_PX) {
          return -Math.ceil(
            ((rect.top + AUTO_SCROLL_EDGE_PX - currentY) / AUTO_SCROLL_EDGE_PX) *
              AUTO_SCROLL_MAX_STEP,
          );
        }
        if (currentY > rect.bottom - AUTO_SCROLL_EDGE_PX) {
          return Math.ceil(
            ((currentY - (rect.bottom - AUTO_SCROLL_EDGE_PX)) / AUTO_SCROLL_EDGE_PX) *
              AUTO_SCROLL_MAX_STEP,
          );
        }
        return 0;
      };

      if (getStep(clientY) === 0) {
        stopAutoScroll();
        return;
      }

      state.autoScrollClientY = clientY;
      if (autoScrollFrameRef.current) return;

      const tick = () => {
        const currentState = selectionDragRef.current;
        if (!currentState?.didDrag) {
          autoScrollFrameRef.current = null;
          return;
        }
        const step = getStep(currentState.autoScrollClientY);
        if (step === 0) {
          autoScrollFrameRef.current = null;
          return;
        }
        list.scrollTop += step;
        selectRangeToPoint(currentState.autoScrollClientY);
        autoScrollFrameRef.current = requestAnimationFrame(tick);
      };

      autoScrollFrameRef.current = requestAnimationFrame(tick);
    },
    [selectRangeToPoint, stopAutoScroll],
  );

  const finishSelectionDrag = useCallback(
    (event) => {
      const state = selectionDragRef.current;
      if (!state || state.pointerId !== event.pointerId) return;
      event.currentTarget.releasePointerCapture?.(event.pointerId);
      stopAutoScroll();
      selectionDragRef.current = null;
      event.preventDefault();
      event.stopPropagation();
      if (state.isSelectionModeMenu) {
        const targetEpisodes = selectedEpisodesRef.current.includes(state.startEp)
          ? selectedEpisodesRef.current
          : [state.startEp];
        handleContextMenu(event, targetEpisodes, { preserveSelection: true });
        return;
      }
      const nextSelection =
        selectedEpisodesRef.current.length > 0 ? selectedEpisodesRef.current : [state.startEp];
      handleContextMenu(event, nextSelection);
    },
    [handleContextMenu, stopAutoScroll],
  );

  const handleEpisodePointerDown = useCallback(
    (event, epNum) => {
      if (event.pointerType !== 'mouse') return;

      if (event.button === LEFT_MOUSE_BUTTON) {
        if (selectionMode) {
          return;
        }
        if (selectedEpisodesRef.current.length > 0) {
          suppressLeftClickRef.current = true;
          selectedEpisodesRef.current = [];
          onClearEpisodeSelection();
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }

      if (event.button !== RIGHT_MOUSE_BUTTON) return;
      if (event.target instanceof Element && event.target.closest('button')) return;

      if (!canManageFiles || !selectableEpisodesRef.current.has(epNum)) return;

      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture?.(event.pointerId);

      if (selectionMode) {
        selectionDragRef.current = {
          pointerId: event.pointerId,
          captureNode: event.currentTarget,
          startEp: epNum,
          isSelectionModeMenu: true,
        };
        return;
      }

      const baseSelection = [];
      replaceSelectionIfChanged([epNum]);

      selectionDragRef.current = {
        pointerId: event.pointerId,
        captureNode: event.currentTarget,
        startX: event.clientX,
        startY: event.clientY,
        startEp: epNum,
        lastTargetEp: epNum,
        shouldSelect: true,
        baseSelection,
        didDrag: false,
        autoScrollClientY: event.clientY,
      };
    },
    [
      canManageFiles,
      onClearEpisodeSelection,
      replaceSelectionIfChanged,
      selectionMode,
    ],
  );

  const handleEpisodePointerMove = useCallback(
    (event) => {
      const state = selectionDragRef.current;
      if (!state || state.pointerId !== event.pointerId) return;
      if (state.isSelectionModeMenu) return;
      if ((event.buttons & RIGHT_MOUSE_BUTTON_MASK) !== RIGHT_MOUSE_BUTTON_MASK) {
        finishSelectionDrag(event);
        return;
      }

      const deltaX = event.clientX - state.startX;
      const deltaY = event.clientY - state.startY;
      if (!state.didDrag && Math.hypot(deltaX, deltaY) < SELECT_DRAG_THRESHOLD) return;

      state.didDrag = true;
      event.preventDefault();
      event.stopPropagation();
      selectRangeToPoint(event.clientY);
      runAutoScroll(event.clientY);
    },
    [finishSelectionDrag, runAutoScroll, selectRangeToPoint],
  );

  const handleEpisodeClick = useCallback(
    (event, epNum, filePath, isPlayable) => {
      if (suppressLeftClickRef.current) {
        suppressLeftClickRef.current = false;
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      if (isPlayable) {
        if (localFiles !== null) {
          if (!playbackDisabled) handlePlayLocalFile?.(epNum, filePath);
          return;
        }
        handlePlayEpisode(epNum, filePath);
      }
    },
    [handlePlayEpisode, handlePlayLocalFile, localFiles, playbackDisabled],
  );

  const localEntries = useMemo(() => {
    if (localFiles === null) return [];
    return localFiles.map((file, index) => {
      let episodeNumber = null;
      if (file?.episodeNumber === undefined) {
        episodeNumber = extractEpisodeNumber(file?.name, folderName ? [folderName] : []);
      } else if (file?.episodeNumber !== null && file?.episodeNumber !== '') {
        const explicitNumber = Number(file.episodeNumber);
        episodeNumber = Number.isFinite(explicitNumber) ? explicitNumber : null;
      }
      return { file, index, episodeNumber };
    }).sort((first, second) => {
      if (first.episodeNumber !== null && second.episodeNumber !== null && first.episodeNumber !== second.episodeNumber) {
        return second.episodeNumber - first.episodeNumber;
      }
      if ((first.episodeNumber !== null) !== (second.episodeNumber !== null)) {
        return first.episodeNumber !== null ? -1 : 1;
      }
      return String(first.file?.name || first.file?.path || '').localeCompare(
        String(second.file?.name || second.file?.path || ''), getDateLocale(i18n.language), { numeric: true, sensitivity: 'base' },
      ) || first.index - second.index;
    });
  }, [localFiles, folderName, i18n.language]);
  const renderEntries = useMemo(() => localFiles !== null
    ? localEntries.map(({ file, index, episodeNumber }) => ({
        key: `${file?.path || file?.name || 'archivo'}-${index}`,
        epNum: episodeNumber,
        file,
        isLocal: true,
      }))
    : displayEpisodes.map((epNum) => ({ key: epNum, epNum, isLocal: false })),
  [displayEpisodes, localEntries, localFiles]);

  useEffect(() => {
    const cancelDrag = () => {
      stopAutoScroll();
      const state = selectionDragRef.current;
      if (state?.captureNode?.hasPointerCapture?.(state.pointerId)) {
        state.captureNode.releasePointerCapture(state.pointerId);
      }
      selectionDragRef.current = null;
      suppressLeftClickRef.current = false;
    };
    if (!isActive) cancelDrag();
    return cancelDrag;
  }, [isActive, mainAnime?.malId, mainAnime?.mal_id, stopAutoScroll]);

  useEffect(() => {
    if (selectedEpisodes.length === 0) {
      lastSelectedEpRef.current = null;
    }
  }, [selectedEpisodes.length]);

  useEffect(() => {
    setSelectionMode(false);
    lastSelectedEpRef.current = null;
  }, [mainAnime?.malId, mainAnime?.mal_id, canManageFiles]);

  useEffect(() => {
    if (!selectionMode) return undefined;
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return;
        setSelectionMode(false);
        lastSelectedEpRef.current = null;
        onClearEpisodeSelection();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [selectionMode, onClearEpisodeSelection]);

  displayEpisodesRef.current = displayEpisodes;

  const handleToggleEpisodeSelect = useCallback(
    (epNum, shiftKey = false) => {
      const selectableSet = selectableEpisodesRef.current;
      if (!canManageFiles || !selectableSet.has(epNum)) return;
      const current = selectedEpisodesRef.current;
      const currentDisplay = displayEpisodesRef.current;

      if (shiftKey && lastSelectedEpRef.current !== null && selectableSet.has(lastSelectedEpRef.current)) {
        const startIdx = currentDisplay.indexOf(lastSelectedEpRef.current);
        const endIdx = currentDisplay.indexOf(epNum);
        if (startIdx >= 0 && endIdx >= 0) {
          const minIdx = Math.min(startIdx, endIdx);
          const maxIdx = Math.max(startIdx, endIdx);
          const range = currentDisplay
            .slice(minIdx, maxIdx + 1)
            .filter((item) => selectableSet.has(item));
          replaceSelectionIfChanged([...current, ...range]);
          lastSelectedEpRef.current = epNum;
          return;
        }
      }

      const next = current.includes(epNum)
        ? current.filter((item) => item !== epNum)
        : [...current, epNum];
      replaceSelectionIfChanged(next);
      lastSelectedEpRef.current = epNum;
    },
    [canManageFiles, replaceSelectionIfChanged],
  );

  const canShowBatchToggle = localFiles === null && Boolean(canManageFiles) && displayEpisodes.length > 0;
  const selectableDisplayEpisodes = useMemo(
    () => displayEpisodes.filter((epNum) => selectableEpisodes.has(epNum)),
    [displayEpisodes, selectableEpisodes],
  );
  const watchedEpisodesList = Array.isArray(mainAnime?.watchedEpisodes) ? mainAnime.watchedEpisodes : EMPTY_EPISODES;
  const allSelectedWatched =
    selectedEpisodes.length > 0 &&
    selectedEpisodes.every((epNum) => watchedEpisodesList.includes(epNum));
  const batchMarkWatched = !allSelectedWatched;
  const deletableSet = useMemo(() => new Set(deletableEpisodeNumbers), [deletableEpisodeNumbers]);
  const hasDeletableSelected = selectedEpisodes.some((epNum) => deletableSet.has(epNum));
  const allDisplaySelected =
    selectableDisplayEpisodes.length > 0 &&
    selectableDisplayEpisodes.every((epNum) => selectedEpisodeSet.has(epNum));

  const openTorrents = useCallback((matches, epNum = null) => {
    setTorrentModalItems(matches);
    setTorrentModalEpisode?.(epNum);
    setTorrentModalOpen(true);
  }, [setTorrentModalEpisode, setTorrentModalItems, setTorrentModalOpen]);

  return (
    <section
      className={styles.episodesSection}
      data-selection-mode-zone={selectionMode ? 'true' : undefined}
    >
      <div className={styles.episodesHeaderRow}>
        <div className={styles.episodesHeaderLeft}>
          <h2 className={styles.episodesTitle}>{t('pages.animeDetails.episodes.title')}</h2>
          {canShowBatchToggle && selectionMode && (
            <span className={styles.batchSelectedCount}>
              {t('pages.animeDetails.episodes.selectedCount', { count: selectedEpisodes.length })}
            </span>
          )}
        </div>
        {canShowBatchToggle && (
          <div
            className={styles.episodesHeaderActions}
            role={selectionMode ? 'region' : undefined}
            aria-label={selectionMode ? t('pages.animeDetails.episodes.selectBtn') : undefined}
          >
            {selectionMode && (
              <>
                <button
                  type="button"
                  className={styles.batchActionBtn}
                  onClick={() => {
                    if (allDisplaySelected) {
                      lastSelectedEpRef.current = null;
                      onClearEpisodeSelection();
                    } else {
                      replaceSelectionIfChanged(selectableDisplayEpisodes);
                    }
                  }}
                >
                  {allDisplaySelected
                    ? t('pages.animeDetails.episodes.clearSelection')
                    : t('pages.animeDetails.episodes.selectAll')}
                </button>
                {onBatchToggleWatched && (
                  <button
                    type="button"
                    className={styles.batchActionBtn}
                    disabled={selectedEpisodes.length === 0}
                    onClick={() => {
                      const toggled = selectedEpisodes.filter((epNum) =>
                        batchMarkWatched
                          ? !watchedEpisodesList.includes(epNum)
                          : watchedEpisodesList.includes(epNum),
                      );
                      lastSelectedEpRef.current = null;
                      onBatchToggleWatched(toggled, batchMarkWatched);
                    }}
                  >
                    <CheckIcon size={12} strokeWidth={2.5} />
                    {batchMarkWatched
                      ? t('pages.animeDetails.episodes.markWatchedBatch')
                      : t('pages.animeDetails.episodes.markUnwatchedBatch')}
                  </button>
                )}
                {onBatchDeleteEpisodes && hasDeletableSelected && (
                  <button
                    type="button"
                    className={`${styles.batchActionBtn} ${styles.batchActionBtnDanger}`}
                    onClick={() => onBatchDeleteEpisodes(selectedEpisodes.filter((epNum) => deletableSet.has(epNum)))}
                  >
                    <TrashIcon size={12} />
                    {t('pages.animeDetails.episodes.deleteFilesBatch')}
                  </button>
                )}
              </>
            )}
            <Tooltip content={t('pages.animeDetails.episodes.selectHint')} position="top" align="end">
              <button
                type="button"
                className={styles.batchSelectToggleBtn}
                aria-pressed={selectionMode}
                onClick={() => {
                  if (selectionMode) {
                    setSelectionMode(false);
                    lastSelectedEpRef.current = null;
                    onClearEpisodeSelection();
                  } else {
                    setSelectionMode(true);
                  }
                }}
              >
                {selectionMode
                  ? t('pages.animeDetails.episodes.exitSelectBtn')
                  : t('pages.animeDetails.episodes.selectBtn')}
              </button>
            </Tooltip>
          </div>
        )}
      </div>
      {localFiles === null && airingPresentation.upcoming && displayEpisodes.length === 0 && (
        <p className={styles.episodesEmptyState}>
          {airingPresentation.known && airingPresentation.released === 0
            ? t('pages.animeDetails.episodes.noReleasedYet')
            : t('pages.animeDetails.episodes.noReleasedDataYet')}
        </p>
      )}
      <div ref={listRef} className={styles.episodesList}>
        {localFiles === null && nextEpisodeRow && (
          <EpisodeRow
            key={`upcoming-${nextEpisodeRow.episode}`}
            epNum={nextEpisodeRow.episode}
            contextLabel={formatLocalAiringDate(nextEpisodeRow.airedAt, i18n.language)}
            isInformational
            statusLabel={t('pages.animeDetails.episodes.upcomingBadge')}
            statusType="tagNotAired"
            matches={EMPTY_MATCHES}
            registerCard={registerCard}
          />
        )}
        {renderEntries.map(({ key, epNum, file, isLocal }) => {
          const fileStatus = isLocal
            ? { file, hasFile: !file?.isDownloading }
            : fileStatusByNumber.get(epNum);
          const isWatched = !isLocal && watchedEpisodeSet.has(epNum);
          const isDownloading = Boolean(fileStatus?.file?.isDownloading);
          const isPlayable = isLocal
            ? !isDownloading && Boolean(fileStatus?.file?.path)
            : Boolean(fileStatus?.hasFile);
          let statusLabel = t('pages.animeDetails.episodes.notAiredBadge');
          let statusType = 'tagNotAired';
          if (isLocal) {
            statusLabel = isDownloading
              ? t('pages.animeDetails.episodes.downloadingBadge')
              : t('pages.animeDetails.episodes.localFileBadge');
            statusType = isDownloading ? 'tagDownloading' : 'tagDownloaded';
          } else if (isWatched) {
            statusLabel = t('pages.animeDetails.episodes.watchedBadge');
            statusType = 'tagWatched';
          } else if (isDownloading) {
            statusLabel = t('pages.animeDetails.episodes.downloadingBadge');
            statusType = 'tagDownloading';
          } else if (isPlayable) {
            statusLabel = t('pages.animeDetails.episodes.downloadedBadge');
            statusType = 'tagDownloaded';
          } else if (
            isFinished(animeStatus) ||
            (airingPresentation.known && epNum > 0 && epNum <= airingPresentation.released)
          ) {
            statusLabel = t('pages.animeDetails.episodes.status.tagAired');
            statusType = 'tagAired';
          }
          const availability = isLocal ? null : torrentMatchesByEpisode[epNum];
          const isPlaying = isLocal
            ? Boolean(playingEp?.isLocal && normalizeComparablePath(playingEp.filePath) === normalizeComparablePath(file?.path))
            : playingEp?.isLocal
              ? Boolean(activeLocalPlaybackPath && (episodeFileMap.get(epNum) || []).some((candidate) => normalizeComparablePath(candidate.path) === activeLocalPlaybackPath))
              : String(playingEp?.animeId || '') === String(mainAnime?.malId || mainAnime?.mal_id || '') && playingEp?.epNumber === epNum;
          return (
            <EpisodeRow
              key={key}
              epNum={epNum}
              localFileMode={isLocal}
              hasLocalFile={isLocal || Boolean(fileStatus?.file)}
              fileName={isLocal ? (file?.name || file?.path || t('pages.animeDetails.episodes.localFileBadge')) : fileStatus?.file?.name}
              filePath={isLocal ? file?.path : fileStatus?.file?.path}
              statusLabel={statusLabel}
              statusType={statusType}
              hasFile={fileStatus?.hasFile}
              isPlayable={isPlayable}
              playbackDisabled={isLocal && playbackDisabled}
              isPlaying={isPlaying}
              isSelected={!isLocal && selectedEpisodeSet.has(epNum)}
              canToggleDelete={!isLocal && canManageFiles && selectableEpisodes.has(epNum)}
              selectionMode={!isLocal && selectionMode}
              onToggleSelect={!isLocal ? handleToggleEpisodeSelect : undefined}
              isFinal={!isLocal && finalEpisodes.has(epNum)}
              canRate={!isLocal && Boolean(mainAnime?.malId || mainAnime?.mal_id)}
              ratingScore={!isLocal ? episodeRatings[String(Number(epNum))]?.score : undefined}
              matches={availability?.matches || EMPTY_MATCHES}
              hasPrincipalMatch={availability?.hasPrincipalMatch || false}
              hasFansub={!isLocal && Boolean(preferredFansub)}
              registerCard={isLocal ? NOOP : registerCard}
              onPointerDown={isLocal ? NOOP : handleEpisodePointerDown}
              onPointerMove={isLocal ? NOOP : handleEpisodePointerMove}
              onPointerUp={isLocal ? NOOP : finishSelectionDrag}
              onEpisodeClick={handleEpisodeClick}
              onRateEpisode={isLocal ? undefined : onRateEpisode}
              onOpenTorrents={openTorrents}
              showRating={!isLocal}
              duplicateFiles={!isLocal && (fileStatus?.playableFiles?.length || 0) > 1 ? fileStatus.playableFiles : EMPTY_FILES}
              activeFilePath={isLocal ? null : (isPlaying ? activePlaybackPath : null)}
              canDeleteFiles={!isLocal && canManageFiles}
              onDeleteEpisodeFile={isLocal ? undefined : onDeleteEpisodeFile}
            />
          );
        })}
      </div>
    </section>
  );
}
