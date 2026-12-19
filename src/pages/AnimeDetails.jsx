import { getAliasSyncError } from "../utils/aliasSyncFeedback";
import { getDiskAliases, validateDiskAliases } from "../utils/diskAliases";
import { Component, memo, useEffect, useLayoutEffect, useState, useCallback, useRef, useMemo, useContext } from 'react';
import { useParams, useSearchParams, useNavigate, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import i18n from '../i18n';
import { useStore } from '../hooks/useStore';
import { useDetailsRatingNavigation } from '../hooks/useDetailsRatingNavigation';
import { useLibrary } from '../context/LibraryContext';
import { useAnime } from '../context/AnimeContext';
import { useTorrent } from '../context/TorrentContext';
import { useToast } from '../hooks/useToast';
import TorrentDownloadModal from '../components/ui/TorrentDownloadModal';
import LoadingSpinner from '../components/ui/LoadingSpinner';
import { searchAnime } from '../services/api';
import { findAnimeFolderCandidates, openLibraryFolder } from '../services/fileSystem';
import ConfirmModal from '../components/ui/ConfirmModal';
import TorrentAliasModal from '../components/ui/TorrentAliasModal';
import DiskAliasesModal from '../components/ui/DiskAliasesModal';
import FolderLinkModal from '../components/ui/FolderLinkModal';
import SearchApiModal from '../components/ui/SearchApiModal';
import Tooltip from '../components/ui/Tooltip';
import { getEpisodeTorrentAvailability } from '../utils/torrentAvailability';
import { CheckIcon, TrashIcon } from '../components/icons';
import { usePlayback } from '../hooks/usePlayback';
import { AnimeHeader } from '../components/anime/details/AnimeHeader';
import { AnimeDetailsBackground } from '../components/anime/details/AnimeDetailsBackground';
import { AnimeSidebar } from '../components/anime/details/AnimeSidebar';
import { EpisodeList } from '../components/anime/details/EpisodeList';
import { AnimeInformation } from '../components/anime/details/AnimeInformation';
import { AnimeDetailsTabs } from '../components/anime/details/AnimeDetailsTabs';
import { AnimeFolderNotice } from '../components/anime/details/AnimeFolderNotice';
import { AnimeDetailsBackdropHostContext } from '../components/anime/details/AnimeDetailsBackdropHostContext';
import { METADATA_REFRESH_DAYS, ORPHAN_ANIME_ID } from '../constants';
import { buildStoredAnimeEntry, getPreferredAnimeTitle } from '../utils/animeEntry';
import { useTitleLanguage } from '../hooks/useTitleLanguage';
import {
  getReleasedEpisodeCount,
  isAnimeActivelyAiring,
  isAiringMetadataStale,
  getAnimeTotalEpisodes,
} from '../utils/airingStatus';
import { detectNewEpisodeAirDates } from '../utils/recentEpisodes';
import {
  createAutoCompletedEvent,
  detectAnimeMetadataEvents,
  mergeDetectedInboxEvents,
} from '../utils/activityEvents';
import { buildEpisodeFileMap, buildVisibleEpisodeNumbers } from '../utils/episodeFiles';
import { getDetectedFansubs, isVideoFileName } from '../utils/fileParsing';
import {
  acceptSuggestedFolder,
  rejectSuggestedFolder,
  isAvailableLinkFolder,
  unlinkAnimeFolder,
} from '../utils/linkingState';
import { getAnimeProgressDetails } from '../utils/animeProgress';
import { calculateUserStatus, hasWatchedAllEpisodes } from '../utils/animeStatus';
import { resolveAnimeLibraryNotice, transitionCompletionCleanup } from '../utils/completionCleanup';
import { getEffectiveTorrentSourceFansub, getFansubConfig } from '../utils/torrentConfig';
import { getLinkedFolderMatch, getAvailableLinkedFolderMatch } from '../utils/libraryView';
import { findFolderByIdentity, normalizeFolderIdentity, normalizeLibraryRoot } from '../utils/folderIdentity';
import { extractBaseTitle } from '../utils/titleIdentity';
import { cleanSynopsis } from '../utils/textFormat';
import { isValidPlayerConfig } from '../utils/playerDetection';
import { preloadImageUrl, replaceCachedImageUrl, resolveBannerImage, resolveCoverImage } from '../utils/imageCache';
import { useDeleteEpisodes } from '../hooks/useDeleteEpisodes';
import SeriesRatingPanel from '../components/ratings/SeriesRatingPanel';
import {
  markAllAnimeEpisodesWatched,
  unmarkAllAnimeEpisodesWatched,
  setAnimeUserStatus,
  updateAnimeWatchProgress,
} from '../utils/watchProgress';
import { markTiming } from '../utils/devTiming';
import styles from './AnimeDetails.module.css';

function mergeUpdatedAnimePreservingUserData(prev, id, updated) {
  const current = prev[id];
  if (!current) return prev;
  return {
    ...prev,
    [id]: {
      ...updated,
    },
  };
}

function finishMainTiming(timing, result) {
  if (!import.meta.env.DEV || !timing || timing.mainLogged) return;
  timing.mainLogged = true;
  try {
    const marks = timing.marks;
    const duration = (start, end) => Number.isFinite(marks[start]) && Number.isFinite(marks[end])
      ? marks[end] - marks[start]
      : null;
    console.debug('[AnimeAddTiming]', {
      id: timing.id,
      result,
      durations: {
        queueWait: duration('enqueue', 'taskStart'),
        updater: duration('taskStart', 'updaterEnd'),
        init: duration('initStart', 'initEnd'),
        backupGet: duration('backupGetStart', 'backupGetEnd'),
        nativeSet: duration('nativeSetStart', 'nativeSetEnd'),
        nativeSave: duration('nativeSaveStart', 'nativeSaveEnd'),
        persistenceToCommit: duration('persistenceEnd', 'playStart'),
        snapshot: duration('captureStart', 'captureEnd'),
        waapiPreparation: duration('playStart', 'playEnd'),
        clickToPlay: duration('click', 'playStart'),
      },
    });
  } catch {
    // Los diagnósticos no deben afectar las acciones de biblioteca.
  }
}

function formatRelationType(type) {
  if (!type) return '';
  return i18n.t(`pages.animeDetails.page.relations.${type.toUpperCase()}`, { defaultValue: type });
}

const AIRING_METADATA_REFRESH_MS = 6 * 60 * 60 * 1000;
const NON_SEASON_METADATA_REFRESH_MS = 24 * 60 * 60 * 1000;
const EXTENDED_METADATA_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const EMPTY_EPISODES = [];

class ModeTransitionBoundary extends Component {
  getSnapshotBeforeUpdate(prevProps) {
    if (prevProps.ready && this.props.ready && prevProps.identity === this.props.identity &&
      prevProps.tracked !== this.props.tracked) {
      return this.props.capture();
    }
    return null;
  }

  componentDidUpdate(prevProps, prevState, snapshot) {
    if (snapshot !== null) this.props.play(snapshot);
  }

  render() {
    return this.props.children;
  }
}

function buildSuggestedLinkLabel(folder) {
  if (!folder) return '';
  return folder.folderName || '';
}

function buildFolderApiSearchQuery(value) {
  return extractBaseTitle(value || '')
    .replace(/^[-\s]+|[-\s]+$/g, '')
    .trim();
}

function snapshotPublicMetadata(source, animeId) {
  const fields = [
    'anilistId', 'title', 'title_english', 'title_japanese', 'titles', 'synonyms', 'images',
    'coverImage', 'bannerImage', 'synopsis', 'type', 'format', 'year', 'season', 'status',
    'episodes', 'totalEpisodes', 'episodeDuration', 'episodeList', 'duration', 'genres',
    'demographics', 'studios', 'source', 'score', 'rank', 'popularity', 'rating', 'members',
    'favorites', 'isAdult', 'airedDate', 'aired', 'startDate', 'endDate', 'nextAiringEpisode',
    'airingSchedule', 'color', 'characters', 'staff', 'relations', 'lastMetadataFetch',
    'lastExtendedFetch',
  ];
  const snapshot = {};
  for (const field of fields) {
    if (Object.hasOwn(source || {}, field)) snapshot[field] = source[field];
  }
  snapshot.malId = animeId;
  snapshot.mal_id = animeId;
  return snapshot;
}

/**
 * Consolida metadatos refrescados preservando imágenes/campos existentes e invalidando
 * en caché RAM las URLs de portada o banner cuando cambian en el nuevo fetch.
 */
function buildRefreshedMetadataPatch(stored, safeApiData) {
  const nextData = {
    ...safeApiData,
    coverImage: resolveCoverImage(safeApiData) || stored?.coverImage || '',
    bannerImage: resolveBannerImage(safeApiData) || stored?.bannerImage || null,
    characters: safeApiData.characters || stored?.characters || null,
    staff: safeApiData.staff || stored?.staff || null,
    color: safeApiData.color || stored?.color || null,
  };
  if (stored?.bannerImage !== nextData.bannerImage) {
    replaceCachedImageUrl(stored?.bannerImage, nextData.bannerImage, { persistent: true });
  }
  if (stored?.coverImage !== nextData.coverImage) {
    replaceCachedImageUrl(stored?.coverImage, nextData.coverImage, { persistent: true });
  }
  return nextData;
}

function getFolderDetectedDate(inboxItems = [], folderName) {
  for (const item of inboxItems) {
    if (item?.type !== 'unlinked_media') continue;
    const matchesFolder = item.meta?.folderKey === folderName || (!item.meta?.folderKey && item.title === folderName);
    if (!matchesFolder || !item.createdAt) continue;
    const date = new Date(item.createdAt);
    if (Number.isFinite(date.getTime())) return date;
  }
  return null;
}

const RelatedAnimeSection = memo(function RelatedAnimeSection({ relations, myAnimes, onNavigate }) {
  const { t } = useTranslation();
  const titleLanguage = useTitleLanguage();
  const libraryLookup = useMemo(() => {
    const map = new Map();
    for (const entry of Object.values(myAnimes || {})) {
      if (!entry) continue;
      if (entry.malId) map.set(String(entry.malId), entry);
      if (entry.mal_id) map.set(String(entry.mal_id), entry);
      if (entry.anilistId) map.set(`anilist:${entry.anilistId}`, entry);
    }
    return map;
  }, [myAnimes]);

  if (!relations?.length) return null;

  return (
    <div className={styles.relationsSection}>
      <div className={styles.relationsHeader}>
        <div className={styles.relationsHeadingGroup}>
          <span className={styles.sectionKicker}>{t('pages.animeDetails.page.continuityKicker')}</span>
          <h2 className={styles.relationsTitle}>{t('pages.animeDetails.page.relatedSeries')}</h2>
        </div>
        <span className={styles.sectionCountPill}>{relations.length}</span>
      </div>
      <div className={styles.relatedGrid}>
        {relations.map((rel, idx) => {
          const relId = rel.malId || rel.mal_id || rel.anilistId;
          const inLibraryEntry =
            (relId ? libraryLookup.get(String(relId)) : null) ||
            (rel.anilistId ? libraryLookup.get(`anilist:${rel.anilistId}`) : null);
          const relTitle = getPreferredAnimeTitle(
            inLibraryEntry ? { ...rel, ...inLibraryEntry } : rel,
            titleLanguage,
            rel.title || t('pages.animeDetails.untitled'),
          );
          const relationLabel = formatRelationType(rel.relationType);
          const relStatus = inLibraryEntry ? calculateUserStatus(inLibraryEntry) : null;
          const relStatusLabel = relStatus
            ? t(`pages.libraryCard.userStatus.${relStatus}`, { defaultValue: relStatus })
            : null;

          return (
            <div
              key={relId || `rel-${idx}`}
              className={styles.relatedCard}
              data-in-library={inLibraryEntry ? 'true' : undefined}
              onClick={() => onNavigate(relId)}
              onPointerEnter={() => preloadImageUrl(rel.bannerImage, { persistent: false })}
              onFocus={() => preloadImageUrl(rel.bannerImage, { persistent: false })}
              role="button"
              tabIndex={0}
              aria-label={t('pages.animeDetails.page.relationOpenAria', {
                title: relTitle,
                relation: relationLabel || t('pages.animeDetails.page.relatedFallback'),
              })}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onNavigate(relId);
                }
              }}
            >
              <div className={styles.relatedPosterWrap}>
                {rel.coverImage ? (
                  <img
                    src={rel.coverImage}
                    alt=""
                    className={styles.relatedPoster}
                    draggable={false}
                    loading="lazy"
                    fetchPriority="low"
                    decoding="async"
                  />
                ) : (
                  <div className={styles.relatedPosterFallback} aria-hidden="true" />
                )}
              </div>
              <div className={styles.relatedBody}>
                <Tooltip content={relTitle} onlyWhenTruncated className={styles.relatedNameTooltip}>
                  <span className={styles.relatedName}>{relTitle}</span>
                </Tooltip>
                {(relationLabel || relStatusLabel) && (
                  <div className={styles.relatedMetaRow}>
                    {relationLabel && (
                      <span className={styles.relatedTag} data-rel={relationLabel}>
                        {relationLabel}
                      </span>
                    )}
                    {relStatusLabel && (
                      <span className={styles.relatedLibraryBadge} data-status={relStatus}>
                        {t('pages.animeDetails.page.relationInLibraryBadge', { status: relStatusLabel })}
                      </span>
                    )}
                  </div>
                )}
              </div>
              <span className={styles.relatedArrow} aria-hidden="true">›</span>
            </div>
          );
        })}
      </div>
    </div>
  );
});

function AnimeDetailsContent() {
  const { id } = useParams();
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const backdropHost = useContext(AnimeDetailsBackdropHostContext);
  const hasBackdropHost = Boolean(backdropHost);
  const folderName = searchParams.get('folder');
  const routeGroupId = searchParams.get('groupId');
  const shouldResolveFolder = searchParams.get('resolve') === '1';
  const ratingEpisodeParam = searchParams.get('episode') || searchParams.get('rate');
  const requestedRatingEpisode = Number(ratingEpisodeParam);
  const hasRequestedRatingEpisode =
    ratingEpisodeParam !== null && ratingEpisodeParam.trim() !== '' &&
    Number.isFinite(requestedRatingEpisode) && requestedRatingEpisode >= 0;
  const isRatingRoute = location.pathname.endsWith('/ratings');
  const navigate = useNavigate();

  const isMountedRef = useRef(true);
  const isNavigatingRelationRef = useRef(false);
  const removeLockRef = useRef(null);
  const removeRequestRef = useRef(0);
  const locationRef = useRef(location);
  locationRef.current = location;
  const mainContentRef = useRef(null);
  const cleanupDismissRef = useRef(null);
  const cleanupLockRef = useRef(false);
  const [isDismissingCleanup, setIsDismissingCleanup] = useState(false);
  const modeIntentRef = useRef(null);
  const modeObservationRef = useRef(null);
  const modeAnimationsRef = useRef(new Map());
  const modeSnapshotHostsRef = useRef(new Set());
  const modeSnapshotListenersRef = useRef(false);
  const reducedMotionRef = useRef(false);
  const followFocusRef = useRef(null);
  const apiSearchRequestRef = useRef(0);
  const apiSearchLockRef = useRef(false);
  const apiLinkLockRef = useRef(false);
  const unlinkLockRef = useRef(false);
  const [isUnlinking, setIsUnlinking] = useState(false);
  const identifyTriggerRef = useRef(null);
  const pendingLinkAndAddRef = useRef(null);
  const localLaunchLockRef = useRef(false);
  const addLockRef = useRef(false);
  const linkLockRef = useRef(false);
  const linkDecisionRef = useRef(null);
  const manualLinkScopeRef = useRef(null);
  const autoSyncObservationRef = useRef({ identity: null });
  const routeRef = useRef('');
  const addRequestRef = useRef(0);
  const addTimingSequenceRef = useRef(0);
  const linkRequestRef = useRef(0);
  const recheckLockRef = useRef(false);
  const recheckButtonRef = useRef(null);
  const recheckRootRef = useRef({ root: null, revision: 0 });
  const availabilityRef = useRef('unknown');
  const routeKey = `${id}|${folderName || ''}|${routeGroupId || ''}`;
  routeRef.current = routeKey;
  const contextMenuRef = useRef(null);

  const cancelModeAnimations = useCallback(() => {
    for (const [target, animation] of modeAnimationsRef.current) {
      animation.onfinish = null;
      animation.oncancel = null;
      try {
        animation.cancel();
      } catch {
        // La limpieza visual no debe afectar a las acciones de biblioteca.
      }
      modeAnimationsRef.current.delete(target);
    }
    for (const host of modeSnapshotHostsRef.current) host.remove();
    modeSnapshotHostsRef.current.clear();
    if (modeSnapshotListenersRef.current) {
      window.removeEventListener('scroll', cancelModeAnimations, true);
      window.removeEventListener('resize', cancelModeAnimations);
      modeSnapshotListenersRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    reducedMotionRef.current = media.matches;
    const handleChange = (event) => {
      reducedMotionRef.current = event.matches;
      if (event.matches) cancelModeAnimations();
    };
    media.addEventListener?.('change', handleChange);
    if (!media.addEventListener) media.addListener?.(handleChange);
    return () => {
      media.removeEventListener?.('change', handleChange);
      if (!media.removeEventListener) media.removeListener?.(handleChange);
    };
  }, [cancelModeAnimations]);

  useEffect(() => () => {
    cancelModeAnimations();
    modeIntentRef.current = null;
    followFocusRef.current = null;
    pendingLinkAndAddRef.current = null;
  }, [cancelModeAnimations]);

  useEffect(() => {
    isMountedRef.current = true;
    isNavigatingRelationRef.current = false;
    return () => {
      isMountedRef.current = false;
    };
  }, [id]);

  useEffect(() => {
    apiSearchRequestRef.current += 1;
    addRequestRef.current += 1;
    removeRequestRef.current += 1;
    linkRequestRef.current += 1;
    addLockRef.current = null;
    removeLockRef.current = null;
    modeIntentRef.current = null;
    followFocusRef.current = null;
    linkLockRef.current = null;
    pendingLinkAndAddRef.current = null;
    setConfirmModal((current) => current?.isLinkAndAdd ? null : current);
    setPendingSuggestion(null);
    setShowLinkFolderModal(false);
    setSuggestedChoices(null);
    setIsAdding(false);
    setIsRemoving(false);
    setIsLinkingFolder(false);
    apiSearchLockRef.current = false;
    manualLinkScopeRef.current = null;
    setIsSearchingApi(false);
  }, [id, folderName, routeGroupId]);

  const { data, setMyAnimes, setSettings, setInboxItems, libraryScopeReady, loading: storeLoading } = useStore();
  const { getAnimeById, getFreshAnimeById, refreshAnimeById, loading: animeLoading } = useAnime();
  const { performSync, performAutomaticSync = performSync, syncLibraryDetailed, syncLibrarySettled, recheckLibraryDetailed, localFilesIndex, syncing: isSyncingLocalFiles, scanError: localFilesScanError, libraryAvailability } = useLibrary();
  availabilityRef.current = { availability: libraryAvailability, root: normalizeLibraryRoot(data.folderPath) };
  const linkAddRootRef = useRef(availabilityRef.current.root);
  if (recheckRootRef.current.root !== availabilityRef.current.root) recheckRootRef.current = { root: availabilityRef.current.root, revision: recheckRootRef.current.revision + 1 };
  const isLibraryAvailable = useCallback((root) => availabilityRef.current.availability === 'available' && availabilityRef.current.root === normalizeLibraryRoot(root), []);
  const {
    principalFansub,
    getItemsForAnime,
    getItemsForFansub,
    ensureFresh: ensureTorrentsFresh,
    refresh: refreshTorrents,
    isLoading: torrentsLoading,
    lastFetch: torrentsLastFetch,
  } = useTorrent();

  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, [id]);

  const [anime, setAnime] = useState(null);
  const [loadingDetails, setLoadingDetails] = useState(false);
  const [confirmModal, setConfirmModal] = useState(null);
  const [showLinkFolderModal, setShowLinkFolderModal] = useState(false);
  const [showAliasModal, setShowAliasModal] = useState(false);
  const [showDiskAliasesModal, setShowDiskAliasesModal] = useState(false);
  const [folderSearch, setFolderSearch] = useState('');
  const [contextMenu, setContextMenu] = useState(null);
  useLayoutEffect(() => {
    if (!contextMenu || !contextMenuRef.current) return;
    contextMenuRef.current.style.setProperty('--context-menu-x', `${contextMenu.x}px`);
    contextMenuRef.current.style.setProperty('--context-menu-y', `${contextMenu.y}px`);
  }, [contextMenu]);
  const [showSearchApiModal, setShowSearchApiModal] = useState(false);
  const [apiSearchQuery, setApiSearchQuery] = useState('');
  const [apiSearchResults, setApiSearchResults] = useState([]);
  const [isSearchingApi, setIsSearchingApi] = useState(false);
  const [isLinkingApi, setIsLinkingApi] = useState(false);
  const [localLaunchingPath, setLocalLaunchingPath] = useState(null);
  const [torrentModalOpen, setTorrentModalOpen] = useState(false);
  const [torrentModalItems, setTorrentModalItems] = useState([]);
  const [torrentModalEpisode, setTorrentModalEpisode] = useState(null);
  const [selectedDeleteEpisodes, setSelectedDeleteEpisodes] = useState([]);
  const [isRefreshingMetadata, setIsRefreshingMetadata] = useState(false);
  const [isAdding, setIsAdding] = useState(false);
  const [isRemoving, setIsRemoving] = useState(false);
  const [isLinkingFolder, setIsLinkingFolder] = useState(false);
  const [isRechecking, setIsRechecking] = useState(false);
  const [showRecheckProgress, setShowRecheckProgress] = useState(false);
  useEffect(() => {
    const nextRoot = normalizeLibraryRoot(data.folderPath);
    if (linkAddRootRef.current === nextRoot) return;
    linkAddRootRef.current = nextRoot;
    const pending = pendingLinkAndAddRef.current;
    const manualScope = manualLinkScopeRef.current;
    if (!pending && !manualScope) return;
    linkRequestRef.current += 1;
    if (pending) {
      pendingLinkAndAddRef.current = null;
      if (pending.addLock && addLockRef.current === pending.addLock) {
        addLockRef.current = null;
        setIsAdding(false);
      }
      if (pending.linkLock && linkLockRef.current === pending.linkLock) {
        linkLockRef.current = null;
        setIsLinkingFolder(false);
      }
    }
    if (manualScope) {
      manualLinkScopeRef.current = null;
      linkDecisionRef.current = null;
      if (manualScope.lock && linkLockRef.current === manualScope.lock) {
        linkLockRef.current = null;
        setIsLinkingFolder(false);
      }
    }
    setConfirmModal((current) => current?.isLinkAndAdd ? null : current);
    setShowLinkFolderModal(false);
    setPendingSuggestion(null);
    setSuggestedChoices(null);
    setFolderSearch('');
  }, [data.folderPath]);

  useEffect(() => {
    recheckLockRef.current = null;
    setIsRechecking(false);
    setShowRecheckProgress(false);
  }, [data.folderPath]);
  const [pendingSuggestion, setPendingSuggestion] = useState(null);
  const [suggestedChoices, setSuggestedChoices] = useState(null);

  const { showToast } = useToast();
  const { t } = useTranslation();
  const titleLanguage = useTitleLanguage();
  const { playingEp, playEpisode, syncSessionBatch } = usePlayback();

  const animeId = useMemo(() => {
    if (id === ORPHAN_ANIME_ID || id === 'null' || id === 'undefined') return null;
    return id || anime?.malId || anime?.mal_id || null;
  }, [id, anime]);
  const isLocalFolder = Boolean(!animeId && folderName);

  const captureTrackedLinkScope = useCallback(() => {
    if (!animeId) return null;
    if (!libraryScopeReady || availabilityRef.current.availability === 'unknown') {
      manualLinkScopeRef.current = null;
      linkDecisionRef.current = null;
      linkRequestRef.current += 1;
      showToast(t('pages.animeDetails.page.libraryPreparing'), 'info');
      return null;
    }
    if (availabilityRef.current.availability !== 'available' || !availabilityRef.current.root) {
      manualLinkScopeRef.current = null;
      linkDecisionRef.current = null;
      linkRequestRef.current += 1;
      showToast(t('pages.animeDetails.page.libraryAccessWarn'), 'warn');
      return null;
    }
    const scope = {
      root: availabilityRef.current.root,
      revision: recheckRootRef.current.revision,
      lock: null,
    };
    manualLinkScopeRef.current = scope;
    linkDecisionRef.current = data.myAnimes[animeId];
    linkRequestRef.current += 1;
    return scope;
  }, [animeId, data.myAnimes, libraryScopeReady, showToast, t]);

  const [navigationTarget, setNavigationTarget] = useState(null);

  const [activeTab, setActiveTab] = useState(() => {
    return isRatingRoute || hasRequestedRatingEpisode ? 'ratings' : 'episodes';
  });
  const [episodeToRate, setEpisodeToRate] = useState(() => {
    return hasRequestedRatingEpisode
      ? { episode: requestedRatingEpisode, token: Date.now() }
      : null;
  });

  useEffect(() => {
    if (isRatingRoute || hasRequestedRatingEpisode) {
      setActiveTab('ratings');
      if (hasRequestedRatingEpisode) {
        setEpisodeToRate((prev) => {
          if (prev?.episode === requestedRatingEpisode) return prev;
          return { episode: requestedRatingEpisode, token: Date.now() };
        });
      }
    }
  }, [animeId, isRatingRoute, hasRequestedRatingEpisode, requestedRatingEpisode]);

  const { handleRateEpisode, handleTabChange } = useDetailsRatingNavigation({
    animeId, activeTab, isRatingRoute, setActiveTab, setEpisodeToRate,
  });

  const handleNavigateRelation = useCallback(
    (relId) => {
      if (!relId || isNavigatingRelationRef.current) return;
      const targetIdStr = String(relId);
      const currentIdStr = String(animeId);

      if (targetIdStr === currentIdStr) return;

      isNavigatingRelationRef.current = true;
      setTimeout(() => {
        isNavigatingRelationRef.current = false;
      }, 600);

      const currentTrail = Array.isArray(location.state?.animeTrail)
        ? location.state.animeTrail
        : [currentIdStr];

      const existingIndex = currentTrail.lastIndexOf(targetIdStr);
      if (existingIndex >= 0) {
        // El anime objetivo ya está en nuestro rastro previo (ej: precuela/secuela ya visitada).
        // En lugar de apilar un duplicado cíclico (A -> B -> A), retrocedemos en el historial
        // la cantidad exacta de pasos (delta) hasta esa entrada existente.
        const delta = existingIndex - (currentTrail.length - 1);
        if (delta < 0) {
          navigate(delta);
          return;
        }
      }

      navigate(`/anime/${targetIdStr}`, {
        state: {
          animeTrail: [...currentTrail, targetIdStr],
        },
      });
    },
    [animeId, location.state?.animeTrail, navigate],
  );

  const storedAnime = data.myAnimes[animeId];
  const contextAnime = animeId ? getAnimeById(animeId) : null;
  const matchingAnime = useMemo(() => {
    if (!anime || !animeId) return null;
    const candidateIds = [anime.malId, anime.mal_id, anime.anilistId]
      .filter((val) => val != null)
      .map(String);
    if (candidateIds.length === 0) return anime;
    return candidateIds.includes(String(animeId)) ? anime : null;
  }, [anime, animeId]);

  const mainAnime = useMemo(() => {
    if (!animeId) {
      if (anime)
        return { ...anime, malId: null, isInLibrary: false, watchedEpisodes: EMPTY_EPISODES };
      if (folderName) {
        return {
          title: folderName,
          isUnknown: true,
          episodeList: [],
          isInLibrary: false,
          watchedEpisodes: EMPTY_EPISODES,
        };
      }
      return null;
    }

    const consolidateExtended = (source) => {
      const preferLocal =
        new Date(matchingAnime?.lastExtendedFetch || 0).getTime() >
        new Date(source?.lastExtendedFetch || 0).getTime();
      const primary = preferLocal ? matchingAnime : source;
      const fallback = preferLocal ? source : matchingAnime;
      return {
        characters: Array.isArray(primary?.characters) ? primary.characters : fallback?.characters,
        staff: Array.isArray(primary?.staff) ? primary.staff : fallback?.staff,
        color: source?.color || matchingAnime?.color,
        bannerImage: primary?.bannerImage ?? fallback?.bannerImage ?? null,
        coverImage: primary?.coverImage ?? fallback?.coverImage ?? null,
        lastExtendedFetch: primary?.lastExtendedFetch || fallback?.lastExtendedFetch || null,
      };
    };

    if (storedAnime) {
      return {
        ...(matchingAnime || {}),
        ...storedAnime,
        ...consolidateExtended(storedAnime),
        malId: animeId,
        isInLibrary: true,
        watchedEpisodes: storedAnime.watchedEpisodes || EMPTY_EPISODES,
      };
    }

    if (contextAnime) {
      return {
        ...(matchingAnime || {}),
        ...contextAnime,
        ...consolidateExtended(contextAnime),
        malId: animeId,
        isInLibrary: false,
        watchedEpisodes: EMPTY_EPISODES,
      };
    }

    return matchingAnime
      ? { ...matchingAnime, malId: animeId, isInLibrary: false, watchedEpisodes: EMPTY_EPISODES }
      : null;
  }, [animeId, storedAnime, contextAnime, anime, matchingAnime, folderName]);

  const handleChangeStatus = useCallback(
    async (newStatus) => {
      if (!mainAnime || !animeId) return;

      if (newStatus === 'COMPLETED') {
        if (isAnimeActivelyAiring(mainAnime)) return;
        const updated = {
          ...setAnimeUserStatus(mainAnime, 'COMPLETED'),
          pendingCompletionIntent: false,
          lastUpdated: new Date().toISOString(),
        };

        await setMyAnimes((prev) => mergeUpdatedAnimePreservingUserData(prev, animeId, updated));
        if (!isMountedRef.current) return;
        setAnime(updated);
        showToast(t('pages.animeDetails.page.markedCompleted'), 'success');
        return;
      }

      const updated = setAnimeUserStatus(mainAnime, newStatus);
      await setMyAnimes((prev) => mergeUpdatedAnimePreservingUserData(prev, animeId, updated));
      if (newStatus === 'DROPPED' && typeof setSettings === 'function') {
        const key = String(animeId);
        try {
          await setSettings((prev) => {
            const currentMap = prev?.airingReminders;
            if (!currentMap?.[key]?.enabled) return prev;
            return {
              ...prev,
              airingReminders: {
                ...currentMap,
                [key]: {
                  ...currentMap[key],
                  enabled: false,
                },
              },
            };
          });
        } catch (error) {
          console.warn('[AnimeDetails] Error desactivando recordatorio al abandonar:', error);
        }
      }
      if (!isMountedRef.current) return;
      setAnime(updated);
    },
    [animeId, mainAnime, setMyAnimes, setSettings, showToast, t],
  );

  const handleToggleAllWatched = useCallback(
    async (shouldMarkWatched = true) => {
      if (!mainAnime || !animeId) return;
      const updated = shouldMarkWatched
        ? markAllAnimeEpisodesWatched(mainAnime)
        : unmarkAllAnimeEpisodesWatched(mainAnime);
      await setMyAnimes((prev) => mergeUpdatedAnimePreservingUserData(prev, animeId, updated));
      setAnime(updated);
      if (shouldMarkWatched && isAnimeActivelyAiring(mainAnime)) {
        showToast(t('pages.animeDetails.page.onlyReleasedMarked'), 'warn');
      } else {
        showToast(
          shouldMarkWatched
            ? t('pages.animeDetails.page.allMarkedWatched')
            : t('pages.animeDetails.page.allMarkedUnwatched'),
          'success',
        );
      }
    },
    [animeId, mainAnime, setMyAnimes, showToast, t],
  );

  const showInfoModal = useCallback((title, message) => {
    setConfirmModal({
      title,
      message,
      variant: 'primary',
      confirmLabel: t('pages.animeDetails.page.understood'),
      hideCancel: true,
      onConfirm: () => setConfirmModal(null),
      onCancel: () => setConfirmModal(null),
    });
  }, [t]);

  const linkedFolder = useMemo(() => {
    if (!mainAnime) return null;

    if (isLocalFolder && libraryAvailability === 'available') {
      const explicitFolder = findFolderByIdentity(data?.localFiles, routeGroupId || folderName)?.[1];
      if (explicitFolder) return explicitFolder;
    }

    return getLinkedFolderMatch(mainAnime, data?.localFiles, localFilesIndex);
  }, [mainAnime, data?.localFiles, folderName, routeGroupId, localFilesIndex, isLocalFolder, libraryAvailability]);

  const localFolderChoices = useMemo(() => {
    if (!isLocalFolder || routeGroupId || libraryAvailability !== 'available') return [];
    return Object.values(data.localFiles || {}).filter(folder => !folder.isTracking && !folder.isMissing && !folder.isAmbiguous &&
      (folder.isRootFile === true || folder.isRootFile === false) &&
      normalizeFolderIdentity(folder.folderName) === normalizeFolderIdentity(folderName));
  }, [isLocalFolder, routeGroupId, libraryAvailability, data.localFiles, folderName]);

  const detectedFolder = useMemo(() => {
    if (libraryAvailability !== 'available' || !mainAnime || mainAnime.autoLinkDisabled || mainAnime.isInLibrary) return null;
    return findAnimeFolderCandidates(mainAnime, data?.localFiles || {}, { onlyWithFiles: true })[0]?.[1] || null;
  }, [mainAnime, data?.localFiles, libraryAvailability]);
  const hasDetectedLocalFiles = Boolean(detectedFolder?.files?.length);

  const availableFolder = isLocalFolder
    ? (libraryAvailability === 'available' && !linkedFolder?.isMissing && !linkedFolder?.isAmbiguous ? linkedFolder : null)
    : getAvailableLinkedFolderMatch(mainAnime, data?.localFiles, localFilesIndex, { libraryAvailability });
  const animeFilesData = useMemo(
    () => ({ ...(availableFolder || {}), files: Array.isArray(availableFolder?.files) ? availableFolder.files : [] }),
    [availableFolder],
  );
  const hasLocalFiles = useMemo(
    () =>
      Boolean(
        (animeFilesData?.files && animeFilesData.files.length > 0) ||
        (availableFolder?.files && availableFolder.files.length > 0),
      ),
    [animeFilesData.files, availableFolder?.files],
  );
  const localMetadata = useMemo(() => {
    if (!isLocalFolder) return [];
    const fansubs = getDetectedFansubs(animeFilesData.files, availableFolder?.folderName || folderName);
    const metadata = [{
      label: fansubs.length === 1 ? t('pages.animeDetails.page.fansubDetected') : fansubs.length > 1 ? t('pages.animeDetails.page.fansubsDetected') : t('pages.animeDetails.page.fansubLabel'),
      value: fansubs.length ? fansubs.join(', ') : t('pages.animeDetails.page.notDetected'),
    }];
    const detectedDate = getFolderDetectedDate(data.inboxItems, folderName);
    if (detectedDate) {
      metadata.push({
        label: t('pages.animeDetails.page.detectedInZoku'),
        value: new Intl.DateTimeFormat(i18n.language === 'en' ? 'en-US' : 'es-AR', { dateStyle: 'medium' }).format(detectedDate),
      });
    }
    if (linkedFolder?.physicalPath) {
      metadata.push({ label: t('pages.animeDetails.page.locationLabel'), value: linkedFolder.physicalPath });
    }
    return metadata;
  }, [isLocalFolder, animeFilesData.files, availableFolder?.folderName, data.inboxItems, folderName, linkedFolder?.physicalPath, t]);
  const hasValidLocalPlayer = isValidPlayerConfig(data.settings?.playerConfig);
  const effectiveTorrentFansub = getEffectiveTorrentSourceFansub(mainAnime, principalFansub);
  const hasMainAnime = Boolean(mainAnime);
  const torrentData = useMemo(
    () =>
      hasMainAnime
        ? getItemsForAnime({ torrentSourceFansub: effectiveTorrentFansub })
        : EMPTY_EPISODES,
    // Cache-buster intencional: los feeds viven en feedsRef (identidad
    // estable); la dep fuerza el recálculo cuando el contexto refresca.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [getItemsForAnime, hasMainAnime, effectiveTorrentFansub, torrentsLastFetch],
  );

  useEffect(() => {
    if (!mainAnime) return;
    ensureTorrentsFresh?.();
  }, [mainAnime, ensureTorrentsFresh]);

  // Refrescar los feeds de torrent solo cuando cambia realmente el fansub del mismo anime,
  // evitando recargas forzadas innecesarias en cada montaje o carga asíncrona inicial.
  const prevTorrentFansubRef = useRef({
    animeId,
    initialized: Boolean(mainAnime),
    fansub: mainAnime?.torrentSourceFansub,
  });
  useEffect(() => {
    if (!mainAnime) {
      prevTorrentFansubRef.current = {
        animeId,
        initialized: false,
        fansub: undefined,
      };
      return;
    }
    const prev = prevTorrentFansubRef.current;
    const nextFansub = mainAnime.torrentSourceFansub;
    prevTorrentFansubRef.current = { animeId, initialized: true, fansub: nextFansub };
    if (!prev.initialized || prev.animeId !== animeId || prev.fansub === nextFansub) return;
    if (!refreshTorrents || torrentsLoading) return;
    refreshTorrents();
    // Intencional: solo queremos reaccionar al cambio real de fansub del anime activo, no a refreshTorrents
    // ni torrentsLoading, porque incluir esas deps causaría re-ejecuciones no deseadas
    // (cambiarian en cada fetch) o loops infinitos (refreshTorrents cambia al llamarse).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [animeId, mainAnime, mainAnime?.torrentSourceFansub]);

  const candidateFolders = useMemo(() => {
    if (libraryAvailability !== 'available' || !mainAnime?.malId || !mainAnime?.isInLibrary || mainAnime?.autoLinkDisabled || mainAnime?.folderName || hasLocalFiles)
      return [];

    return findAnimeFolderCandidates(mainAnime, data?.localFiles || {}, { onlyWithFiles: true })
      .filter(
        ([, folder]) => mainAnime?.rejectedSuggestion?.groupId ? mainAnime.rejectedSuggestion.groupId !== folder.groupId :
          normalizeFolderIdentity(mainAnime?.rejectedSuggestion?.folderName) !== normalizeFolderIdentity(folder.folderName),
      )
      .map(([key, folder]) => ({ key, ...folder }));
  }, [mainAnime, data?.localFiles, hasLocalFiles, libraryAvailability]);

  const suggestedFolder = useMemo(() => {
    if (libraryAvailability !== 'available' || mainAnime?.autoLinkDisabled || !mainAnime?.linkSuggestion?.folderName || hasLocalFiles) return null;
    return (
      findFolderByIdentity(data?.localFiles, mainAnime.linkSuggestion.groupId || mainAnime.linkSuggestion.folderName)?.[1] || null
    );
  }, [mainAnime, data?.localFiles, hasLocalFiles, libraryAvailability]);

  const unlinkedFolders = useMemo(() => {
    if (libraryAvailability !== 'available') return [];
    return Object.entries(data.localFiles || {})
      .filter(([, folder]) => !folder.isLinked && !folder.isTracking && folder.files?.length > 0)
      .map(([key, folder]) => ({ key, ...folder }));
  }, [data.localFiles, libraryAvailability]);

  const filteredFolders = useMemo(() => {
    const folders = suggestedChoices ? unlinkedFolders.filter((folder) => suggestedChoices.includes(folder.key)) : unlinkedFolders;
    if (!folderSearch.trim()) return folders;
    const query = folderSearch.toLowerCase();
    return folders.filter((folder) => folder.folderName.toLowerCase().includes(query));
  }, [unlinkedFolders, folderSearch, suggestedChoices]);

  const dataMyAnimesRef = useRef(data.myAnimes);
  const getAnimeByIdRef = useRef(getAnimeById);
  const getFreshAnimeByIdRef = useRef(getFreshAnimeById);

  useEffect(() => {
    dataMyAnimesRef.current = data.myAnimes;
  }, [data.myAnimes]);

  useEffect(() => {
    getAnimeByIdRef.current = getAnimeById;
  }, [getAnimeById]);

  useEffect(() => {
    getFreshAnimeByIdRef.current = getFreshAnimeById;
  }, [getFreshAnimeById]);

  useEffect(() => {
    if (!animeId || Number.isNaN(Number(animeId))) return;

    const stored = storedAnime;
    if (stored) {
      setAnime(stored);
      setLoadingDetails(false);
      return;
    }

    const found = contextAnime;
    if (found) {
      setAnime(found);
      setLoadingDetails(false);
      return;
    }

    let active = true;
    setLoadingDetails(true);

    refreshAnimeById(animeId)
      .then((apiAnime) => {
        if (active && apiAnime) {
          setAnime(apiAnime);
        }
      })
      .catch((err) => {
        console.error('Error cargando detalles del anime desde la API:', err);
      })
      .finally(() => {
        if (active) {
          setLoadingDetails(false);
        }
      });

    return () => {
      active = false;
    };
  }, [animeId, storedAnime, contextAnime, refreshAnimeById]);

  const enrichmentRequestRef = useRef({ id: null, promise: null });

  useEffect(() => {
    if (mainAnime?.bannerImage) {
      preloadImageUrl(mainAnime.bannerImage, { persistent: Boolean(storedAnime) });
    }
  }, [mainAnime?.bannerImage, storedAnime]);

  useEffect(() => {
    if (!animeId || Number.isNaN(Number(animeId))) return;
    const parsedId = Number(animeId);
    if (!Number.isFinite(parsedId)) return;

    const hasCharacters = Array.isArray(mainAnime?.characters) && mainAnime.characters.length > 0;
    const hasExtendedData = Array.isArray(mainAnime?.characters) && Array.isArray(mainAnime?.staff);
    const isFinished = mainAnime?.status === 'FINISHED' || mainAnime?.status === 'COMPLETED';

    // 1. Series finalizadas con reparto indexado son inmutables: evitar llamada de red
    if (isFinished && hasCharacters) return;

    // 2. Series con reparto fresco dentro del TTL de 14 días: evitar llamada de red
    if (hasExtendedData && mainAnime?.lastExtendedFetch) {
      const lastFetchMs = Date.now() - new Date(mainAnime.lastExtendedFetch).getTime();
      if (Number.isFinite(lastFetchMs) && lastFetchMs < EXTENDED_METADATA_TTL_MS) {
        return;
      }
    }

    let active = true;
    if (enrichmentRequestRef.current.id !== parsedId || !enrichmentRequestRef.current.promise) {
      enrichmentRequestRef.current = {
        id: parsedId,
        promise: refreshAnimeById(parsedId, { extended: true }),
      };
    }

    enrichmentRequestRef.current.promise
      .then((extendedAnime) => {
        const responseId = extendedAnime?.malId ?? extendedAnime?.mal_id;
        if (active && extendedAnime && (responseId == null || Number(responseId) === parsedId)) {
          setAnime((prev) => (prev ? { ...prev, ...extendedAnime } : extendedAnime));
        }
      })
      .catch((err) => {
        // Enriquecimiento silencioso (offline-first): catch no bloqueante
        if (import.meta.env?.DEV) {
          console.debug('[AnimeDetails] Background enrichment silencioso:', err?.message || err);
        }
      });

    return () => {
      active = false;
    };
  }, [
    animeId,
    mainAnime?.characters,
    mainAnime?.staff,
    mainAnime?.status,
    mainAnime?.lastExtendedFetch,
    refreshAnimeById,
  ]);

  const autoRefreshMetadata = useCallback(
    async (currentAnimeId) => {
      try {
        const stored = dataMyAnimesRef.current[currentAnimeId];
        if (!stored) return;

        const lastFetch = stored.lastMetadataFetch;
        const now = Date.now();
        const lastFetchAt = lastFetch ? new Date(lastFetch).getTime() : 0;
        const ageMs = lastFetchAt > 0 ? now - lastFetchAt : Infinity;
        const daysSince = ageMs / (1000 * 60 * 60 * 24);
        const isMissingData = !stored.rank && !stored.studios?.length;
        const isAiring = isAnimeActivelyAiring(stored);
        const hasFreshContext = Boolean(getFreshAnimeByIdRef.current(currentAnimeId));
        const staleAiringData = isAiringMetadataStale(stored, now);
        const needsScheduledRefresh = isAiring
          ? ageMs >= AIRING_METADATA_REFRESH_MS
          : daysSince >= METADATA_REFRESH_DAYS;
        const needsOffSeasonRetry = !hasFreshContext && ageMs >= NON_SEASON_METADATA_REFRESH_MS;

        if (!isMissingData && !staleAiringData && !needsScheduledRefresh && !needsOffSeasonRetry) {
          return;
        }

        let apiData = getFreshAnimeByIdRef.current(currentAnimeId);
        const shouldQueryApi =
          isMissingData ||
          staleAiringData ||
          needsScheduledRefresh ||
          needsOffSeasonRetry ||
          (!hasFreshContext && isAiring);

        if (shouldQueryApi) {
          const refreshedData = await refreshAnimeById(currentAnimeId, {
            force: true,
            anilistId: stored.anilistId,
          });
          if (refreshedData) {
            apiData = refreshedData;
          }
        }
        if (!apiData) {
          apiData = getFreshAnimeByIdRef.current(currentAnimeId);
        }
        if (!apiData) {
          apiData = getAnimeByIdRef.current(currentAnimeId);
        }
        if (!apiData) return;

        const {
          // Campos excluidos de la persistencia: solo se extraen para no
          // propagarlos al store (prefijo _ = intención explícita).
          watchedEpisodes: _watchedEpisodes,
          watchHistory: _watchHistory,
          dropHistory: _dropHistory,
          userStatus: _userStatus,
          folderName: _persistedFolderName,
          torrentAlias: _torrentAlias,
          addedAt: _addedAt,
          notes: _notes,
          userScore: _userScore,
          userScoreMode: _userScoreMode,
          episodeRatings: _episodeRatings,
          seriesReview: _seriesReview,
          completedAt: _completedAt,
          completionCleanup: _completionCleanup,
          isInLibrary: _isInLibrary,
          ...safeApiData
        } = apiData;

        let newInboxEvents = [];
        await setMyAnimes((prev, state) => {
          newInboxEvents = [];
          const stored = prev[currentAnimeId];
          if (!stored) return prev;
          const nowIso = new Date().toISOString();
          const nonDegradedApiData = buildRefreshedMetadataPatch(stored, safeApiData);
          const existingEventIds = new Set(
            (Array.isArray(state?.inboxItems) ? state.inboxItems : []).map((it) => it?.id).filter(Boolean),
          );
          const detectedEvents = detectAnimeMetadataEvents(stored, nonDegradedApiData, {
            existingEventIds,
            nowIso,
            allMyAnimes: prev,
          });
          newInboxEvents.push(...detectedEvents);

          const mergedForCount = { ...stored, ...nonDegradedApiData };
          const updatedAirDates = detectNewEpisodeAirDates(stored, mergedForCount);

          const isNowFinished = !isAnimeActivelyAiring(mergedForCount);
          const effectiveTotal = getAnimeTotalEpisodes(mergedForCount);
          const hasWatchedAll = hasWatchedAllEpisodes(stored, effectiveTotal);
          const pendingIntentApplies = Boolean(stored?.pendingCompletionIntent) && effectiveTotal <= 0;
          const isNotDropped = String(stored?.userStatus || '').toUpperCase() !== 'DROPPED';
          const shouldAutoComplete = isNotDropped && isNowFinished && (pendingIntentApplies || hasWatchedAll);
          const transitionedToCompleted = shouldAutoComplete && stored?.userStatus !== 'COMPLETED';

          const nextUserStatus = shouldAutoComplete
            ? 'COMPLETED'
            : stored?.userStatus || 'WATCHING';
          const nextCompletedAt = shouldAutoComplete
            ? stored?.completedAt || nowIso
            : stored?.completedAt;

          if (transitionedToCompleted) {
            newInboxEvents.push(
              createAutoCompletedEvent({
                animeId: currentAnimeId,
                title: apiData.title || stored?.title || 'Serie',
                totalEpisodes: effectiveTotal,
                coverImage:
                  apiData.coverImage ||
                  apiData.images?.jpg?.large_image_url ||
                  stored?.coverImage ||
                  stored?.images?.jpg?.large_image_url ||
                  '',
                nowIso,
              }),
            );
          }

          return {
            ...prev,
            [currentAnimeId]: transitionCompletionCleanup(stored, {
              ...stored,
              ...nonDegradedApiData,
              userStatus: nextUserStatus,
              completedAt: nextCompletedAt,
              pendingCompletionIntent: shouldAutoComplete ? false : stored?.pendingCompletionIntent,
              episodeAirDates: updatedAirDates,
              lastMetadataFetch: nowIso,
              ...(transitionedToCompleted ? { lastUpdated: nowIso } : {}),
            }, { source: 'metadata' }),
          };
        });

        if (newInboxEvents.length > 0 && setInboxItems) {
          await setInboxItems((prev) => mergeDetectedInboxEvents(prev, newInboxEvents));
        }
      } catch (error) {
        console.error('[AnimeDetails] Error en auto-refresh de metadata:', error);
      }
    },
    [refreshAnimeById, setMyAnimes, setInboxItems],
  );

  // Fallback para carpetas desconocidas sin metadata
  useEffect(() => {
    if (!mainAnime && folderName) {
      setAnime({ title: folderName, isUnknown: true, episodeList: [] });
    }
  }, [folderName, mainAnime]);

  // Auto-refresh de metadata: solo una vez por animeId al montar, nunca reactivo a notas/ratings
  const refreshedAnimeIdsRef = useRef(new Set());
  useEffect(() => {
    if (animeId && dataMyAnimesRef.current[animeId] && !refreshedAnimeIdsRef.current.has(animeId)) {
      refreshedAnimeIdsRef.current.add(animeId);
      autoRefreshMetadata(animeId);
    }
  }, [animeId, autoRefreshMetadata]);

  const handleRefreshMetadata = useCallback(async () => {
    if (!animeId || isRefreshingMetadata) return;

    setIsRefreshingMetadata(true);
    let timeoutId = null;

    try {
      const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error('TIMEOUT_METADATA'));
        }, 8000);
      });

      const refreshPromise = refreshAnimeById(animeId, {
        force: true,
        anilistId: mainAnime?.anilistId,
      });

      const refreshed = await Promise.race([refreshPromise, timeoutPromise]);
      clearTimeout(timeoutId);

      if (refreshed) {
        const nowIso = new Date().toISOString();
        const {
          watchedEpisodes: _w,
          watchHistory: _h,
          dropHistory: _dh,
          userStatus: _s,
          folderName: _f,
          torrentAlias: _t,
          addedAt: _a,
          notes: _n,
          userScore: _u,
          userScoreMode: _m,
          episodeRatings: _r,
          seriesReview: _rev,
          completedAt: _c,
          completionCleanup: _completionCleanup,
          isInLibrary: _inLib,
          ...safeApiData
        } = refreshed;

        const savedAnimes = await setMyAnimes((prev) => {
          const stored = prev[animeId];
          if (!stored) return prev;
          const nonDegradedApiData = buildRefreshedMetadataPatch(stored, safeApiData);
          return {
            ...prev,
            [animeId]: transitionCompletionCleanup(stored, {
              ...stored,
              ...nonDegradedApiData,
              lastMetadataFetch: nowIso,
            }, { source: 'metadata' }),
          };
        });

        if (isMountedRef.current && routeRef.current === routeKey) {
          if (savedAnimes?.[animeId]) setAnime(savedAnimes[animeId]);
          showToast(t('pages.animeDetails.page.metadataUpdated'), 'success');
        }
      } else if (isMountedRef.current) {
        showToast(t('pages.animeDetails.page.noMetadataChanges'), 'info');
      }
    } catch (err) {
      if (timeoutId) clearTimeout(timeoutId);
      if (isMountedRef.current) {
        const isRateLimit = err?.message?.includes('limito') || err?.message?.includes('429');
        showToast(
          isRateLimit
            ? t('pages.animeDetails.page.anilistPending')
            : t('pages.animeDetails.page.metadataRefreshError'),
          'warn',
        );
      }
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      if (isMountedRef.current) {
        setIsRefreshingMetadata(false);
      }
    }
  }, [
    animeId,
    routeKey,
    isRefreshingMetadata,
    mainAnime?.anilistId,
    refreshAnimeById,
    setMyAnimes,
    showToast,
    t,
  ]);

  useEffect(() => {
    if (storeLoading || !libraryScopeReady || !data.folderPath || !mainAnime || (!animeId && !folderName)) return;
    const identity = `${routeKey}|${normalizeLibraryRoot(data.folderPath)}`;
    if (autoSyncObservationRef.current.identity === identity) return;
    autoSyncObservationRef.current = { identity };
    const hasInitialLocalResource = Boolean(folderName || normalizeFolderIdentity(mainAnime.folderName) || hasLocalFiles);
    if (hasInitialLocalResource) performAutomaticSync({ reuseCurrentInventory: true });
  }, [
    storeLoading,
    libraryScopeReady,
    data.folderPath,
    mainAnime,
    animeId,
    folderName,
    hasLocalFiles,
    routeKey,
    performAutomaticSync,
  ]);

  useEffect(() => {
    if (!contextMenu) return;

    const close = () => setContextMenu(null);
    document.addEventListener('mousedown', close);
    document.addEventListener('scroll', close, true);

    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('scroll', close, true);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (selectedDeleteEpisodes.length === 0) return;

    const clearOnLeftPointerDown = (event) => {
      if (event.button !== 0) return;
      if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return;
      if (event.target instanceof Element && (
        event.target.closest('[data-selection-context-menu]') ||
        event.target.closest('[data-selection-mode-zone]')
      ))
        return;
      setContextMenu(null);
      setSelectedDeleteEpisodes([]);
    };

    document.addEventListener('pointerdown', clearOnLeftPointerDown);
    return () => document.removeEventListener('pointerdown', clearOnLeftPointerDown);
  }, [selectedDeleteEpisodes.length]);

  const handleApiSearch = async (queryToSearch) => {
    const query = typeof queryToSearch === 'string' ? queryToSearch : apiSearchQuery;
    if (!query.trim() || apiSearchLockRef.current) return;

    apiSearchLockRef.current = true;
    const requestId = ++apiSearchRequestRef.current;
    setIsSearchingApi(true);
    try {
      const result = await searchAnime(query, 1);
      if (!isMountedRef.current || requestId !== apiSearchRequestRef.current) return;
      setApiSearchResults(Array.isArray(result?.data) ? result.data : []);
    } catch {
      if (isMountedRef.current && requestId === apiSearchRequestRef.current) {
        showToast(t('pages.animeDetails.page.searchError'), 'warn');
      }
    } finally {
      if (requestId === apiSearchRequestRef.current) {
        apiSearchLockRef.current = false;
      }
      if (isMountedRef.current && requestId === apiSearchRequestRef.current) setIsSearchingApi(false);
    }
  };

  useEffect(() => {
    if (!shouldResolveFolder || !folderName || animeId) return;

    const query = buildFolderApiSearchQuery(folderName);
    setApiSearchQuery(query);
    setShowSearchApiModal(true);
    if (query) {
      handleApiSearch(query);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldResolveFolder, folderName, animeId]);

  const handleAddToLibrary = useCallback(async (event) => {
    if (!mainAnime || !animeId || addLockRef.current || removeLockRef.current) return;
    const lock = Symbol("add");
    addLockRef.current = lock;
    const timing = import.meta.env.DEV
      ? { id: ++addTimingSequenceRef.current, marks: {}, mainLogged: false }
      : null;
    markTiming(timing, 'click');
    const intent = { identity: routeKey, targetTracked: true, pointer: event?.detail > 0, timing };
    modeIntentRef.current = intent;
    setIsAdding(true);
    const requestId = ++addRequestRef.current;
    const startedRoute = routeKey;
    const isCurrent = () => isMountedRef.current && routeRef.current === startedRoute && addRequestRef.current === requestId;
    let entryCreated = false;
    try {
      let createdEntry = null;
      await setMyAnimes((prev) => {
        if (!isCurrent() || prev[animeId]) return prev;
        const publicMetadata = snapshotPublicMetadata(mainAnime, animeId);
        createdEntry = buildStoredAnimeEntry(publicMetadata, {
          malId: animeId,
          userStatus: 'PLAN_TO_WATCH',
          folderName: null,
        });
        return { ...prev, [animeId]: createdEntry };
      }, { awaitSave: true, timing });
      markTiming(timing, 'writeResolved');
      if (!isCurrent() || !createdEntry) {
        if (modeIntentRef.current === intent) modeIntentRef.current = null;
        finishMainTiming(timing, isCurrent() ? 'no-op' : 'stale');
        return;
      }
      entryCreated = true;
      if (!isCurrent()) {
        finishMainTiming(timing, 'stale');
        return;
      }
      setAnime(createdEntry);
      showToast(t('pages.animeDetails.page.addedToList'), 'info');
    } catch {
      if (!entryCreated && modeIntentRef.current === intent) modeIntentRef.current = null;
      if (isCurrent()) {
        showToast(t('pages.animeDetails.page.addSeriesError'), 'warn');
      }
      if (!entryCreated || !isCurrent()) finishMainTiming(timing, entryCreated ? 'stale' : 'save-error');
    } finally {
      if (addLockRef.current === lock) {
        addLockRef.current = null;
        if (isCurrent()) setIsAdding(false);
      }
    }
  }, [mainAnime, animeId, routeKey, setMyAnimes, showToast, t]);

  const handleAddToLibraryBtnClick = (event) => {
    if (!mainAnime?.isUnknown) {
      handleAddToLibrary(event);
      return;
    }

    identifyTriggerRef.current = event?.currentTarget || null;
    const cleanName = buildFolderApiSearchQuery(mainAnime.title || folderName || '');

    setApiSearchQuery(cleanName);
    setShowSearchApiModal(true);
    if (cleanName) {
      handleApiSearch(cleanName);
    }
  };

  const refreshLinkedFilesAfterSave = useCallback(async (nextMyAnimes, isCurrent) => {
    try {
      const result = await syncLibraryDetailed(nextMyAnimes);
      if (!isCurrent()) return;
      if (result.status === 'error' && result.stage === 'publish') {
        showToast(t('pages.animeDetails.page.linkSavedFilesWarn'), 'warn');
      }
    } catch {
      if (isCurrent()) showToast(t('pages.animeDetails.page.linkSavedFilesWarn'), 'warn');
    }
  }, [syncLibraryDetailed, showToast, t]);

  const handleLinkAndAdd = async (apiAnime) => {
    if (apiLinkLockRef.current) return;
    apiLinkLockRef.current = true;
    setIsLinkingApi(true);
    const startedRoute = routeKey;
    const requestId = ++apiSearchRequestRef.current;
    const isCurrent = () => isMountedRef.current && routeRef.current === startedRoute && apiSearchRequestRef.current === requestId;
    let saved = false;
    try {
      const newMalId = apiAnime.mal_id || apiAnime.malId;
      if (!newMalId) throw new Error('Falta el identificador del anime');
      let accepted = false;
      let folderConflict = false;
      const nextMyAnimes = await setMyAnimes((prev, state) => {
        if (!isCurrent()) return prev;
        const existing = prev[newMalId] || {};
        if (folderName && existing.folderName && normalizeFolderIdentity(existing.folderName) !== normalizeFolderIdentity(folderName)) {
          folderConflict = true;
          return prev;
        }
        if (folderName && (!libraryScopeReady || !isLibraryAvailable(state.folderPath) ||
            normalizeLibraryRoot(state.folderPath) !== normalizeLibraryRoot(data.folderPath) ||
            !isAvailableLinkFolder(routeGroupId || folderName, newMalId, state.localFiles, prev))) return prev;
        accepted = true;
        const linkedFolderName = folderName || existing.folderName || null;
        const animeData = buildStoredAnimeEntry({ ...apiAnime, ...existing }, {
          malId: newMalId,
          mal_id: newMalId,
          folderName: linkedFolderName,
        });
        const mergedAnime = { ...animeData, ...existing, folderName: linkedFolderName };
        const linkedAnime = folderName ? acceptSuggestedFolder(mergedAnime, findFolderByIdentity(state.localFiles, routeGroupId || folderName)?.[1], { myAnimes: prev }) : mergedAnime;
        return { ...prev, [newMalId]: linkedAnime };
      }, { awaitSave: true });
      if (!isCurrent()) return;
      if (!accepted) {
        showToast(folderConflict ? t('pages.animeDetails.page.linkConflictWarn') : t('pages.animeDetails.page.linkErrorWarn'), 'warn');
        return;
      }
      saved = true;
      setShowSearchApiModal(false);
      showToast(t('pages.animeDetails.page.seriesLinkedSuccess'), 'success');
      if (folderName) void refreshLinkedFilesAfterSave(nextMyAnimes, isCurrent);
      autoSyncObservationRef.current = { identity: `${newMalId}||${normalizeLibraryRoot(data.folderPath)}` };
      navigate(`/anime/${newMalId}`, { replace: true });
    } catch {
      if (!saved && isCurrent()) {
        showToast(t('pages.animeDetails.page.seriesLinkError'), 'warn');
      }
    } finally {
      apiLinkLockRef.current = false;
      if (isMountedRef.current) setIsLinkingApi(false);
    }
  };

  const handleCloseSearchApiModal = () => {
    apiSearchRequestRef.current += 1;
    apiSearchLockRef.current = false;
    setIsSearchingApi(false);
    setShowSearchApiModal(false);
    setApiSearchResults([]);
    requestAnimationFrame(() => {
      if (identifyTriggerRef.current?.isConnected) identifyTriggerRef.current.focus();
    });
  };

  const handleRemoveFromLibrary = useCallback((event) => {
    if (!animeId || !data.myAnimes[animeId] || addLockRef.current || removeLockRef.current) return;
    addRequestRef.current += 1;
    setPendingSuggestion(null);
    setSuggestedChoices(null);
    const displayTitle = getPreferredAnimeTitle(mainAnime, titleLanguage, t('pages.animeDetails.page.thisAnimeFallback'));
    const entry = data.myAnimes[animeId];
    const progress = getAnimeProgressDetails(entry || mainAnime);

    const performRemoval = async (activationEvent, { allowUndo = false } = {}) => {
      if (removeLockRef.current || addLockRef.current || !data.myAnimes[animeId]) return;
      const lock = Symbol('remove');
      removeLockRef.current = lock;
      const requestId = ++removeRequestRef.current;
      const startedRoute = routeKey;
      const snapshot = snapshotPublicMetadata(mainAnime, animeId);
      const focusOrigin = activationEvent?.currentTarget || document.activeElement;
      const intent = { identity: startedRoute, targetTracked: false, pointer: activationEvent?.detail > 0 };
      modeIntentRef.current = intent;
      let removed = false;
      let previousEntry = null;
      const isSameRemoval = () => isMountedRef.current && routeRef.current === startedRoute &&
        removeRequestRef.current === requestId;
      const isCurrent = () => isSameRemoval() && removeLockRef.current === lock;
      setIsRemoving(true);
      try {
        const nextMyAnimes = await setMyAnimes((prev) => {
          if (!isCurrent() || !prev[animeId]) return prev;
          previousEntry = prev[animeId];
          const next = { ...prev };
          delete next[animeId];
          removed = true;
          return next;
        }, { awaitSave: true });
        if (!isCurrent()) return;
        if (!removed || nextMyAnimes?.[animeId]) {
          if (modeIntentRef.current === intent) modeIntentRef.current = null;
          return;
        }

        setAnime(snapshot);
        setActiveTab('episodes');
        setEpisodeToRate(null);
        if (document.activeElement === focusOrigin ||
          document.activeElement === document.body || !document.activeElement?.isConnected) {
          followFocusRef.current = { identity: startedRoute, origin: focusOrigin };
        }

        const currentLocation = locationRef.current;
        const currentParams = new URLSearchParams(currentLocation.search);
        if (currentLocation.pathname.endsWith('/ratings') || currentParams.has('episode') || currentParams.has('rate')) {
          currentParams.delete('episode');
          currentParams.delete('rate');
          const search = currentParams.toString() ? `?${currentParams.toString()}` : '';
          navigate(`/anime/${animeId}${search}`, { replace: true, state: currentLocation.state });
        }

        if (mainAnime?.folderName) {
          Promise.resolve(performSync(nextMyAnimes)).catch(() => undefined);
        }

        if (allowUndo && previousEntry) {
          showToast(t('pages.discover.removedToast'), 'info', 6000, {
            kicker: t('pages.hudToast.kickerWatchlist'),
            title: displayTitle,
            poster: previousEntry.coverImage || previousEntry.images?.jpg?.large_image_url || '',
            action: {
              label: t('pages.animeDetails.page.undo'),
              onClick: async () => {
                const restored = await setMyAnimes((prev) => (prev[animeId] ? prev : { ...prev, [animeId]: previousEntry }), { awaitSave: true });
                if (restored?.[animeId]) {
                  if (isMountedRef.current && routeRef.current === startedRoute) {
                    setAnime(restored[animeId]);
                  }
                  if (previousEntry.folderName) {
                    Promise.resolve(performSync(restored)).catch(() => undefined);
                  }
                }
              },
            },
          });
        }
      } catch {
        if (isCurrent()) {
          if (modeIntentRef.current === intent) modeIntentRef.current = null;
          if (document.activeElement === focusOrigin || document.activeElement === document.body ||
            !document.activeElement?.isConnected) {
            followFocusRef.current = { identity: startedRoute, origin: focusOrigin };
          }
          showToast(t('pages.animeDetails.page.removeSeriesError'), 'warn');
        }
      } finally {
        if (isCurrent()) setIsRemoving(false);
        if (removeLockRef.current === lock) removeLockRef.current = null;
      }
    };

    if (!progress.hasProgress) {
      performRemoval(event, { allowUndo: true });
      return;
    }

    setConfirmModal({
      variant: 'danger',
      badge: t('pages.animeDetails.page.dangerBadge'),
      title: t('pages.animeDetails.page.removeLibraryTitle'),
      message: t('pages.animeDetails.page.unlinkRemoveConfirm', { title: displayTitle }),
      reasons: progress.reasons,
      confirmLabel: t('pages.animeDetails.page.removeBtn'),
      onConfirm: async (confirmEvent) => {
        setConfirmModal(null);
        await performRemoval(confirmEvent);
      },
      onCancel: () => {
        const origin = document.activeElement;
        setConfirmModal(null);
        if (origin?.isConnected && origin.closest('[role="dialog"]')) {
          followFocusRef.current = { identity: routeKey, origin };
        }
      },
    });
  }, [animeId, mainAnime, data.myAnimes, routeKey, setMyAnimes, performSync, navigate, showToast, titleLanguage, t]);

  const handleUnlinkAnime = useCallback(async () => {
    if (unlinkLockRef.current || !animeId || (!mainAnime?.folderName && !hasLocalFiles)) return;
    unlinkLockRef.current = true;
    setIsUnlinking(true);
    try {
      let previousEntry;
      let unlinkedEntry;
      const nextMyAnimes = await setMyAnimes((prev) => {
        previousEntry = prev[animeId];
        if (!previousEntry || previousEntry.autoLinkDisabled) return prev;
        unlinkedEntry = unlinkAnimeFolder(previousEntry);
        return { ...prev, [animeId]: unlinkedEntry };
      }, { awaitSave: true });
      if (!unlinkedEntry) return;
      setAnime(unlinkedEntry);
      void performSync(nextMyAnimes);
      showToast(t('pages.animeDetails.page.seriesUnlinked'), 'success', 8000, {
        action: {
          label: t('pages.animeDetails.page.undo'),
          onClick: async () => {
            try {
              let restored = null;
              const updated = await setMyAnimes((prev) => {
                if (prev[animeId] !== unlinkedEntry) return prev;
                restored = { ...prev[animeId] };
                for (const field of ['linkedFolderKind', 'folderName', 'autoLinkDisabled', 'linkSuggestion', 'rejectedSuggestion', 'downloadIntentAt', 'downloadTrackingMode']) {
                  if (Object.hasOwn(previousEntry, field)) restored[field] = previousEntry[field];
                  else delete restored[field];
                }
                return { ...prev, [animeId]: restored };
              }, { awaitSave: true });
              if (!restored) {
                showToast(t('pages.animeDetails.page.undoUnlinkChanged'), 'warn');
                return;
              }
              setAnime(restored);
              void performSync(updated);
              showToast(t('pages.animeDetails.page.unlinkRestored'), 'success');
            } catch {
              showToast(t('pages.animeDetails.page.undoUnlinkError'), 'error');
            }
          },
        },
      });
    } catch {
      showToast(t('pages.animeDetails.page.unlinkError'), 'error');
    } finally {
      unlinkLockRef.current = false;
      setIsUnlinking(false);
    }
  }, [animeId, hasLocalFiles, mainAnime?.folderName, setMyAnimes, performSync, showToast, t]);

  const handleRecheckFolder = useCallback(async (event) => {
    if (recheckLockRef.current) return;
    const lock = Symbol("recheck");
    recheckLockRef.current = lock;
    const rootRevision = recheckRootRef.current.revision;
    recheckButtonRef.current = event?.currentTarget || null;
    setIsRechecking(true);
    const route = routeKey;
    const timer = setTimeout(() => {
      if (isMountedRef.current && routeRef.current === route && recheckRootRef.current.revision === rootRevision && recheckLockRef.current === lock) setShowRecheckProgress(true);
    }, 100);
    let scopeRetried = false;
    try {
      const result = await recheckLibraryDetailed();
      scopeRetried = result.status === 'skipped' && result.reason === 'scope-retry-started';
      if (!isMountedRef.current || routeRef.current !== route || recheckRootRef.current.revision !== rootRevision) return;
      if (result.status === 'error') {
        showToast(t('pages.animeDetails.page.libraryCheckError'), 'warn');
      } else if (scopeRetried) {
        showToast(t('pages.animeDetails.page.libraryPreparing'), 'info');
      } else if (result.status === 'success' && availabilityRef.current.availability === 'available') {
        const match = findFolderByIdentity(result.files, mainAnime?.folderName, { kind: mainAnime?.linkedFolderKind, animeId })?.[1];
        if (!match || match.isMissing) showToast(t('pages.animeDetails.page.folderStillMissing'), 'info');
        else requestAnimationFrame(() => document.querySelector('[data-poster-menu-trigger]')?.focus());
      }
    } finally {
      clearTimeout(timer);
      if (recheckLockRef.current === lock) recheckLockRef.current = null;
      if (isMountedRef.current && routeRef.current === route && recheckRootRef.current.revision === rootRevision) {
        setIsRechecking(false);
        setShowRecheckProgress(false);
        if (!scopeRetried && recheckButtonRef.current?.isConnected) recheckButtonRef.current.focus();
        else requestAnimationFrame(() => {
          if (isMountedRef.current && routeRef.current === route && recheckRootRef.current.revision === rootRevision) document.querySelector('[data-poster-menu-trigger]')?.focus();
        });
      }
    }
  }, [recheckLibraryDetailed, animeId, mainAnime?.linkedFolderKind, mainAnime?.folderName, routeKey, showToast, t]);

  const handlePlayEpisode = useCallback(
    (epNumber, filePath) => {
      if (!animeId || !mainAnime?.isInLibrary) return;
      playEpisode({
        animeId,
        episodeNumber: epNumber,
        filePath,
        candidateFiles: animeFilesData.files,
      });
    },
    [animeFilesData.files, animeId, mainAnime?.isInLibrary, playEpisode],
  );

  const handlePlayLocalFile = useCallback(async (episodeNumber, filePath) => {
    const localFile = animeFilesData.files.find((file) => file.path === filePath);
    if (!localFile?.path || localFile.isDownloading || localLaunchLockRef.current) return;
    const playerConfig = data.settings?.playerConfig;
    if (!isValidPlayerConfig(playerConfig)) {
      showToast(t('pages.animeDetails.page.configurePlayerWarn'), 'warn');
      return;
    }

    localLaunchLockRef.current = true;
    setLocalLaunchingPath(filePath);
    try {
      const started = await playEpisode({
        animeId: null,
        episodeNumber,
        filePath,
        candidateFiles: animeFilesData.files,
        isLocal: true,
        localFolderName: folderName,
        localGroupId: routeGroupId || linkedFolder?.groupId,
      });
      if (!isMountedRef.current) return;
      if (!started) {
        showToast(t('pages.animeDetails.page.openFileError'), 'error');
      }
    } catch {
      if (isMountedRef.current) {
        showToast(t('pages.animeDetails.page.openFileError'), 'error');
      }
    } finally {
      localLaunchLockRef.current = false;
      if (isMountedRef.current) setLocalLaunchingPath(null);
    }
  }, [animeFilesData.files, data.settings?.playerConfig, folderName, routeGroupId, linkedFolder?.groupId, playEpisode, showToast, t]);

  const handleContextMenu = useCallback(
    (event, episodeNumbers, options = {}) => {
      event.preventDefault();
      event.stopPropagation();
      if (!mainAnime?.isInLibrary) return;
      const normalizedEpisodes = Array.from(
        new Set(
          (Array.isArray(episodeNumbers) ? episodeNumbers : [episodeNumbers]).filter(
            Number.isFinite,
          ),
        ),
      ).sort((first, second) => first - second);
      if (normalizedEpisodes.length === 0) return;

      if (!options?.preserveSelection) {
        setSelectedDeleteEpisodes(normalizedEpisodes);
      }
      setContextMenu({
        x: event.clientX,
        y: event.clientY,
        episodeNumbers: normalizedEpisodes,
      });
    },
    [mainAnime?.isInLibrary],
  );

  const restoreLinkFocus = () => {
    const identity = routeRef.current;
    const root = availabilityRef.current.root;
    requestAnimationFrame(() => {
      if (routeRef.current !== identity || availabilityRef.current.root !== root) return;
      document.querySelector('[data-poster-menu-trigger]')?.focus();
    });
  };

  const closeLinkAndAddSelection = useCallback((pending = pendingLinkAndAddRef.current) => {
    if (pendingLinkAndAddRef.current === pending) pendingLinkAndAddRef.current = null;
    setConfirmModal((current) => current?.isLinkAndAdd ? null : current);
    setShowLinkFolderModal(false);
    setSuggestedChoices(null);
    setFolderSearch('');
    if (!pending?.trigger) return;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected && active !== pending.trigger &&
        !active.closest('[role="dialog"]')) return;
    requestAnimationFrame(() => {
      if (routeRef.current === pending.identity && pending.trigger?.isConnected) {
        pending.trigger.focus({ preventScroll: true });
      }
    });
  }, []);

  const handleLinkAndAddRequest = (event) => {
    if (!mainAnime || !animeId || addLockRef.current || linkLockRef.current || removeLockRef.current) return;
    if (mainAnime.isInLibrary) {
      if (!captureTrackedLinkScope()) return;
      setShowLinkFolderModal(true);
      return;
    }

    const pending = {
      identity: routeKey,
      root: normalizeLibraryRoot(data.folderPath),
      trigger: event?.currentTarget || document.activeElement,
      candidateKeys: [],
    };
    pendingLinkAndAddRef.current = pending;
    if (!libraryScopeReady || libraryAvailability === 'unknown') {
      pendingLinkAndAddRef.current = null;
      showToast(t('pages.animeDetails.page.libraryPreparing'), 'info');
      return;
    }
    if (libraryAvailability !== 'available' || !pending.root) {
      pendingLinkAndAddRef.current = null;
      showToast(t('pages.animeDetails.page.libraryAccessWarn'), 'warn');
      return;
    }

    const rejectedFolderName = normalizeFolderIdentity(mainAnime.rejectedSuggestion?.folderName);
    const candidates = findAnimeFolderCandidates(mainAnime, data.localFiles || {}, { onlyWithFiles: true })
      .filter(([key, folder]) => !folder.isLinked && !folder.isTracking &&
        (mainAnime.rejectedSuggestion?.groupId ? key !== mainAnime.rejectedSuggestion.groupId : normalizeFolderIdentity(folder.folderName) !== rejectedFolderName) &&
        isAvailableLinkFolder(key, animeId, data.localFiles, data.myAnimes));
    pending.candidateKeys = candidates.map(([key]) => key);
    if (candidates.length === 0) {
      pendingLinkAndAddRef.current = null;
      showToast(t('pages.animeDetails.page.noFoldersToLink'), 'info');
      return;
    }
    setFolderSearch('');
    if (candidates.length === 1) {
      const [key, folder] = candidates[0];
      setConfirmModal({
        isLinkAndAdd: true,
        variant: 'primary',
        badge: t('pages.animeDetails.page.linkBadge'),
        title: t('pages.animeDetails.page.linkAndTrackTitle'),
        message: t('pages.animeDetails.page.linkAndTrackMsg', {
          folder: folder.folderName || key,
          count: folder.files?.length || 0,
        }),
        confirmLabel: t('pages.animeDetails.page.linkAndTrackConfirm'),
        cancelLabel: t('pages.animeDetails.page.cancelFallback'),
        onConfirm: (confirmEvent) => handleConfirmLinkAndAdd(key, confirmEvent),
        onCancel: () => closeLinkAndAddSelection(pending),
      });
      return;
    }
    setSuggestedChoices(pending.candidateKeys);
    setShowLinkFolderModal(true);
  };

  const handleConfirmLinkAndAdd = useCallback(async (folderKey, event) => {
    const pending = pendingLinkAndAddRef.current;
    if (!pending || pending.identity !== routeKey || !pending.candidateKeys.includes(folderKey) ||
        addLockRef.current || linkLockRef.current || removeLockRef.current) return;

    const addLock = Symbol('add-link');
    const linkLock = Symbol('link-add');
    pending.addLock = addLock;
    pending.linkLock = linkLock;
    addLockRef.current = addLock;
    linkLockRef.current = linkLock;
    setIsAdding(true);
    setIsLinkingFolder(true);
    const requestId = ++linkRequestRef.current;
    const isCurrent = () => isMountedRef.current && routeRef.current === pending.identity &&
      availabilityRef.current.root === pending.root &&
      linkRequestRef.current === requestId && pendingLinkAndAddRef.current === pending &&
      addLockRef.current === addLock && linkLockRef.current === linkLock;
    const isCurrentIdentity = () => isMountedRef.current && routeRef.current === pending.identity &&
      availabilityRef.current.root === pending.root && normalizeLibraryRoot(data.folderPath) === pending.root;
    const intent = { identity: pending.identity, targetTracked: true, pointer: event?.detail > 0 };
    modeIntentRef.current = intent;
    let createdEntry = null;
    let concurrentEntry = false;
    let accepted = false;
    try {
      const nextMyAnimes = await setMyAnimes((prev, state) => {
        if (!isCurrent() || !libraryScopeReady || availabilityRef.current.availability !== 'available' ||
            availabilityRef.current.root !== pending.root || normalizeLibraryRoot(state.folderPath) !== pending.root ||
            pending.root !== normalizeLibraryRoot(data.folderPath)) return prev;
        if (prev[animeId]) {
          concurrentEntry = true;
          return prev;
        }
        const candidate = Object.entries(state.localFiles || {}).find(([key, folder]) =>
          (key === folderKey || (!folder.groupId && folder.folderName === folderKey)) && !folder.isLinked && !folder.isTracking && !folder.isMissing &&
          folder.files?.length > 0,
        );
        if (!candidate || !isAvailableLinkFolder(folderKey, animeId, state.localFiles, prev)) return prev;
        accepted = true;
        const publicMetadata = snapshotPublicMetadata(mainAnime, animeId);
        createdEntry = acceptSuggestedFolder(buildStoredAnimeEntry(publicMetadata, {
          malId: animeId,
          folderName: candidate[1].folderName,
        }), candidate[1], { myAnimes: prev });
        return { ...prev, [animeId]: createdEntry };
      }, { awaitSave: true });
      if (!isCurrent()) return;
      if (!accepted || !createdEntry) {
        if (modeIntentRef.current === intent) modeIntentRef.current = null;
        showToast(concurrentEntry
          ? t('pages.animeDetails.page.alreadyTrackingWarn')
          : t('pages.animeDetails.page.folderUnavailableWarn'), 'warn');
        return;
      }

      setAnime(createdEntry);
      closeLinkAndAddSelection(pending);
      showToast(t('pages.animeDetails.page.addedAndLinked'), 'success');
      void refreshLinkedFilesAfterSave(nextMyAnimes, isCurrentIdentity);
    } catch {
      if (modeIntentRef.current === intent) modeIntentRef.current = null;
      if (isCurrent()) showToast(t('pages.animeDetails.page.addSeriesError'), 'warn');
    } finally {
      if (addLockRef.current === addLock) {
        addLockRef.current = null;
        if (isCurrentIdentity()) setIsAdding(false);
      }
      if (linkLockRef.current === linkLock) {
        linkLockRef.current = null;
        if (isCurrentIdentity()) setIsLinkingFolder(false);
      }
    }
  }, [routeKey, data.folderPath, animeId, mainAnime, libraryScopeReady, setMyAnimes, showToast, refreshLinkedFilesAfterSave, closeLinkAndAddSelection, t]);

  const handleLinkFolder = useCallback(async (folderKey) => {
    const scope = manualLinkScopeRef.current;
    if (!animeId || !scope || linkLockRef.current) return;
    const lock = Symbol("link");
    scope.lock = lock;
    linkLockRef.current = lock;
    setIsLinkingFolder(true);
    const startedRoute = routeKey;
    const requestId = ++linkRequestRef.current;
    const isCurrent = () => isMountedRef.current && routeRef.current === startedRoute && linkRequestRef.current === requestId &&
      availabilityRef.current.root === scope.root && recheckRootRef.current.root === scope.root &&
      recheckRootRef.current.revision === scope.revision;
    let nextMyAnimes;
    try {
      let accepted = false;
      nextMyAnimes = await setMyAnimes((prev, state) => {
        const current = prev[animeId];
        const expected = linkDecisionRef.current;
        if (!isCurrent() || !current || !expected || !libraryScopeReady || availabilityRef.current.availability !== 'available' ||
            availabilityRef.current.root !== scope.root || normalizeLibraryRoot(state.folderPath) !== scope.root ||
            current.folderName !== expected.folderName || current.linkedFolderKind !== expected.linkedFolderKind || current.autoLinkDisabled !== expected.autoLinkDisabled ||
            current.rejectedSuggestion !== expected.rejectedSuggestion ||
            current.linkSuggestion?.folderName !== expected.linkSuggestion?.folderName ||
            !isAvailableLinkFolder(folderKey, animeId, state.localFiles, prev)) return prev;
        accepted = true;
        return { ...prev, [animeId]: acceptSuggestedFolder(current, findFolderByIdentity(state.localFiles, folderKey)?.[1], { myAnimes: prev }) };
      }, { awaitSave: true });
      if (!isCurrent()) return;
      if (!accepted) {
        showToast(t('pages.animeDetails.page.folderUnavailableWarn'), 'warn');
        return;
      }
      setAnime(nextMyAnimes[animeId]);
      setPendingSuggestion(null);
      setShowLinkFolderModal(false);
      setSuggestedChoices(null);
      setFolderSearch('');
      if (manualLinkScopeRef.current === scope) manualLinkScopeRef.current = null;
      linkDecisionRef.current = null;
      restoreLinkFocus();
    } catch {
      if (isCurrent()) showToast(t('pages.animeDetails.page.linkErrorWarn'), 'warn');
      return;
    } finally {
      if (linkLockRef.current === lock) {
        linkLockRef.current = null;
        if (scope.lock === lock) scope.lock = null;
      }
      if (isCurrent()) setIsLinkingFolder(false);
    }
    if (isCurrent()) {
      showToast(t('pages.animeDetails.page.folderLinked', { folder: nextMyAnimes[animeId].folderName }), 'success');
      void refreshLinkedFilesAfterSave(nextMyAnimes, isCurrent);
    }
  }, [animeId, routeKey, setMyAnimes, showToast, libraryScopeReady, refreshLinkedFilesAfterSave, t]);

  const handleAcceptSuggestedLink = useCallback(() => {
    if (pendingSuggestion) void handleLinkFolder(pendingSuggestion.groupId || pendingSuggestion.key || pendingSuggestion.folderName);
  }, [pendingSuggestion, handleLinkFolder]);

  const handleRejectSuggestedLink = useCallback(async () => {
    const folderKey = pendingSuggestion?.groupId || pendingSuggestion?.key || pendingSuggestion?.folderName;
    const scope = manualLinkScopeRef.current;
    if (!folderKey || !scope || linkLockRef.current) return;
    const lock = Symbol("link");
    scope.lock = lock;
    linkLockRef.current = lock;
    setIsLinkingFolder(true);
    const startedRoute = routeKey;
    const requestId = ++linkRequestRef.current;
    const isCurrent = () => isMountedRef.current && routeRef.current === startedRoute && linkRequestRef.current === requestId &&
      availabilityRef.current.root === scope.root && recheckRootRef.current.root === scope.root &&
      recheckRootRef.current.revision === scope.revision;
    try {
      let rejected = false;
      const nextMyAnimes = await setMyAnimes((prev, state) => {
        const current = prev[animeId];
        const expected = linkDecisionRef.current;
        if (!isCurrent() || !libraryScopeReady || availabilityRef.current.availability !== 'available' ||
            availabilityRef.current.root !== scope.root || normalizeLibraryRoot(state.folderPath) !== scope.root ||
            !current || !expected || current.folderName || current.autoLinkDisabled ||
            current.rejectedSuggestion !== expected.rejectedSuggestion ||
            String(current.linkSuggestion?.groupId || current.linkSuggestion?.folderName || "").toLowerCase() !== String(folderKey || "").toLowerCase()) return prev;
        rejected = true;
        return { ...prev, [animeId]: rejectSuggestedFolder(current, findFolderByIdentity(state.localFiles, folderKey)?.[1] || folderKey) };
      }, { awaitSave: true });
      if (!isCurrent()) return;
      if (!rejected) {
        showToast(t('pages.animeDetails.page.suggestionChangedWarn'), 'warn');
        setPendingSuggestion(null);
        if (manualLinkScopeRef.current === scope) manualLinkScopeRef.current = null;
        linkDecisionRef.current = null;
        return;
      }
      setAnime(nextMyAnimes[animeId]);
      setPendingSuggestion(null);
      if (manualLinkScopeRef.current === scope) manualLinkScopeRef.current = null;
      linkDecisionRef.current = null;
      restoreLinkFocus();
      void performSync(nextMyAnimes);
      showToast(t('pages.animeDetails.page.suggestionDismissed'), 'info');
    } catch {
      if (isCurrent()) showToast(t('pages.animeDetails.page.suggestionDismissError'), 'warn');
    } finally {
      if (linkLockRef.current === lock) {
        linkLockRef.current = null;
        if (scope.lock === lock) scope.lock = null;
      }
      if (isCurrent()) setIsLinkingFolder(false);
    }
  }, [animeId, pendingSuggestion, routeKey, libraryScopeReady, setMyAnimes, performSync, showToast, t]);

  const diskAliasesLockRef = useRef(false);
  const handleSaveDiskAliases = useCallback(
    async (nextAliases, options = {}) => {
      if (diskAliasesLockRef.current) return { status: 'superseded' };
      if (!animeId) throw new Error(t('pages.animeDetails.page.seriesUnavailableErr'));
      const startedRoute = routeKey;
      const root = normalizeLibraryRoot(data.folderPath);
      const revision = recheckRootRef.current.revision;
      const isCurrent = () => isMountedRef.current && routeRef.current === startedRoute &&
        availabilityRef.current.root === root && recheckRootRef.current.revision === revision;
      diskAliasesLockRef.current = true;
      let prepared = false;
      let persisted = Boolean(options.retryOnly);
      try {
        let nextMyAnimes;
        if (!options.retryOnly) {
          nextMyAnimes = await setMyAnimes((prev, state) => {
            if (!isCurrent() || normalizeLibraryRoot(state.folderPath) !== root || !prev[animeId]) throw new Error(t('pages.animeDetails.page.seriesOrLibraryChangedErr'));
            const current = prev[animeId];
            if (options.expectedAliases && JSON.stringify(getDiskAliases(current)) !== JSON.stringify(options.expectedAliases)) throw new Error(t('pages.animeDetails.page.aliasesChangedExternallyErr'));
            const aliases = validateDiskAliases(nextAliases, prev, animeId);
            prepared = true;
            return { ...prev, [animeId]: { ...current, diskAliases: aliases, diskAlias: aliases[0] || null, lastUpdated: new Date().toISOString() } };
          }, { awaitSave: true });
          persisted = true;
        }
        if (!isCurrent()) return { status: 'superseded' };
        let result;
        try { result = await (syncLibrarySettled || syncLibraryDetailed)(nextMyAnimes, null, { isCurrent }); }
        catch (error) { result = { status: 'error', detail: error?.message || String(error) }; }
        if (!isCurrent()) return { status: 'superseded' };
        if (result.status === 'pending' || result.status === 'superseded') {
          showToast(t('pages.animeDetails.page.aliasesSavedPending'), 'info');
          return { status: 'pending' };
        }
        if (result.status !== 'success') return { status: 'sync_failed', message: getAliasSyncError(result) };
        showToast(t('pages.animeDetails.page.diskNamesUpdated'), 'success');
        return { status: 'saved' };
      } catch (error) {
        if (!isCurrent()) return { status: 'superseded' };
        if (prepared && !persisted) throw new Error(t('pages.animeDetails.page.aliasSaveError', { detail: error.message || String(error) }));
        throw error;
      } finally { diskAliasesLockRef.current = false; }
    },
    [animeId, routeKey, data.folderPath, setMyAnimes, syncLibraryDetailed, syncLibrarySettled, showToast, t],
  );

  const apiTotal = Math.max(
    mainAnime?.totalEpisodes || 0,
    getReleasedEpisodeCount(mainAnime),
    mainAnime?.episodeList?.length || 0,
  );
  const episodes = useMemo(
    () => buildVisibleEpisodeNumbers({ apiTotal, files: animeFilesData.files }),
    [apiTotal, animeFilesData.files],
  );
  const fileMatchAnime = useMemo(() => ({
    title: mainAnime?.title,
    title_english: mainAnime?.title_english,
    synonyms: mainAnime?.synonyms,
  }), [mainAnime?.title, mainAnime?.title_english, mainAnime?.synonyms]);
  const isInLibrary = Boolean(mainAnime?.isInLibrary);
  const episodeFileMap = useMemo(() => {
    if (!isInLibrary && !folderName) return new Map();
    return buildEpisodeFileMap({ episodes, files: animeFilesData.files, mainAnime: fileMatchAnime, folderName });
  }, [episodes, animeFilesData.files, fileMatchAnime, isInLibrary, folderName]);
  const deletableEpisodeEntries = useMemo(
    () =>
      episodes
        .map((epNum) => ({
          epNum,
          files: (episodeFileMap.get(epNum) || []).filter((file) => !file.isDownloading && isVideoFileName(file.path)),
        }))
        .filter((entry) => entry.files.length > 0),
    [episodes, episodeFileMap],
  );
  const deletableEpisodeNumbers = useMemo(
    () => deletableEpisodeEntries.map((entry) => entry.epNum),
    [deletableEpisodeEntries],
  );
  const canDeleteFiles = Boolean(mainAnime?.isInLibrary) && deletableEpisodeNumbers.length > 0;

  const persistCleanupResolution = useCallback(async (scope, expected, resolution) => {
    let applied = false;
    const saved = await setMyAnimes((prev, state) => {
      const current = prev[scope.animeId];
      if (normalizeLibraryRoot(state.folderPath) !== scope.root || recheckRootRef.current.revision !== scope.revision ||
          current?.completionCleanup?.id !== scope.cycleId || current.completionCleanup.resolution !== expected) return prev;
      applied = true;
      return { ...prev, [scope.animeId]: { ...current, completionCleanup: { ...current.completionCleanup, resolution } } };
    }, { awaitSave: true });
    const entry = saved?.[scope.animeId];
    const changed = applied && entry?.completionCleanup?.id === scope.cycleId && entry.completionCleanup.resolution === resolution &&
      normalizeLibraryRoot(availabilityRef.current.root) === scope.root && recheckRootRef.current.revision === scope.revision;
    if (changed && isMountedRef.current && routeRef.current === scope.route) setAnime(entry);
    return changed;
  }, [setMyAnimes]);

  const dismissCleanup = useCallback(async () => {
    if (cleanupLockRef.current || !animeId || !mainAnime?.completionCleanup?.id) return;
    cleanupLockRef.current = true;
    setIsDismissingCleanup(true);
    const scope = { animeId, cycleId: mainAnime.completionCleanup.id, root: normalizeLibraryRoot(data.folderPath), revision: recheckRootRef.current.revision, route: routeKey };
    const hadFocus = document.activeElement === cleanupDismissRef.current;
    try {
      if (!await persistCleanupResolution(scope, 'pending', 'dismissed')) return;
      if (hadFocus && isMountedRef.current && routeRef.current === scope.route && (document.activeElement === cleanupDismissRef.current || document.activeElement === document.body)) mainContentRef.current?.focus({ preventScroll: true });
      showToast(t('pages.animeDetails.page.noticeDismissed'), 'info', 8000, { action: { label: t('pages.animeDetails.page.undo'), onClick: async () => {
        try {
          if (!await persistCleanupResolution(scope, 'dismissed', 'pending')) showToast(t('pages.animeDetails.page.cleanupRestoreChanged'), 'warn');
        } catch { showToast(t('pages.animeDetails.page.cleanupRestoreError'), 'error'); }
      } } });
    } catch {
      showToast(t('pages.animeDetails.page.dismissSaveError'), 'error', 8000, { action: { label: t('pages.animeDetails.page.retry'), onClick: () => void dismissCleanup() } });
    } finally {
      cleanupLockRef.current = false;
      if (isMountedRef.current) setIsDismissingCleanup(false);
    }
  }, [animeId, mainAnime?.completionCleanup?.id, data.folderPath, routeKey, persistCleanupResolution, showToast, t]);

  const cleanupRootRevision = recheckRootRef.current.revision;
  const onAllEpisodesDeleted = useCallback(async ({ animeId: deletedId, completionId, folderPath }) => {
    if (!completionId) return;
    const scope = { animeId: deletedId, cycleId: completionId, root: normalizeLibraryRoot(folderPath), revision: cleanupRootRevision, route: routeKey };
    const save = async () => {
      try {
        return await persistCleanupResolution(scope, 'pending', 'cleaned');
      } catch {
        showToast(t('pages.animeDetails.page.cleanupCloseError'), 'error', 8000, { action: { label: t('pages.animeDetails.page.retry'), onClick: () => void save() } });
        return false;
      }
    };
    return await save();
  }, [persistCleanupResolution, showToast, cleanupRootRevision, routeKey, t]);

  const selectableEpisodeSet = useMemo(() => {
    const valid = new Set(episodes.filter((epNum) => Number.isFinite(epNum) && epNum >= 0));
    for (const epNum of episodeFileMap.keys()) {
      if (Number.isFinite(epNum) && epNum >= 0) valid.add(epNum);
    }
    for (const epNum of mainAnime?.watchedEpisodes || []) {
      const numeric = Number(epNum);
      if (Number.isFinite(numeric) && numeric >= 0) valid.add(numeric);
    }
    for (const epKey of Object.keys(mainAnime?.episodeRatings || {})) {
      const numeric = Number(epKey);
      if (Number.isFinite(numeric) && numeric >= 0) valid.add(numeric);
    }
    for (const entry of mainAnime?.watchHistory || []) {
      const numeric = Number(entry?.episode);
      if (Number.isFinite(numeric) && numeric >= 0) valid.add(numeric);
    }
    return valid;
  }, [episodes, episodeFileMap, mainAnime?.watchedEpisodes, mainAnime?.episodeRatings, mainAnime?.watchHistory]);

  useEffect(() => {
    if (!isInLibrary) {
      setSelectedDeleteEpisodes((prev) => (prev.length > 0 ? [] : prev));
      return;
    }
    setSelectedDeleteEpisodes((prev) => {
      const next = prev.filter((epNum) => selectableEpisodeSet.has(epNum));
      return next.length === prev.length && next.every((value, index) => value === prev[index])
        ? prev
        : next;
    });
  }, [isInLibrary, selectableEpisodeSet]);

  const closeDeleteSelectionMode = useCallback(() => {
    setSelectedDeleteEpisodes((prev) => (prev.length > 0 ? [] : prev));
  }, []);

  const handleUnlinkOnEmpty = useCallback(async () => {
    if (!animeId) return null;
    const root = normalizeLibraryRoot(data.folderPath);
    const revision = recheckRootRef.current.revision;
    const cycleId = mainAnime?.completionCleanup?.id;
    const linkedIdentity = normalizeFolderIdentity(mainAnime?.folderName);
    const linkedKind = mainAnime?.linkedFolderKind;
    const route = routeKey;
    let applied = false;
    const nextMyAnimes = await setMyAnimes((prev, state) => {
      const current = prev[animeId];
      if (!isLibraryAvailable(root) || normalizeLibraryRoot(state.folderPath) !== root ||
          recheckRootRef.current.revision !== revision || !current ||
          current.completionCleanup?.id !== cycleId || normalizeFolderIdentity(current.folderName) !== linkedIdentity || current.linkedFolderKind !== linkedKind) return prev;
      applied = true;
      return { ...prev, [animeId]: unlinkAnimeFolder(current) };
    }, { awaitSave: true });
    if (!applied) return null;
    if (isMountedRef.current && routeRef.current === route && recheckRootRef.current.revision === revision &&
        availabilityRef.current.root === root) setAnime(nextMyAnimes[animeId]);
    return nextMyAnimes;
  }, [animeId, data.folderPath, isLibraryAvailable, setMyAnimes, mainAnime?.folderName, mainAnime?.completionCleanup?.id, mainAnime?.linkedFolderKind, routeKey, setAnime]);

  const { requestDeleteEpisodes, isDeletingFiles } = useDeleteEpisodes({
    folderPath: data.folderPath,
    animeId,
    scopeKey: JSON.stringify([libraryScopeReady ? routeKey : null, normalizeLibraryRoot(data.folderPath), recheckRootRef.current.revision, mainAnime?.completionCleanup?.id, mainAnime?.folderName ? JSON.stringify([mainAnime?.linkedFolderKind || null, normalizeFolderIdentity(mainAnime.folderName)]) : '']),
    onAllEpisodesDeleted,
    deletableEpisodeEntries,
    animeFilesDataFiles: animeFilesData.files,
    anime: mainAnime,
    linkedFolder,
    deleteToTrash: data.settings?.deleteToTrash !== false,
    onUnlinkFolder: handleUnlinkOnEmpty,
    performSync,
    showInfoModal,
    showToast,
    setConfirmModal,
    setSelectedDeleteEpisodes,
    closeDeleteSelectionMode,
    isLibraryAvailable,
  });

  const libraryNotice = resolveAnimeLibraryNotice({
    anime: mainAnime?.isInLibrary ? mainAnime : null, libraryAvailability,
    libraryScopeReady: libraryScopeReady && !storeLoading, isDeletingFiles,
    isScanError: Boolean(localFilesScanError), hasLocalFiles, hasDeletableFiles: canDeleteFiles,
    linkedFolder, candidateFolders, suggestedFolder,
    suggestedFolderLabel: suggestedFolder || candidateFolders[0] ? buildSuggestedLinkLabel(suggestedFolder || candidateFolders[0]) : '',
    preference: data.settings?.completionCleanupPrompt,
  });

  const handleDeleteAllFiles = useCallback(() => {
    requestDeleteEpisodes(deletableEpisodeNumbers, { mode: 'all' });
  }, [deletableEpisodeNumbers, requestDeleteEpisodes]);

  const handleDeleteEpisodeFile = useCallback((epNum, file) => {
    if (!file?.path) return;
    requestDeleteEpisodes([epNum], { filePaths: [file.path] });
  }, [requestDeleteEpisodes]);

  const openablePhysicalFolderPath =
    availableFolder?.physicalPath && !availableFolder?.isMissing && !availableFolder?.isRootFile
      ? availableFolder.physicalPath
      : null;

  const handleOpenAnimeFolder = useCallback(async () => {
    if (!openablePhysicalFolderPath || !data.folderPath) return;
    const result = await openLibraryFolder(openablePhysicalFolderPath, data.folderPath);
    if (!result?.ok && isMountedRef.current) {
      showToast(result?.error || t('pages.animeDetails.page.openFolderError'), 'warn');
    }
  }, [openablePhysicalFolderPath, data.folderPath, showToast, t]);

  const airingReminderEnabled = Boolean(
    animeId && data.settings?.airingReminders?.[String(animeId)]?.enabled,
  );

  const handleToggleAiringReminder = useCallback(async () => {
    if (!animeId || typeof setSettings !== 'function') return;
    const key = String(animeId);
    let nextEnabled = false;
    try {
      await setSettings((prev) => {
        const currentMap = prev?.airingReminders || {};
        const existing = currentMap[key] || {};
        nextEnabled = !existing.enabled;
        return {
          ...prev,
          airingReminders: {
            ...currentMap,
            [key]: {
              ...existing,
              enabled: nextEnabled,
            },
          },
        };
      });
      if (isMountedRef.current) {
        showToast(
          nextEnabled
            ? t('pages.animeDetails.page.reminderEnabledToast')
            : t('pages.animeDetails.page.reminderDisabledToast'),
          'info',
        );
      }
    } catch (error) {
      console.warn('[AnimeDetails] Error guardando recordatorio de emision:', error);
    }
  }, [animeId, setSettings, showToast, t]);

  const buildTorrentShortcutQuery = useCallback(() => {
    const candidates = [
      mainAnime?.torrentSearchTerm,
      mainAnime?.torrentAlias,
      mainAnime?.torrentTitle,
      mainAnime?.title,
    ];

    for (const candidate of candidates) {
      const rawValue = String(candidate || '').trim();
      if (!rawValue) continue;

      const cleanValue = extractBaseTitle(rawValue).trim() || rawValue;
      if (cleanValue) return cleanValue;
    }

    return '';
  }, [mainAnime]);

  const handleSearchTorrent = useCallback(() => {
    if (!mainAnime) return;

    const query = buildTorrentShortcutQuery();
    const targetFansub = effectiveTorrentFansub || 'general';
    const fansubConfig =
      targetFansub === 'general' ? null : getFansubConfig(data.settings, targetFansub);

    navigate('/torrents', {
      state: {
        activeTab: targetFansub,
        activeQuery: query,
        searchInput: query,
        langMode: fansubConfig?.language === 'es' ? 'es' : 'en',
        malId: animeId,
        animeTitle: mainAnime.title,
      },
    });
  }, [
    animeId,
    buildTorrentShortcutQuery,
    data.settings,
    effectiveTorrentFansub,
    mainAnime,
    navigate,
  ]);

  const handleReplaceEpisodeSelection = useCallback((epNums) => {
    setSelectedDeleteEpisodes(epNums);
  }, []);

  const handleClearEpisodeSelection = useCallback(() => {
    setSelectedDeleteEpisodes([]);
  }, []);

  const handleBatchToggleWatched = useCallback(
    async (episodeNumbers, markWatched) => {
      if (!mainAnime || !animeId || episodeNumbers.length === 0) return;

      const previousWatched = Array.isArray(mainAnime.watchedEpisodes)
        ? [...mainAnime.watchedEpisodes]
        : [];
      const changedEpisodes = episodeNumbers.filter((ep) =>
        markWatched ? !previousWatched.includes(ep) : previousWatched.includes(ep),
      );

      const snapshotFields = [
        'watchedEpisodes',
        'watchHistory',
        'lastEpisodeWatched',
        'userStatus',
        'completedAt',
        'completionCleanup',
      ];
      const previousSnapshot = {};
      for (const field of snapshotFields) {
        if (Object.hasOwn(mainAnime, field)) {
          previousSnapshot[field] = Array.isArray(mainAnime[field])
            ? [...mainAnime[field]]
            : mainAnime[field];
        }
      }

      const watchedAt = new Date().toISOString();
      let updated = mainAnime;

      episodeNumbers.forEach((epNum) => {
        updated = updateAnimeWatchProgress(updated, epNum, { markWatched, watchedAt });
      });

      if (updated === mainAnime || changedEpisodes.length === 0) return;

      await setMyAnimes((prev) => mergeUpdatedAnimePreservingUserData(prev, animeId, updated));
      setAnime(updated);
      syncSessionBatch(animeId, episodeNumbers, markWatched);
      setContextMenu(null);
      handleClearEpisodeSelection();

      showToast(
        t(
          markWatched
            ? 'pages.animeDetails.page.batchMarkedWatched'
            : 'pages.animeDetails.page.batchMarkedUnwatched',
          { count: changedEpisodes.length },
        ),
        'success',
        6000,
        {
          title: getPreferredAnimeTitle(mainAnime, titleLanguage, t('pages.animeDetails.page.seriesFallback')),
          poster: mainAnime.coverImage || mainAnime.images?.jpg?.large_image_url || '',
          action: {
            label: t('pages.animeDetails.page.undo'),
            onClick: async () => {
              let restoredEntry = null;
              await setMyAnimes((prev) => {
                const current = prev[animeId];
                if (!current) return prev;
                restoredEntry = {
                  ...current,
                  lastUpdated: new Date().toISOString(),
                };
                for (const field of snapshotFields) {
                  if (Object.hasOwn(previousSnapshot, field)) {
                    restoredEntry[field] = previousSnapshot[field];
                  } else {
                    delete restoredEntry[field];
                  }
                }
                return { ...prev, [animeId]: restoredEntry };
              });
              if (restoredEntry && isMountedRef.current) {
                setAnime(restoredEntry);
              }
              syncSessionBatch(animeId, changedEpisodes, !markWatched);
            },
          },
        },
      );
    },
    [
      animeId,
      mainAnime,
      setMyAnimes,
      setAnime,
      setContextMenu,
      handleClearEpisodeSelection,
      syncSessionBatch,
      showToast,
      t,
      titleLanguage,
    ],
  );

  const cleanedSynopsis = useMemo(() => cleanSynopsis(mainAnime?.synopsis), [mainAnime?.synopsis]);

  const relationsContent = useMemo(() => (
    mainAnime?.relations?.length > 0 ? (
      <RelatedAnimeSection
        relations={mainAnime.relations}
        myAnimes={data?.myAnimes}
        onNavigate={handleNavigateRelation}
      />
    ) : null
  ), [mainAnime?.relations, data?.myAnimes, handleNavigateRelation]);

  const containerRef = useRef(null);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    if (mainAnime?.color) {
      el.style.setProperty('--anime-accent', mainAnime.color);
    } else {
      el.style.removeProperty('--anime-accent');
    }
    return () => {
      el.style.removeProperty('--anime-accent');
    };
  }, [mainAnime?.color]);

  const areAllWatched = useMemo(() => {
    if (!mainAnime?.watchedEpisodes?.length || !episodes.length) return false;
    return episodes.every((epNum) => mainAnime.watchedEpisodes.includes(epNum));
  }, [mainAnime?.watchedEpisodes, episodes]);

  const identifiedAnime = Boolean(animeId && mainAnime && !mainAnime.isUnknown);
  const trackedMode = Boolean(mainAnime?.isInLibrary);

  const captureModeSnapshot = useCallback(() => {
    const intent = modeIntentRef.current;
    const timing = intent?.timing;
    markTiming(timing, 'captureStart');
    if (intent?.identity !== routeKey || intent.targetTracked !== trackedMode || !intent.pointer ||
      reducedMotionRef.current) {
      markTiming(timing, 'captureEnd');
      cancelModeAnimations();
      modeIntentRef.current = null;
      finishMainTiming(timing, 'no-animation');
      return null;
    }

    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const targets = [
      ['content', mainContentRef.current],
      ...Array.from(containerRef.current?.querySelectorAll('[data-anime-mode-controls]') || [])
        .map((target) => ['controls', target]),
      ...Array.from(containerRef.current?.querySelectorAll('[data-anime-follow-action]') || [])
        .map((target) => ['action', target]),
    ].filter(([, target]) => target && typeof target.animate === 'function');
    if (!targets.length) {
      markTiming(timing, 'captureEnd');
      cancelModeAnimations();
      modeIntentRef.current = null;
      finishMainTiming(timing, 'no-animation');
      return null;
    }

    try {
      const records = [];
      for (const [key, target] of targets) {
        const rect = target.getBoundingClientRect();
        const computed = window.getComputedStyle(target);
        const style = {
          opacity: computed.opacity,
          transform: computed.transform === 'none' ? 'translateY(0)' : computed.transform,
        };
        const visible = rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 &&
          rect.left < viewportWidth && rect.top < viewportHeight;
        records.push({
          key,
          target,
          rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
          style,
          wasAnimated: modeAnimationsRef.current.has(target),
          clone: visible ? target.cloneNode(true) : null,
        });
      }
      cancelModeAnimations();
      modeIntentRef.current = null;
      markTiming(timing, 'captureEnd');
      return { identity: routeKey, intentTarget: trackedMode, direction: trackedMode ? 1 : -1, records, timing };
    } catch {
      markTiming(timing, 'captureEnd');
      cancelModeAnimations();
      modeIntentRef.current = null;
      finishMainTiming(timing, 'snapshot-error');
      return null;
    }
  }, [routeKey, trackedMode, cancelModeAnimations]);

  const playModeSnapshot = useCallback((snapshot) => {
    const timing = snapshot?.timing;
    markTiming(timing, 'playStart');
    if (!snapshot || snapshot.identity !== routeKey || snapshot.intentTarget !== trackedMode ||
      reducedMotionRef.current) {
      markTiming(timing, 'playEnd');
      finishMainTiming(timing, 'no-animation');
      return;
    }

    const nextTargets = new Map([
      ['content', mainContentRef.current],
      ...Array.from(containerRef.current?.querySelectorAll('[data-anime-mode-controls]') || [])
        .map((target) => ['controls', target]),
      ...Array.from(containerRef.current?.querySelectorAll('[data-anime-follow-action]') || [])
        .map((target) => ['action', target]),
    ]);
    const direction = snapshot.direction;
    const easing = 'cubic-bezier(.23,1,.32,1)';
    const animate = (target, frames, options) => {
      if (!target || typeof target.animate !== 'function') return;
      const animation = target.animate(frames, options);
      modeAnimationsRef.current.set(target, animation);
      const cleanup = () => {
        if (modeAnimationsRef.current.get(target) !== animation) return;
        modeAnimationsRef.current.delete(target);
        animation.onfinish = null;
        animation.oncancel = null;
        if (modeSnapshotHostsRef.current.has(target)) {
          target.remove();
          modeSnapshotHostsRef.current.delete(target);
          if (!modeSnapshotHostsRef.current.size && modeSnapshotListenersRef.current) {
            window.removeEventListener('scroll', cancelModeAnimations, true);
            window.removeEventListener('resize', cancelModeAnimations);
            modeSnapshotListenersRef.current = false;
          }
        }
      };
      animation.onfinish = cleanup;
      animation.oncancel = cleanup;
    };

    try {
      const containerStyle = window.getComputedStyle(containerRef.current);
      const newRects = new Map();
      for (const [key, target] of nextTargets) {
        if (target) newRects.set(key, target.getBoundingClientRect());
      }
      for (const record of snapshot.records) {
        const { key, rect, style, clone } = record;
        const target = nextTargets.get(key);
        if (clone && rect.width > 0 && rect.height > 0) {
          clone.querySelectorAll('[id]').forEach((node) => node.removeAttribute('id'));
          clone.removeAttribute('id');
          clone.querySelectorAll('[autofocus]').forEach((node) => node.removeAttribute('autofocus'));
          clone.removeAttribute('autofocus');
          clone.querySelectorAll('a,button,input,select,textarea,[tabindex]').forEach((node) => {
            node.setAttribute('tabindex', '-1');
          });
          if (clone.matches('a,button,input,select,textarea,[tabindex]')) {
            clone.setAttribute('tabindex', '-1');
          }
          clone.style.margin = '0';
          clone.style.width = `${rect.width}px`;
          const host = document.createElement('div');
          host.className = styles.modeSnapshot;
          host.setAttribute('aria-hidden', 'true');
          host.inert = true;
          Object.assign(host.style, {
            left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`,
            font: containerStyle.font, color: containerStyle.color,
          });
          const accent = containerStyle.getPropertyValue('--anime-accent');
          if (accent) host.style.setProperty('--anime-accent', accent);
          host.appendChild(clone);
          document.body.appendChild(host);
          modeSnapshotHostsRef.current.add(host);
          animate(host, key === 'action' && newRects.get(key) ? [
            { opacity: style.opacity, transform: 'translate(0, 0)' },
            { opacity: 0, transform: `translate(${newRects.get(key).left - rect.left}px, ${newRects.get(key).top - rect.top}px)` },
          ] : [
            { opacity: style.opacity, transform: 'translateY(0)' },
            { opacity: 0, transform: `translateY(${-direction * 6}px)` },
          ], { duration: key === 'action' ? 180 : 140, easing });
        }

        if (!target || typeof target.animate !== 'function') continue;
        const currentRect = newRects.get(key);
        if (!currentRect || currentRect.width <= 0 || currentRect.height <= 0) continue;
        if (key === 'action') {
          const deltaX = rect.left - currentRect.left;
          const deltaY = rect.top - currentRect.top;
          animate(target, [
            { opacity: 0, transform: `translate(${deltaX}px, ${deltaY}px)` },
            { opacity: 1, transform: 'translate(0, 0)' },
          ], { duration: 280, easing });
        } else {
          animate(target, [
            { opacity: record.wasAnimated ? style.opacity : 0, transform: record.wasAnimated ? style.transform : `translateY(${direction * 10}px)` },
            { opacity: 1, transform: 'translateY(0)' },
          ], {
            duration: 220,
            delay: key === 'controls' ? 60 : 40,
            fill: 'backwards',
            easing,
          });
        }
      }
      const recordedKeys = new Set(snapshot.records.map(({ key }) => key));
      for (const [key, target] of nextTargets) {
        if (recordedKeys.has(key) || !target || typeof target.animate !== 'function') continue;
        const rect = target.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0 || rect.right <= 0 || rect.bottom <= 0 ||
          rect.left >= window.innerWidth || rect.top >= window.innerHeight) continue;
        animate(target, [
          { opacity: 0, transform: `translateY(${direction * 6}px)` },
          { opacity: 1, transform: 'translateY(0)' },
        ], {
          duration: 220,
          delay: key === 'controls' ? 60 : 40,
          fill: 'backwards',
          easing,
        });
      }
      if (modeSnapshotHostsRef.current.size && !modeSnapshotListenersRef.current) {
        window.addEventListener('scroll', cancelModeAnimations, { capture: true, passive: true });
        window.addEventListener('resize', cancelModeAnimations);
        modeSnapshotListenersRef.current = true;
      }
    } catch {
      cancelModeAnimations();
    }
    markTiming(timing, 'playEnd');
    finishMainTiming(timing, 'played');
  }, [routeKey, trackedMode, cancelModeAnimations]);

  useLayoutEffect(() => {
    const previous = modeObservationRef.current;
    if (!previous || previous.identity !== routeKey || previous.ready !== identifiedAnime) {
      cancelModeAnimations();
      modeObservationRef.current = { identity: routeKey, ready: identifiedAnime };
      modeIntentRef.current = null;
    }
  }, [routeKey, identifiedAnime, cancelModeAnimations]);

  const hasOpenDetailsModal = Boolean(confirmModal || pendingSuggestion || showLinkFolderModal || showAliasModal ||
    showDiskAliasesModal || showSearchApiModal || torrentModalOpen);

  useLayoutEffect(() => {
    if (hasOpenDetailsModal && (modeAnimationsRef.current.size || modeSnapshotHostsRef.current.size)) {
      cancelModeAnimations();
    }
  }, [hasOpenDetailsModal, cancelModeAnimations]);

  useLayoutEffect(() => {
    const pending = followFocusRef.current;
    if (!pending || pending.identity !== routeKey || isAdding || isRemoving || confirmModal) return;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected && active !== pending.origin) {
      followFocusRef.current = null;
      return;
    }
    const target = containerRef.current?.querySelector('[data-anime-follow-action]');
    followFocusRef.current = null;
    if (target?.isConnected && !target.disabled) target.focus({ preventScroll: true });
  }, [routeKey, isAdding, isRemoving, confirmModal]);

  if ((animeLoading || loadingDetails) && !mainAnime) {
    return (
      <div className={styles.loadingContainer}>
        <LoadingSpinner size={60} />
      </div>
    );
  }

  if (!mainAnime) {
    return <div className={styles.container}>{t('pages.animeDetails.page.notFound')}</div>;
  }

  return (
    <div
      className={`${styles.container} ${hasBackdropHost ? styles.containerWithHost : ''}`.trim()}
      ref={containerRef}
      data-has-host={hasBackdropHost ? 'true' : undefined}
    >
      <AnimeDetailsBackground image={mainAnime?.bannerImage || mainAnime?.coverImage || null} />
      <AnimeHeader
        anime={mainAnime}
        title={getPreferredAnimeTitle(mainAnime, titleLanguage, mainAnime?.title || '')}
        type={mainAnime?.type}
        year={mainAnime?.year}
        status={mainAnime?.status}
        episodesCount={episodes.length}
        isLocal={isLocalFolder}
        localFilesCount={animeFilesData.files.length}
        localMetadata={localMetadata}
        navigationRef={setNavigationTarget}
      />

      <div className={styles.bodySurface}>
        <div className={styles.contentLayout}>
          {isLocalFolder && <AnimeSidebar mainAnime={mainAnime} isLocal onAdd={handleAddToLibraryBtnClick} />}
          {isLocalFolder ? (
            <div className={styles.mainContent}>
              <h2 className={styles.episodesTitle}>{t('pages.animeDetails.page.localEpisodes')}</h2>
              {localFolderChoices.length > 1 && <div className={styles.episodesEmptyState} role="status">
                <p>{t('pages.animeDetails.page.multipleLocationsPrompt')}</p>
                {localFolderChoices.map(folder => <button key={folder.groupId} type="button" onClick={() => navigate(`${location.pathname}?folder=${encodeURIComponent(folder.folderName)}&groupId=${encodeURIComponent(folder.groupId)}${shouldResolveFolder ? '&resolve=1' : ''}`)}>
                  {folder.isRootFile ? t('pages.animeDetails.page.rootFilesLabel') : t('pages.animeDetails.page.physicalFolderLabel')}: {folder.physicalPath || folder.folderName}
                </button>)}
              </div>}

              {isSyncingLocalFiles && animeFilesData.files.length === 0 && (
                <p className={styles.episodesEmptyState} role="status">{t('pages.animeDetails.page.updatingLocalFiles')}</p>
              )}
              {localFilesScanError && (
                <p className={styles.episodesEmptyState} role="status">{t('pages.animeDetails.page.localFilesStaleWarn')}</p>
              )}
              {!linkedFolder && localFolderChoices.length <= 1 && !isSyncingLocalFiles && !localFilesScanError && (
                <p className={styles.episodesEmptyState}>{t('pages.animeDetails.page.localFolderUnavailable')}</p>
              )}
              {linkedFolder && animeFilesData.files.length === 0 && !isSyncingLocalFiles && !localFilesScanError && (
                <p className={styles.episodesEmptyState}>{t('pages.animeDetails.page.noFilesInFolder')}</p>
              )}
              {animeFilesData.files.length > 0 && !hasValidLocalPlayer && (
                <div className={styles.localPlayerWarnRow}>
                  <p className={styles.episodesEmptyState}>{t('pages.animeDetails.page.configurePlayerWarn')}</p>
                  <button
                    type="button"
                    className={styles.inlineConfigurePlayerBtn}
                    onClick={() => navigate('/configuration#playback')}
                  >
                    {t('pages.animeDetails.page.configurePlayerBtn')}
                  </button>
                </div>
              )}
              {localLaunchingPath && (
                <p className={styles.episodesEmptyState} role="status">{t('pages.animeDetails.page.openingLocalFile')}</p>
              )}
              <EpisodeList
                isActive
                mainAnime={mainAnime}
                episodes={episodes}
                episodeFileMap={episodeFileMap}
                torrentData={EMPTY_EPISODES}
                playingEp={playingEp}
                handlePlayEpisode={handlePlayEpisode}
                handlePlayLocalFile={handlePlayLocalFile}
                playbackDisabled={!hasValidLocalPlayer || Boolean(localLaunchingPath)}
                localFiles={animeFilesData.files}
                folderName={folderName}
                handleContextMenu={handleContextMenu}
                principalFansub={principalFansub}
                activeFansub={effectiveTorrentFansub}
                setTorrentModalItems={setTorrentModalItems}
                setTorrentModalEpisode={setTorrentModalEpisode}
                setTorrentModalOpen={setTorrentModalOpen}
                canManageFiles={false}
                selectedEpisodes={EMPTY_EPISODES}
                onReplaceEpisodeSelection={handleReplaceEpisodeSelection}
                onClearEpisodeSelection={handleClearEpisodeSelection}
                onRateEpisode={undefined}
              />
            </div>
          ) : <ModeTransitionBoundary
            identity={routeKey}
            ready={identifiedAnime}
            tracked={trackedMode}
            capture={captureModeSnapshot}
            play={playModeSnapshot}
          ><>
          <AnimeSidebar
            animeId={animeId}
            isInLibrary={Boolean(mainAnime?.isInLibrary)}
            mainAnime={mainAnime}
            linkedFolder={availableFolder || (linkedFolder?.isMissing ? linkedFolder : null)}
            hasLocalFiles={hasLocalFiles || hasDetectedLocalFiles}
            isAdding={isAdding}
            isRemoving={isRemoving}
            effectiveTorrentFansub={effectiveTorrentFansub}
            onAdd={handleAddToLibraryBtnClick}
            onRemove={handleRemoveFromLibrary}
            onSearchTorrent={handleSearchTorrent}
            canSearchTorrent={Boolean(mainAnime)}
            onToggleAllWatched={() => handleToggleAllWatched(!areAllWatched)}
            canToggleAllWatched={getReleasedEpisodeCount(mainAnime) > 0}
            areAllWatched={areAllWatched}
            libraryNotice={libraryNotice?.kind === 'completion_cleanup' ? null : libraryNotice}
            onLinkFolder={mainAnime?.isInLibrary ? () => { if (captureTrackedLinkScope()) setShowLinkFolderModal(true); } : handleLinkAndAddRequest}
            onOpenFolder={openablePhysicalFolderPath ? handleOpenAnimeFolder : undefined}
            onEditAlias={() => setShowAliasModal(true)}
            onManageDiskAliases={() => setShowDiskAliasesModal(true)}
            onUnlink={handleUnlinkAnime}
            isUnlinking={isUnlinking}
            onDeleteFiles={handleDeleteAllFiles}
            canDeleteFiles={canDeleteFiles}
            onChangeStatus={handleChangeStatus}
            airingReminderEnabled={airingReminderEnabled}
            onToggleAiringReminder={handleToggleAiringReminder}
            onRefreshMetadata={handleRefreshMetadata}
            isRefreshingMetadata={isRefreshingMetadata}
          />
          <div className={styles.mainContent} ref={mainContentRef} tabIndex={-1}>
            {mainAnime.isInLibrary && libraryNotice && (
              <AnimeFolderNotice
                libraryNotice={libraryNotice}
                actions={libraryNotice.kind === 'completion_cleanup' ? [
                  { label: t('pages.animeDetails.page.reviewFiles'), onClick: handleDeleteAllFiles, disabled: isDismissingCleanup || isDeletingFiles },
                  { label: t('pages.animeDetails.page.notNow'), onClick: dismissCleanup, disabled: isDismissingCleanup || isDeletingFiles, ref: cleanupDismissRef },
                ] : libraryNotice.kind === 'empty' ? [
                  { label: t('pages.animeDetails.page.reviewLinkedFolder'), onClick: handleRecheckFolder, disabled: isRechecking },
                ] : ['missing', 'ambiguous'].includes(libraryNotice.kind) ? [
                  { label: showRecheckProgress ? t('pages.animeDetails.page.checking') : t('pages.animeDetails.page.recheck'), onClick: handleRecheckFolder, disabled: isRechecking },
                  { label: t('pages.animeDetails.page.chooseOtherFolder'), onClick: () => { if (captureTrackedLinkScope()) { setSuggestedChoices(null); setShowLinkFolderModal(true); } }, disabled: isRechecking },
                  { label: t('pages.animeDetails.page.unlinkBtn'), onClick: handleUnlinkAnime, disabled: isUnlinking || isRechecking },
                ] : libraryNotice.kind === 'unavailable' ? [
                  { label: showRecheckProgress ? t('pages.animeDetails.page.checking') : t('pages.animeDetails.page.recheck'), onClick: handleRecheckFolder, disabled: isRechecking },
                ] : undefined}
                onAction={() => { if (captureTrackedLinkScope()) { if (suggestedFolder) setPendingSuggestion(suggestedFolder); else setShowLinkFolderModal(true); } }}
              />
            )}

            {!mainAnime.isInLibrary ? (
              <AnimeInformation
                anime={mainAnime}
                synopsis={cleanedSynopsis}
                relationsContent={relationsContent}
              />
            ) : (
              <>
                <AnimeDetailsTabs
                  key={animeId}
                  animeId={animeId}
                  navigationTarget={navigationTarget}
                  showRatings={Boolean(mainAnime?.malId)}
                  activeTab={activeTab}
                  onTabChange={handleTabChange}
                  initialTab={isRatingRoute || hasRequestedRatingEpisode ? 'ratings' : 'episodes'}
                  episodesContent={
                    <EpisodeList
                      isActive={activeTab === 'episodes'}
                      mainAnime={mainAnime}
                      episodes={episodes}
                      episodeFileMap={episodeFileMap}
                      torrentData={torrentData}
                      playingEp={playingEp}
                      handlePlayEpisode={handlePlayEpisode}
                      handleContextMenu={handleContextMenu}
                      principalFansub={principalFansub}
                      activeFansub={effectiveTorrentFansub}
                      setTorrentModalItems={setTorrentModalItems}
                      setTorrentModalEpisode={setTorrentModalEpisode}
                      setTorrentModalOpen={setTorrentModalOpen}
                      canManageFiles={Boolean(mainAnime?.isInLibrary)}
                      selectedEpisodes={selectedDeleteEpisodes}
                      deletableEpisodeNumbers={deletableEpisodeNumbers}
                      onReplaceEpisodeSelection={handleReplaceEpisodeSelection}
                      onClearEpisodeSelection={handleClearEpisodeSelection}
                      onBatchToggleWatched={handleBatchToggleWatched}
                      onBatchDeleteEpisodes={(epNums) => {
                        const deletable = (epNums || []).filter((epNum) => deletableEpisodeNumbers.includes(epNum));
                        requestDeleteEpisodes(deletable, { mode: 'selected' });
                      }}
                      onRateEpisode={handleRateEpisode}
                      onDeleteEpisodeFile={handleDeleteEpisodeFile}
                    />
                  }
                  infoContent={
                    <AnimeInformation
                      anime={mainAnime}
                      synopsis={cleanedSynopsis}
                      relationsContent={activeTab === 'info' ? relationsContent : null}
                    />
                  }
                  ratingsContent={<SeriesRatingPanel anime={mainAnime} active={activeTab === 'ratings'} initialEpisodeToRate={episodeToRate}/>}
                />
                {activeTab === 'episodes' && relationsContent}
              </>
            )}
          </div>
          </></ModeTransitionBoundary>}
        </div>
      </div>

      {contextMenu && (
        /* El contenedor del menu de contexto no es interactivo: los handlers
           solo evitan que el mousedown/pointerdown del menu interfiera con la
           seleccion de texto/episodios. Las acciones reales son los botones
           internos (con su propio stopPropagation). */
        // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- contenedor defensivo
        <div
          ref={contextMenuRef}
          className={styles.contextMenu}
          data-selection-context-menu
          onMouseDown={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {(() => {
            const watchedEpisodes = mainAnime?.watchedEpisodes || [];
            const selectedEpisodes = contextMenu.episodeNumbers || [];
            const allSelectedWatched =
              selectedEpisodes.length > 0 &&
              selectedEpisodes.every((epNum) => watchedEpisodes.includes(epNum));
            const markWatched = !allSelectedWatched;

            return (
              <>
                <button
                  className={styles.contextMenuItem}
                  onClick={(event) => {
                    event.stopPropagation();
                    const toggledEpisodes = selectedEpisodes.filter((epNum) =>
                      markWatched
                        ? !watchedEpisodes.includes(epNum)
                        : watchedEpisodes.includes(epNum),
                    );
                    handleBatchToggleWatched(toggledEpisodes, markWatched);
                  }}
                >
                  <CheckIcon strokeWidth={3} strokeLinecap="butt" strokeLinejoin="miter" />
                  {markWatched ? t('pages.animeDetails.page.markWatched') : t('pages.animeDetails.page.markUnwatched')}
                </button>
              </>
            );
          })()}
          {contextMenu.episodeNumbers?.some((epNum) => deletableEpisodeNumbers.includes(epNum)) && (
            <button
              className={`${styles.contextMenuItem} ${styles.contextMenuItemDanger}`}
              onClick={(event) => {
                event.stopPropagation();
                const deletable = (contextMenu.episodeNumbers || []).filter((epNum) =>
                  deletableEpisodeNumbers.includes(epNum),
                );
                requestDeleteEpisodes(deletable, { mode: 'selected' });
                setContextMenu(null);
              }}
            >
              <TrashIcon size={14} />
              {t('pages.animeDetails.page.deleteCtx')}
            </button>
          )}
        </div>
      )}

      <FolderLinkModal
        isOpen={showLinkFolderModal}
        onClose={() => {
          if (pendingLinkAndAddRef.current) {
            closeLinkAndAddSelection();
          } else {
            const manualScope = manualLinkScopeRef.current;
            if (manualScope) {
              manualLinkScopeRef.current = null;
              linkDecisionRef.current = null;
              linkRequestRef.current += 1;
            }
            setShowLinkFolderModal(false);
            setFolderSearch('');
            setSuggestedChoices(null);
            restoreLinkFocus();
          }
        }}
        isLoading={isLinkingFolder}
        folderSearch={folderSearch}
        setFolderSearch={setFolderSearch}
        filteredFolders={filteredFolders}
        onLink={(folderKey, event) => {
          if (pendingLinkAndAddRef.current) void handleConfirmLinkAndAdd(folderKey, event);
          else void handleLinkFolder(folderKey);
        }}
      />

      <SearchApiModal
        isOpen={showSearchApiModal}
        onClose={handleCloseSearchApiModal}
        query={apiSearchQuery}
        setQuery={setApiSearchQuery}
        results={apiSearchResults}
        onSearch={handleApiSearch}
        onSelect={handleLinkAndAdd}
        isLoading={isSearchingApi}
        isSaving={isLinkingApi}
      />

      {confirmModal && (
        <ConfirmModal
          isOpen={true}
          title={confirmModal.title}
          subtitle={confirmModal.subtitle}
          kicker={confirmModal.kicker}
          message={confirmModal.message}
          confirmLabel={confirmModal.confirmLabel || t('pages.animeDetails.page.confirmFallback')}
          cancelLabel={confirmModal.cancelLabel || t('pages.animeDetails.page.cancelFallback')}
          variant={confirmModal.variant || 'danger'}
          badge={confirmModal.badge}
          reasons={confirmModal.reasons}
          files={confirmModal.files || confirmModal.filesList}
          safeNote={confirmModal.safeNote}
          dangerNote={confirmModal.dangerNote}
          hideCancel={confirmModal.hideCancel}
          loadingLabel={confirmModal.loadingLabel}
          isLoading={isDeletingFiles || Boolean(confirmModal.isLinkAndAdd && isLinkingFolder)}
          returnFocusRef={confirmModal._deleteRequest ? mainContentRef : undefined}
          onConfirm={confirmModal.onConfirm}
          onCancel={confirmModal.onCancel || (() => setConfirmModal(null))}
        />
      )}

      {!confirmModal && pendingSuggestion && (
        <ConfirmModal
          isOpen={true}
          variant="primary"
          badge={t('pages.animeDetails.page.linkBadge')}
          title={t('pages.animeDetails.page.detectedFolderTitle')}
          message={t('pages.animeDetails.page.detectedFolderMsg', {
            folder: buildSuggestedLinkLabel(pendingSuggestion),
            count: pendingSuggestion.files?.length || 0,
          })}
          confirmLabel={t('pages.animeDetails.page.linkBadge')}
          cancelLabel={t('pages.animeDetails.page.cancelFallback')}
          isLoading={isLinkingFolder}
          onConfirm={handleAcceptSuggestedLink}
          onCancel={handleRejectSuggestedLink}
        />
      )}

      {showAliasModal && (
        <TorrentAliasModal
          isOpen={showAliasModal}
          onClose={() => setShowAliasModal(false)}
          initialValue={data.myAnimes[animeId]?.torrentAlias || ''}
          initialFansub={data.myAnimes[animeId]?.torrentSourceFansub || null}
          animeTitle={getPreferredAnimeTitle(mainAnime, titleLanguage, mainAnime?.title || '')}
          onError={(message) => showToast(message, 'warn')}
          onSave={async ({ alias: newAlias, torrentSourceFansub }) => {
            try {
              const updatedEntry = {
                ...(data.myAnimes[animeId] || mainAnime || {}),
                torrentAlias: newAlias,
                torrentSearchTerm: newAlias,
                torrentSourceFansub,
                lastUpdated: new Date().toISOString(),
              };

              await setMyAnimes((prev) => ({
                ...prev,
                [animeId]: updatedEntry,
              }));

              const targetFansub = torrentSourceFansub || principalFansub;
              try {
                await refreshTorrents?.(torrentSourceFansub);
              } catch (err) {
                console.error('[AnimeDetails] Error al refrescar feed de torrents:', err);
                return {
                  status: 'error',
                  message: t('pages.animeDetails.page.nyaaFeedError', { fansub: targetFansub }),
                };
              }

              const feedItems = getItemsForFansub(targetFansub);
              const queryAlias = newAlias.trim();

              if (!episodes || episodes.length === 0) {
                showToast(t('pages.animeDetails.page.torrentSourceUpdated'), 'success');
                return { status: 'success', count: 0, fansub: targetFansub };
              }

              const matchingCount = episodes.reduce((count, epNum) => {
                const avail = getEpisodeTorrentAvailability(
                  mainAnime.title,
                  mainAnime.title_english,
                  epNum,
                  feedItems,
                  targetFansub,
                  queryAlias,
                  queryAlias,
                  mainAnime.torrentTitle,
                  mainAnime.synonyms || [],
                );
                return count + (avail?.matches?.length || 0);
              }, 0);

              if (matchingCount === 0) {
                return {
                  status: 'empty',
                  message: t('pages.animeDetails.page.nyaaNoTorrents', { fansub: targetFansub }),
                };
              }

              showToast(
                t('pages.animeDetails.page.torrentSourceUpdatedCount', { count: matchingCount }),
                'success',
              );
              return { status: 'success', count: matchingCount, fansub: targetFansub };
            } catch (error) {
              console.error('[AnimeDetails] Error guardando configuración:', error);
              showToast(t('pages.animeDetails.page.torrentConfigSaveError'), 'warn');
              throw error;
            }
          }}
        />
      )}

      {showDiskAliasesModal && (
        <DiskAliasesModal
          key={`${routeKey}|${normalizeLibraryRoot(data.folderPath)}|${recheckRootRef.current.revision}`}
          identity={`${routeKey}|${normalizeLibraryRoot(data.folderPath)}`}
          isOpen={showDiskAliasesModal}
          onClose={() => setShowDiskAliasesModal(false)}
          animeTitle={getPreferredAnimeTitle(mainAnime, titleLanguage, mainAnime?.title || '')}
          folderName={mainAnime?.folderName}
          diskAliases={
            Array.isArray(mainAnime?.diskAliases)
              ? mainAnime.diskAliases
              : mainAnime?.diskAlias
                ? [mainAnime.diskAlias]
                : []
          }
          validateAliases={(aliases) => validateDiskAliases(aliases, dataMyAnimesRef.current, animeId)}
          onSave={handleSaveDiskAliases}
          onOpenLinkFolder={() => {
            setShowDiskAliasesModal(false);
            if (captureTrackedLinkScope()) setShowLinkFolderModal(true);
          }}
        />
      )}

      <TorrentDownloadModal
        isOpen={torrentModalOpen}
        onClose={() => setTorrentModalOpen(false)}
        animeTitle={getPreferredAnimeTitle(mainAnime, titleLanguage, mainAnime?.title || '')}
        items={torrentModalItems}
        malId={animeId}
        episodeNumber={torrentModalEpisode}
      />
    </div>
  );
}

function AnimeDetails() {
  const { id } = useParams();
  const [searchParams] = useSearchParams();
  const folderName = searchParams.get('folder') || '';

  const uniqueKey = `${id}-${folderName}-${searchParams.get('groupId') || ''}`;

  return <AnimeDetailsContent key={uniqueKey} />;
}

export default AnimeDetails;
