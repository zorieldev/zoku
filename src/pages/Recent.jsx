import { useMemo, useState, useCallback, useEffect, useRef, memo } from 'react';
import { useNavigate, useNavigationType, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useStore } from '../hooks/useStore';
import { useToast } from '../hooks/useToast';
import { useTitleLanguage } from '../hooks/useTitleLanguage';
import { getPreferredAnimeTitle } from '../utils/animeEntry';
import { useAnime } from '../context/AnimeContext';
import { useRecentAnimeContext } from '../context/RecentAnimeContext';
import { extractBaseTitle } from '../utils/titleIdentity';
import { useTorrent } from '../context/TorrentContext';
import { useLibrary } from '../context/LibraryContext';
import { getAvailableLinkedFolderMatch } from '../utils/libraryView';
import {
  formatRelativeDate,
  getLocalDayKey,
  isRelativeDate,
  formatTime24h,
} from '../utils/dateFormat';
import TorrentDownloadModal from '../components/ui/TorrentDownloadModal';
import TorrentSearchModal from '../components/ui/TorrentSearchModal';
import LoadingSpinner from '../components/ui/LoadingSpinner';
import RetryPanel from '../components/ui/RetryPanel';
import { usePlayback } from '../hooks/usePlayback';
import { subscribeToAniListRateLimit } from '../services/api';
import { extractEpisodeNumber } from '../utils/fileParsing';
import { getBatchEpisodeTorrentAvailability } from '../utils/torrentAvailability';
import {
  isAnimeActivelyAiring,
  isAnimeFinalEpisode,
} from '../utils/airingStatus';
import {
  buildRecentEpisodeOccurrences,
  mergeAiringMetadata,
  resolveAnimeScheduleEntry,
} from '../utils/recentEpisodes';
import { getEffectiveTorrentSourceFansub } from '../utils/torrentConfig';
import TacticalTabs from '../components/ui/TacticalTabs';
import Tooltip from '../components/ui/Tooltip';
import { BellIcon, CalendarIcon, ChevronDownIcon, ClockIcon } from '../components/icons';
import styles from './Recent.module.css';

function SolidDownloadIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12" aria-hidden="true">
      <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z" />
    </svg>
  );
}

const RECENT_TAB_META = [
  {
    id: 'recientes',
    labelKey: 'pages.recent.tabRecent',
    icon: <ClockIcon size={16} />,
    panelId: 'panel-recientes',
  },
  {
    id: 'horario',
    labelKey: 'pages.recent.tabSchedule',
    icon: <CalendarIcon size={16} />,
    panelId: 'panel-horario',
  },
];

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const RECENT_MS = 14 * DAY_MS;
const NOW_CATCH_UP_MIN_DELTA_MS = 1000;

function getAnimeKey(anime) {
  return String(anime.malId || anime.mal_id || anime.id || anime.title);
}

const RecentEpisodeCard = memo(function RecentEpisodeCard({
  anime,
  ep,
  isWatched,
  localFile,
  candidateFiles,
  availability,
  isFinalEpisode,
  isPlaying,
  isPop,
  isTorrentPending,
  stored,
  onNavigate,
  onPlay,
  onOpenTorrentModal,
  onOpenSearchModal,
}) {
  const { t } = useTranslation();
  const titleLanguage = useTitleLanguage();
  const animeId = anime.malId || anime.mal_id;
  const animeTitle = getPreferredAnimeTitle(anime, titleLanguage, anime.title || '');
  const keyForEpisode = `${animeId}-${ep}`;

  const handleCardClick = () => {
    onNavigate(animeId);
  };

  const handleKeyDown = (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      if (event.target.closest('button, a, input, select, textarea')) return;
      event.preventDefault();
      onNavigate(animeId);
    }
  };

  const handleTorrentClick = (event) => {
    event.stopPropagation();
    onOpenTorrentModal(availability.matches, animeTitle, animeId, ep);
  };

  const handleSearchClick = (event) => {
    event.stopPropagation();
    const query =
      stored?.torrentSearchTerm ||
      extractBaseTitle(stored?.torrentTitle || stored?.torrentAlias || anime.title);
    onOpenSearchModal(query, animeId);
  };

  const handlePlayClick = (event) => {
    event.stopPropagation();
    onPlay(animeId, ep, localFile.path, candidateFiles || anime.localFiles);
  };

  return (
    <div
      key={keyForEpisode}
      className={`${styles.episodeCard} ${isWatched ? styles.watchedEpisode : ''}`}
      data-instant={isPop || undefined}
      onClick={handleCardClick}
      role="button"
      tabIndex={0}
      aria-label={t('pages.recent.goToEpAria', { title: animeTitle, ep })}
      onKeyDown={handleKeyDown}
    >
      <span className={styles.posterFrame}>
        <img
          src={anime.coverImage || anime.images?.jpg?.small_image_url}
          alt=""
          className={styles.poster}
          loading="lazy"
          draggable={false}
        />
      </span>
      <span className={styles.episodeDetails}>
        <span className={styles.episodeTitle}>{animeTitle}</span>
        <span className={styles.episodeMeta}>
          {t('pages.recent.episodeN', { ep })}
          {isFinalEpisode && <span className={styles.finalEpBadge}>{t('pages.recent.finalBadge')}</span>}
        </span>
      </span>
      <span className={styles.episodeActions} aria-live={localFile ? 'polite' : undefined}>
        {(() => {
          if (localFile || isWatched) return null;
          if (isTorrentPending) return null;
          const matches = availability.matches;
          const hasPrincipalMatch = availability.hasPrincipalMatch;

          if (matches.length > 0) {
            return (
              <button
                className={`${styles.torrentBtn} ${
                  hasPrincipalMatch ? styles.torrentBtnPrincipal : styles.torrentBtnAvailable
                }`}
                aria-label={
                  hasPrincipalMatch
                    ? t('pages.recent.downloadFromAria', { source: anime.assignedFansub || t('pages.recent.torrentAvailableFallback') })
                    : t('pages.recent.torrentsFoundAria')
                }
                onClick={handleTorrentClick}
              >
                <SolidDownloadIcon />
                {t('pages.recent.availableBtn')}
              </button>
            );
          }

          return (
            <button
              className={`${styles.torrentBtn} ${styles.torrentBtnAlt}`}
              aria-label={t('pages.recent.searchManualAria')}
              onClick={handleSearchClick}
            >
              <svg
                viewBox="0 0 24 24"
                fill="currentColor"
                width="12"
                height="12"
                aria-hidden="true"
              >
                <path d="M15.5 14h-.79l-.28-.27C15.41 12.59 16 11.11 16 9.5 16 5.91 13.09 3 9.5 3S3 5.91 3 9.5 5.91 16 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z" />
              </svg>
              {t('common.search')}
            </button>
          );
        })()}

        {isPlaying ? (
          <span className={styles.playingBadge}>
            <svg
              className={styles.playingIcon}
              viewBox="0 0 24 24"
              width="12"
              height="12"
              aria-hidden="true"
            >
              <rect x="4" y="9" width="4" height="6" rx="1" />
              <rect x="10" y="5" width="4" height="10" rx="1" />
              <rect x="16" y="7" width="4" height="8" rx="1" />
            </svg>
            {t('pages.recent.playingBadge')}
          </span>
        ) : isWatched ? (
          <span className={styles.watchedBadge}>
            <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12" aria-hidden="true">
              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" />
            </svg>
            {t('pages.recent.watchedBadge')}
          </span>
        ) : localFile ? (
          localFile.isDownloading ? (
            <button
              className={styles.downloadingBtn}
              disabled
              aria-label={t('pages.recent.downloadingAria')}
            >
              <SolidDownloadIcon />
              {t('pages.recent.downloadingBadge')}
            </button>
          ) : (
            <button
              className={styles.playBtn}
              onClick={handlePlayClick}
              aria-label={t('pages.recent.playEpAria')}
            >
              <svg
                viewBox="0 0 24 24"
                fill="currentColor"
                width="12"
                height="12"
                aria-hidden="true"
              >
                <path d="M8 5v14l11-7z" />
              </svg>
              {t('pages.recent.playBadge')}
            </button>
          )
        ) : (
          <span className={styles.pendingBadge}>
            <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12" aria-hidden="true">
              <path d="M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z" />
            </svg>
            {t('pages.recent.pendingBadge')}
          </span>
        )}
      </span>
    </div>
  );
}, areEpisodeCardPropsEqual);

const DEFAULT_AVAILABILITY = Object.freeze({
  matches: [],
  hasPrincipalMatch: false,
  status: 'missing',
});

function areEpisodeCardPropsEqual(prevProps, nextProps) {
  if (prevProps.ep !== nextProps.ep) return false;
  if (prevProps.isWatched !== nextProps.isWatched) return false;
  if (prevProps.isPlaying !== nextProps.isPlaying) return false;
  if (prevProps.isFinalEpisode !== nextProps.isFinalEpisode) return false;
  if (prevProps.isPop !== nextProps.isPop) return false;
  if (prevProps.isTorrentPending !== nextProps.isTorrentPending) return false;
  if (prevProps.stored !== nextProps.stored) return false;
  if (prevProps.candidateFiles !== nextProps.candidateFiles) return false;
  if (prevProps.onNavigate !== nextProps.onNavigate) return false;
  if (prevProps.onPlay !== nextProps.onPlay) return false;
  if (prevProps.onOpenTorrentModal !== nextProps.onOpenTorrentModal) return false;
  if (prevProps.onOpenSearchModal !== nextProps.onOpenSearchModal) return false;

  const prevAnime = prevProps.anime;
  const nextAnime = nextProps.anime;
  const prevAnimeId = prevAnime.malId || prevAnime.mal_id;
  const nextAnimeId = nextAnime.malId || nextAnime.mal_id;
  if (prevAnimeId !== nextAnimeId) return false;
  if (prevAnime.title !== nextAnime.title) return false;
  if (
    (prevAnime.coverImage || prevAnime.images?.jpg?.small_image_url) !==
    (nextAnime.coverImage || nextAnime.images?.jpg?.small_image_url)
  ) {
    return false;
  }

  const prevHasLocal = Boolean(prevProps.localFile);
  const nextHasLocal = Boolean(nextProps.localFile);
  if (prevHasLocal !== nextHasLocal) return false;

  const prevDl = Boolean(prevProps.localFile?.isDownloading);
  const nextDl = Boolean(nextProps.localFile?.isDownloading);
  if (prevDl !== nextDl) return false;

  const prevPath = prevProps.localFile?.path || null;
  const nextPath = nextProps.localFile?.path || null;
  if (prevPath !== nextPath) return false;

  const prevAvail = prevProps.availability;
  const nextAvail = nextProps.availability;
  if (prevAvail !== nextAvail) {
    if (prevAvail?.status !== nextAvail?.status) return false;
    if (prevAvail?.hasPrincipalMatch !== nextAvail?.hasPrincipalMatch) return false;
    const prevMatches = prevAvail?.matches || [];
    const nextMatches = nextAvail?.matches || [];
    if (prevMatches.length !== nextMatches.length) return false;
    if (prevMatches !== nextMatches) {
      for (let i = 0; i < prevMatches.length; i++) {
        if (
          prevMatches[i]?.title !== nextMatches[i]?.title ||
          prevMatches[i]?.link !== nextMatches[i]?.link
        ) {
          return false;
        }
      }
    }
  }

  return true;
}

function Recent() {
  const { t, i18n } = useTranslation();
  const titleLanguage = useTitleLanguage();
  const dateLocale = i18n.language?.startsWith('en') ? 'en-US' : 'es';
  const dayNames = t('dates.daysFull', { returnObjects: true });
  const dayNamesShort = t('dates.daysShort', { returnObjects: true });
  const recentTabs = useMemo(
    () => RECENT_TAB_META.map((tab) => ({ ...tab, label: t(tab.labelKey) })),
    [t],
  );
  const { data, setSettings } = useStore();
  const { showToast } = useToast() || {};
  const { loading, error, retryFetch, isOnline, getAniListRateLimitCooldown } = useAnime();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const navType = useNavigationType();
  const isPop = navType === 'POP';
  const [activeTab, setActiveTab] = useState(() =>
    searchParams.get('tab') === 'horario' ? 'horario' : 'recientes',
  );
  const todayDayOfWeek = new Date().getDay();
  const [activeDay, setActiveDay] = useState(todayDayOfWeek);

  const [cooldownSeconds, setCooldownSeconds] = useState(() => {
    return typeof getAniListRateLimitCooldown === 'function' ? getAniListRateLimitCooldown() : 0;
  });

  useEffect(() => {
    if (typeof getAniListRateLimitCooldown !== 'function') return;

    let intervalId = null;

    const stopInterval = () => {
      if (intervalId) {
        clearInterval(intervalId);
        intervalId = null;
      }
    };

    const syncCooldown = () => {
      const cd = getAniListRateLimitCooldown();
      setCooldownSeconds(cd);

      if (cd > 0) {
        if (!intervalId) {
          intervalId = setInterval(() => {
            const currentCd = getAniListRateLimitCooldown();
            setCooldownSeconds(currentCd);
            if (currentCd <= 0) {
              stopInterval();
            }
          }, 1000);
        }
      } else {
        stopInterval();
      }
    };

    syncCooldown();

    const unsubscribe =
      typeof subscribeToAniListRateLimit === 'function'
        ? subscribeToAniListRateLimit(syncCooldown)
        : null;

    return () => {
      stopInterval();
      if (unsubscribe) unsubscribe();
    };
  }, [getAniListRateLimitCooldown, error]);

  const { allAiringAnime, loadingExtra, errorExtra, retryExtra } = useRecentAnimeContext();
  const {
    data: torrentData,
    principalFansub,
    getItemsForFansub,
    isLoading: torrentsLoading,
    error: torrentsError,
    ensureFresh: ensureTorrentsFresh,
    refresh: refreshTorrents,
  } = useTorrent();

  useEffect(() => {
    ensureTorrentsFresh?.();
  }, [ensureTorrentsFresh]);
  const isTorrentPending = Boolean(torrentsLoading && (!torrentData || torrentData.length === 0));
  const { localFilesIndex, libraryAvailability } = useLibrary();

  const [torrentModalOpen, setTorrentModalOpen] = useState(false);
  const [torrentModalItems, setTorrentModalItems] = useState([]);
  const [torrentModalAnimeTitle, setTorrentModalAnimeTitle] = useState('');
  const [torrentModalMalId, setTorrentModalMalId] = useState(null);
  const [torrentModalEpisode, setTorrentModalEpisode] = useState(null);
  const [searchModalOpen, setSearchModalOpen] = useState(false);
  const [searchModalItem, setSearchModalItem] = useState(null);
  const [fansubFilter, setFansubFilter] = useState('all');
  const [fansubOpen, setFansubOpen] = useState(false);
  const fansubRef = useRef(null);
  const fansubTriggerRef = useRef(null);

  // Cerrar el menú del filtro fansub al hacer click fuera.
  useEffect(() => {
    const handleClickOutside = (event) => {
      if (fansubRef.current && !fansubRef.current.contains(event.target)) {
        setFansubOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Cerrar el menú devolviendo el foco al trigger (patrón APG listbox:
  // el foco vive en el trigger cuando el menú está cerrado).
  const closeFansubMenu = useCallback(() => {
    setFansubOpen(false);
    fansubTriggerRef.current?.focus();
  }, []);
  const [nowMs, setNowMs] = useState(Date.now());

  const { playingEp, playEpisode } = usePlayback();

  const myAnimeMap = useMemo(() => {
    const map = {};
    Object.entries(data.myAnimes || {}).forEach(([id, anime]) => {
      map[id] = anime;
      map[Number(id)] = anime;
    });
    return map;
  }, [data.myAnimes]);

  const torrentRelevantMyAnimeMap = useMemo(() => {
    const map = {};
    Object.entries(data.myAnimes || {}).forEach(([id, anime]) => {
      map[id] = {
        torrentAlias: anime.torrentAlias,
        torrentSearchTerm: anime.torrentSearchTerm,
        torrentTitle: anime.torrentTitle,
        torrentSourceFansub: anime.torrentSourceFansub || null,
        synonyms: anime.synonyms,
        watchedEpisodes: anime.watchedEpisodes,
        folderName: anime.folderName,
      };
      map[Number(id)] = map[id];
    });
    return map;
  }, [data.myAnimes]);

  const hasTrackedAnime = useMemo(
    () => Object.keys(data.myAnimes || {}).length > 0,
    [data.myAnimes],
  );

  const myAiringAnime = useMemo(() => {
    return allAiringAnime
      .filter((anime) => {
        const animeId = anime.malId || anime.mal_id;
        const stored =
          myAnimeMap[animeId] || myAnimeMap[Number(animeId)] || myAnimeMap[String(animeId)];
        // Un anime abandonado no debe aparecer en Recents aunque salga un episodio nuevo
        return !!stored && stored.userStatus !== 'DROPPED';
      })
      .map((anime) => {
        const animeId = anime.malId || anime.mal_id;
        const stored =
          myAnimeMap[animeId] || myAnimeMap[Number(animeId)] || myAnimeMap[String(animeId)];
        const metadataAnime = mergeAiringMetadata(anime, stored, nowMs);
        const watchedEps = stored?.watchedEpisodes || [];

        return {
          ...metadataAnime,
          storedData: stored,
          assignedFansub: getEffectiveTorrentSourceFansub(stored, principalFansub),
          watchedEps,
        };
      });
  }, [allAiringAnime, myAnimeMap, nowMs, principalFansub]);

  const animeLocalFilesIndex = useMemo(() => {
    const map = new Map();
    myAiringAnime.forEach((anime) => {
      const animeId = anime.malId || anime.mal_id || anime.id;
      if (!animeId) return;
      const stored = anime.storedData;

      const localFolder = getAvailableLinkedFolderMatch(
        { ...stored, malId: animeId },
        data.localFiles,
        localFilesIndex,
        { libraryAvailability },
      );
      const localFiles = localFolder?.files || [];

      const episodeMap = new Map();
      let localMaxEpisode = 0;
      const fallbackTitles = [
        stored?.title || anime.title,
        stored?.title_english || anime.title_english,
        ...(stored?.synonyms || anime.synonyms || []),
        stored?.folderName,
      ];

      for (const file of localFiles) {
        const epNum = file.episodeNumber ?? extractEpisodeNumber(file.name, fallbackTitles);
        if (Number.isFinite(epNum) && epNum > 0) {
          episodeMap.set(epNum, file);
          if (!file.isDownloading && epNum > localMaxEpisode) {
            localMaxEpisode = epNum;
          }
        }
      }

      const info = { episodeMap, localMaxEpisode, localFiles };
      map.set(String(animeId), info);
      map.set(Number(animeId), info);
    });
    return map;
  }, [myAiringAnime, data.localFiles, localFilesIndex, libraryAvailability]);

  const localMaxEpisodeSignature = useMemo(() => {
    let sig = '';
    for (const [id, info] of animeLocalFilesIndex.entries()) {
      if (typeof id === 'string' && info.localMaxEpisode > 0) {
        sig += `${id}:${info.localMaxEpisode};`;
      }
    }
    return sig;
  }, [animeLocalFilesIndex]);

  const stableLocalMaxEpisodesMap = useMemo(() => {
    const map = new Map();
    for (const [id, info] of animeLocalFilesIndex.entries()) {
      if (info.localMaxEpisode > 0) {
        map.set(id, info.localMaxEpisode);
      }
    }
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localMaxEpisodeSignature]);

  const availableFansubFilters = useMemo(() => {
    const counts = new Map();
    myAiringAnime.forEach((anime) => {
      if (!anime.assignedFansub) return;
      counts.set(anime.assignedFansub, (counts.get(anime.assignedFansub) || 0) + 1);
    });

    const options = [{ key: 'all', label: t('common.allUpper') }];
    if (principalFansub && counts.has(principalFansub)) {
      options.push({ key: principalFansub, label: principalFansub });
    }

    Array.from(counts.keys())
      .filter((fansub) => fansub !== principalFansub)
      .sort((a, b) => a.localeCompare(b))
      .forEach((fansub) => {
        options.push({ key: fansub, label: fansub });
      });

    return options;
  }, [myAiringAnime, principalFansub, t]);

  useEffect(() => {
    if (availableFansubFilters.some((option) => option.key === fansubFilter)) return;
    setFansubFilter('all');
  }, [availableFansubFilters, fansubFilter]);

  const filteredAiringAnime = useMemo(() => {
    if (fansubFilter === 'all') return myAiringAnime;
    return myAiringAnime.filter((anime) => anime.assignedFansub === fansubFilter);
  }, [myAiringAnime, fansubFilter]);

  const recentOccurrencesMap = useMemo(() => {
    const map = new Map();

    myAiringAnime.forEach((anime) => {
      const animeId = anime.malId || anime.mal_id;
      const localMaxEpisode = stableLocalMaxEpisodesMap.get(animeId) || 0;
      const overrideReleasedCount =
        isAnimeActivelyAiring(anime) && localMaxEpisode > 0
          ? localMaxEpisode
          : undefined;
      const occurrences =
        buildRecentEpisodeOccurrences(anime, nowMs, { overrideReleasedCount }) || [];
      map.set(getAnimeKey(anime), occurrences);
    });

    return map;
  }, [myAiringAnime, nowMs, stableLocalMaxEpisodesMap]);

  const nowMsRef = useRef(nowMs);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    nowMsRef.current = nowMs;
  }, [nowMs]);

  useEffect(() => {
    let nextTransitionAtMs = null;
    let shouldCatchUp = false;
    const realNowMs = Date.now();
    const currentNowMs = nowMsRef.current;

    const registerTransition = (candidateMs) => {
      if (!Number.isFinite(candidateMs) || candidateMs <= 0) return;

      if (candidateMs <= realNowMs) {
        if (candidateMs > currentNowMs) shouldCatchUp = true;
        return;
      }

      if (!nextTransitionAtMs || candidateMs < nextTransitionAtMs) {
        nextTransitionAtMs = candidateMs;
      }
    };

    myAiringAnime.forEach((anime) => {
      const airingAtMs = Number(anime.nextAiringEpisode?.airingAt || 0) * 1000;
      if (Number.isFinite(airingAtMs) && airingAtMs > 0) {
        const previousAiringAtMs = airingAtMs - WEEK_MS;

        [previousAiringAtMs, previousAiringAtMs + DAY_MS, airingAtMs, airingAtMs + DAY_MS].forEach(
          registerTransition,
        );
      }

      const recentOccurrences = recentOccurrencesMap.get(getAnimeKey(anime)) || [];
      recentOccurrences.forEach(({ airedAt }) => {
        registerTransition(airedAt + DAY_MS);
        registerTransition(airedAt + RECENT_MS + 1);
      });
    });

    if (shouldCatchUp) {
      setNowMs((previousNowMs) =>
        realNowMs - previousNowMs >= NOW_CATCH_UP_MIN_DELTA_MS ? realNowMs : previousNowMs,
      );
    }

    if (!nextTransitionAtMs) return;

    const timeUntil = nextTransitionAtMs - realNowMs + 1000;
    if (timeUntil <= 0) {
      setNowMs((previousNowMs) =>
        realNowMs - previousNowMs >= NOW_CATCH_UP_MIN_DELTA_MS ? realNowMs : previousNowMs,
      );
      return;
    }

    const timeoutId = setTimeout(
      () => {
        if (typeof document !== 'undefined' && document.hidden) return;
        setNowMs(Date.now());
      },
      Math.min(Math.max(timeUntil, 1000), 2147483647),
    );

    return () => clearTimeout(timeoutId);
  }, [myAiringAnime, recentOccurrencesMap]);

  useEffect(() => {
    if (activeTab !== 'horario') return;

    setNowMs(Date.now());

    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      setNowMs(Date.now());
    }, 60000);

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        setNowMs(Date.now());
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [activeTab]);

  const getScheduleEntry = useCallback(
    (anime) => {
      const animeKey = getAnimeKey(anime);
      const recentOccurrences = recentOccurrencesMap.get(animeKey) || [];
      return resolveAnimeScheduleEntry(anime, recentOccurrences, nowMs);
    },
    [nowMs, recentOccurrencesMap],
  );

  const groupedByDay = useMemo(() => {
    const groups = {};

    filteredAiringAnime.forEach((anime) => {
      const animeId = anime.malId || anime.mal_id;
      const localInfo = animeLocalFilesIndex.get(animeId);
      const episodeMap = localInfo?.episodeMap;
      const candidateFiles = localInfo?.localFiles || [];

      const recentOccurrences = recentOccurrencesMap.get(getAnimeKey(anime)) || [];
      recentOccurrences.forEach(({ ep: episode, airedAt, isEstimated }) => {
        const date = new Date(airedAt);
        const dayKey = getLocalDayKey(date);
        if (!groups[dayKey]) groups[dayKey] = { date, episodes: [] };

        const localFile = episodeMap?.get(episode) || null;

        groups[dayKey].episodes.push({
          anime,
          ep: episode,
          isWatched: anime.watchedEps.includes(episode),
          localFile,
          candidateFiles,
          airedAt,
          isEstimated,
        });
      });
    });

    return Object.entries(groups)
      .sort(([first], [second]) => second.localeCompare(first))
      .map(([key, value]) => ({
        key,
        date: value.date,
        episodes: value.episodes.sort((first, second) => {
          if (second.airedAt !== first.airedAt) return second.airedAt - first.airedAt;
          return second.ep - first.ep;
        }),
      }));
  }, [filteredAiringAnime, recentOccurrencesMap, animeLocalFilesIndex]);

  const batchEpisodeTargets = useMemo(() => {
    const list = [];
    filteredAiringAnime.forEach((anime) => {
      const animeId = anime.malId || anime.mal_id;
      const occurrences = recentOccurrencesMap.get(getAnimeKey(anime)) || [];
      if (occurrences.length === 0) return;
      const stored =
        torrentRelevantMyAnimeMap[animeId] || torrentRelevantMyAnimeMap[Number(animeId)];
      const assignedFansub = getEffectiveTorrentSourceFansub(stored, principalFansub);

      occurrences.forEach(({ ep }) => {
        list.push({
          anime,
          ep,
          stored,
          key: `${animeId}-${ep}`,
          assignedFansub,
        });
      });
    });
    return list;
  }, [filteredAiringAnime, recentOccurrencesMap, torrentRelevantMyAnimeMap, principalFansub]);

  const targetsSignature = useMemo(() => {
    return batchEpisodeTargets
      .map((t) => [
        t.key,
        t.ep,
        t.assignedFansub || '',
        t.anime?.title || '',
        t.anime?.title_english || '',
        (t.anime?.synonyms || []).join(','),
        t.stored?.torrentSearchTerm || '',
        t.stored?.torrentAlias || '',
        t.stored?.torrentTitle || '',
        (t.stored?.synonyms || []).join(','),
      ].join('|'))
      .join(';');
  }, [batchEpisodeTargets]);

  const stableBatchEpisodeTargets = useMemo(() => {
    return batchEpisodeTargets;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetsSignature]);

  const torrentMatchesMap = useMemo(() => {
    if (!torrentData || torrentData.length === 0 || stableBatchEpisodeTargets.length === 0) {
      return {};
    }

    return getBatchEpisodeTorrentAvailability(
      stableBatchEpisodeTargets,
      torrentData,
      principalFansub,
      getItemsForFansub,
    );
  }, [stableBatchEpisodeTargets, torrentData, principalFansub, getItemsForFansub]);

  const scheduleByDay = useMemo(() => {
    if (activeTab !== 'horario') return Array.from({ length: 7 }, () => []);

    const groups = Array.from({ length: 7 }, () => []);

    myAiringAnime.forEach((anime) => {
      const entry = getScheduleEntry(anime);
      if (!entry) return;
      const nextDate = new Date(entry.airingAt);
      const dayOfWeek = nextDate.getDay();
      groups[dayOfWeek].push(entry);
    });

    groups.forEach((group) => {
      group.sort((a, b) => {
        const getPriority = (status) => {
          if (status === 'upcoming') return 1;
          if (status === 'aired_recently') return 2;
          return 3; // finished o hiatus_or_unknown
        };

        const prioA = getPriority(a.status);
        const prioB = getPriority(b.status);

        if (prioA !== prioB) {
          return prioA - prioB;
        }

        return a.airingAt - b.airingAt;
      });
    });

    return groups;
  }, [activeTab, myAiringAnime, getScheduleEntry]);

  const recentStats = useMemo(() => {
    let epCount = 0;
    const seriesSet = new Set();
    groupedByDay.forEach((day) => {
      epCount += day.episodes.length;
      day.episodes.forEach(({ anime }) => {
        const id = anime.malId || anime.mal_id;
        if (id) seriesSet.add(id);
      });
    });
    return {
      episodes: epCount,
      series: seriesSet.size,
      days: groupedByDay.length,
    };
  }, [groupedByDay]);

  const scheduleStats = useMemo(() => {
    let seriesCount = 0;
    scheduleByDay.forEach((day) => {
      seriesCount += day.length;
    });
    return {
      series: seriesCount,
      days: 7,
    };
  }, [scheduleByDay]);

  const handlePlayEpisode = useCallback(
    (animeId, epNumber, filePath, candidateFiles) => {
      playEpisode({
        animeId,
        episodeNumber: epNumber,
        filePath,
        candidateFiles,
      });
    },
    [playEpisode],
  );

  const handleNavigateToAnime = useCallback(
    (animeId) => {
      navigate(`/anime/${animeId}`);
    },
    [navigate],
  );

  const handleOpenTorrentModal = useCallback((matches, title, malId, ep = null) => {
    setTorrentModalItems(matches);
    setTorrentModalAnimeTitle(title);
    setTorrentModalMalId(malId);
    setTorrentModalEpisode(ep);
    setTorrentModalOpen(true);
  }, []);

  const handleOpenSearchModal = useCallback((title, malId) => {
    setSearchModalItem({ title, malId });
    setSearchModalOpen(true);
  }, []);

  const formatTimeUntil = (airingAt) => {
    const seconds = Math.floor((airingAt - nowMs) / 1000);
    // "HOY" (no "YA EMITIDO"): evita duplicar el badge aired en datos stale
    if (seconds <= 0) return t('pages.recent.countdownToday');
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    if (days > 0) return t('pages.recent.countdownDaysHours', { days, hours });
    if (hours > 0) return t('pages.recent.countdownHoursMins', { hours, minutes });
    return t('pages.recent.countdownMins', { minutes });
  };

  // Versión natural del countdown para el tooltip del badge (el formato
  // compacto "EN 2d 3h" no se repite en el hover; el tooltip lo explica).
  const formatTimeUntilFull = (airingAt) => {
    const seconds = Math.floor((airingAt - nowMs) / 1000);
    if (seconds <= 0) return t('pages.recent.countdownFullToday');
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const parts = [];
    if (days > 0) parts.push(t('pages.recent.dayUnit', { count: days }));
    if (hours > 0) parts.push(t('pages.recent.hourUnit', { count: hours }));
    if (minutes > 0 && days === 0) parts.push(t('pages.recent.minuteUnit', { count: minutes }));
    if (parts.length === 0) return t('pages.recent.countdownFullLessMin');
    const singleUnitCount = parts.length === 1 ? (days || hours || minutes) : 2;
    return t('pages.recent.countdownFullPrefix', {
      count: singleUnitCount,
      parts: parts.join(t('pages.recent.andJoin')),
    });
  };

  const isOfflineMode = isOnline === false;
  const isRateLimited = cooldownSeconds > 0;
  const hasAniListWarning = Boolean(isOfflineMode || isRateLimited || error || errorExtra);
  const aniListWarningMessage = isOfflineMode
    ? t('pages.recent.offlineModeMsg')
    : isRateLimited
      ? t('pages.recent.rateLimitMsg')
      : error
        ? t('pages.recent.aniListErrorMsg')
        : errorExtra?.kind === 'empty'
          ? errorExtra.message
          : t('pages.recent.extraErrorMsg');

  // La respuesta vacía (kind "empty") significa que los ids no existen en
  // AniList: no hay nada que reintentar. Solo reintenta AniList y/o las
  // series adicionales cuando fallaron por red o salieron de cooldown.
  const canRetryAniList = Boolean(error || isRateLimited || isOfflineMode);
  const canRetryExtra = errorExtra?.kind === 'network';
  const showWarningRetry = canRetryAniList || canRetryExtra;
  const retryingWarning = (error && loading) || (canRetryExtra && loadingExtra);
  const isRetryDisabled = retryingWarning || isOfflineMode || isRateLimited;

  const retryButtonText = retryingWarning
    ? t('pages.recent.updating')
    : isOfflineMode
      ? t('pages.recent.offlineBtn')
      : isRateLimited
        ? t('pages.recent.retryCooldownBtn', { seconds: cooldownSeconds })
        : t('common.retry').toUpperCase();

  const retryWarning = () => {
    if (isRetryDisabled) return;
    if (error || isRateLimited) retryFetch();
    if (canRetryExtra) retryExtra();
  };

  const handleToggleReminder = useCallback(
    async (animeId, title) => {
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
        if (mountedRef.current) {
          showToast?.(
            nextEnabled
              ? t('pages.recent.reminderEnabledToast', { title })
              : t('pages.recent.reminderDisabledToast', { title }),
            'info',
          );
        }
      } catch (error) {
        console.warn('[Recent] Error guardando recordatorio de emision:', error);
      }
    },
    [setSettings, showToast, t],
  );

  if (error && allAiringAnime.length === 0 && !loading && !loadingExtra) {
    return (
      <div className={styles.page}>
        <RetryPanel message={error} onRetry={retryFetch} />
      </div>
    );
  }

  if ((loading || loadingExtra) && allAiringAnime.length === 0) {
    return (
      <div className={styles.page}>
        <div className={styles.loadingState} aria-busy="true">
          <LoadingSpinner size={44} compact />
          <p>{loading ? t('pages.recent.syncingAniList') : t('pages.recent.loadingExtra')}</p>
        </div>
      </div>
    );
  }

  const pageTitle = activeTab === 'recientes' ? t('pages.recent.titleRecent') : t('pages.recent.titleSchedule');

  return (
    <>
      <div className={styles.page}>
        <header className={styles.pageHeader}>
          <div className={styles.titleUnit}>
            <span className={styles.titleKicker}>
              {activeTab === 'recientes' ? t('pages.recent.kickerRecent') : t('pages.recent.kickerSchedule')}
            </span>
            <div className={styles.titleRow}>
              <span className={styles.titleWing} aria-hidden="true">
                [
              </span>
              <h1 className={styles.pageTitle}>
                {pageTitle
                  .split('')
                  .map((letter, i) => (
                    <span key={`${activeTab}-${i}`} className={styles.titleLetter}>
                      {letter}
                    </span>
                  ))}
                <span className={styles.titleGhost} aria-hidden="true">
                  {pageTitle}
                </span>
                {activeTab === 'recientes' && torrentsLoading && (
                  <span
                    className={styles.torrentLoader}
                    aria-label={t('pages.recent.torrentsLoadingAria')}
                  >
                    <span className={styles.spinnerMini} />
                  </span>
                )}
              </h1>
              <span className={styles.titleWing} aria-hidden="true">
                ]
              </span>
            </div>

            <div className={styles.archiveMeta} aria-label={t('pages.recent.telemetryAria')}>
              {activeTab === 'recientes' ? (
                <>
                  <span>
                    <strong>{recentStats.episodes}</strong>{' '}
                    {t('pages.recent.episodeWord', { count: recentStats.episodes })}
                  </span>
                  <span className={styles.metaDot} aria-hidden="true">
                    ·
                  </span>
                  <span>
                    <strong>{recentStats.series}</strong>{' '}
                    {t('pages.recent.seriesWord', { count: recentStats.series })}
                  </span>
                  {recentStats.days > 0 && (
                    <>
                      <span className={styles.metaDot} aria-hidden="true">
                        ·
                      </span>
                      <span>
                        <strong>{recentStats.days}</strong>{' '}
                        {t('pages.recent.dayWord', { count: recentStats.days })}
                      </span>
                    </>
                  )}
                </>
              ) : (
                <>
                  <span>
                    <strong>{scheduleStats.series}</strong>{' '}
                    {t('pages.recent.scheduledSeries', { count: scheduleStats.series })}
                  </span>
                  <span className={styles.metaDot} aria-hidden="true">
                    ·
                  </span>
                  <span>
                    <strong>7</strong> {t('pages.recent.daysFixed')}
                  </span>
                </>
              )}
            </div>
          </div>

          <div className={styles.headerRight}>
            <TacticalTabs
              tabs={recentTabs}
              activeTab={activeTab}
              onChange={setActiveTab}
              ariaLabel={t('pages.recent.tabsAria')}
            />
          </div>
        </header>

        {activeTab === 'recientes' ? (
          <div
            className={styles.recentContent}
            id="panel-recientes"
            role="tabpanel"
            aria-labelledby="tactical-tab-recientes"
          >
            {errorExtra && allAiringAnime.length === 0 ? (
              errorExtra.kind === 'empty' ? (
                <div className={styles.warningBanner} role="status">
                  <span>{errorExtra.message}</span>
                </div>
              ) : (
                <RetryPanel message={errorExtra.message} onRetry={retryExtra} />
              )
            ) : (
              <>
                {torrentsError && (
                  <div
                    className={styles.warningBanner}
                    role={hasAniListWarning ? undefined : 'status'}
                    aria-live={hasAniListWarning ? undefined : 'polite'}
                  >
                    <span>{t('pages.recent.torrentsError')}</span>
                    <button
                      type="button"
                      onClick={() => refreshTorrents()}
                      disabled={torrentsLoading}
                    >
                      {torrentsLoading ? t('pages.recent.updating') : t('common.retry').toUpperCase()}
                    </button>
                  </div>
                )}
                {availableFansubFilters.length > 1 && (
                  <div className={styles.fansubFilterWrapper}>
                    <span className={styles.fansubFilterLabel}>{t('pages.recent.fansubLabel')}</span>
                    <div className={styles.fansubDropdown} ref={fansubRef}>
                      <button
                        type="button"
                        ref={fansubTriggerRef}
                        className={styles.fansubDropdownTrigger}
                        onClick={() => setFansubOpen((open) => !open)}
                        onKeyDown={(event) => {
                          // Escape cierra el menú (el trigger es el único
                          // foco posible cuando está cerrado).
                          if (event.key === 'Escape') closeFansubMenu();
                        }}
                        aria-haspopup="listbox"
                        aria-expanded={fansubOpen}
                        aria-label={t('pages.recent.filterFansubAria')}
                      >
                        <span className={styles.fansubDropdownLabel}>
                          {fansubFilter === 'ALL'
                            ? t('pages.recent.allOption')
                            : availableFansubFilters.find((option) => option.key === fansubFilter)
                                ?.label || t('pages.recent.allOption')}
                        </span>
                        <ChevronDownIcon strokeWidth={3} className={`${styles.fansubDropdownArrow} ${fansubOpen ? styles.fansubDropdownArrowOpen : ''}`} />
                      </button>
                      {fansubOpen && (
                        <div
                          className={styles.fansubDropdownMenu}
                          role="listbox"
                          aria-label={t('pages.recent.filterFansubAria')}
                        >
                          {availableFansubFilters.map((option) => {
                            const isSelected = option.key === fansubFilter;
                            return (
                              <button
                                key={option.key}
                                type="button"
                                role="option"
                                aria-selected={isSelected}
                                className={`${styles.fansubDropdownOption} ${isSelected ? styles.fansubDropdownOptionActive : ''}`}
                                onClick={() => {
                                  setFansubFilter(option.key);
                                  closeFansubMenu();
                                }}
                                onKeyDown={(event) => {
                                  // Escape desde una opción: cierra y vuelve
                                  // el foco al trigger (misma lógica que el
                                  // click de selección).
                                  if (event.key === 'Escape') closeFansubMenu();
                                }}
                              >
                                <span className={styles.fansubDropdownCheck} aria-hidden="true">
                                  {isSelected ? '✓' : ''}
                                </span>
                                <span className={styles.fansubDropdownOptionLabel}>
                                  {option.key === 'ALL' ? t('pages.recent.allOption') : option.label}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                )}
                {hasAniListWarning && allAiringAnime.length > 0 && (
                  <div className={styles.syncHint} role="status" aria-live="polite">
                    <span
                      className={[
                        styles.syncDot,
                        isOfflineMode ? styles.syncDotOffline : styles.syncDotLocal,
                      ].join(' ')}
                      aria-hidden="true"
                    />
                    <span className={styles.syncLabel}>{aniListWarningMessage}</span>
                    {showWarningRetry && (
                      <button
                        type="button"
                        className={styles.syncRetryBtn}
                        onClick={retryWarning}
                        disabled={isRetryDisabled}
                      >
                        {retryButtonText}
                      </button>
                    )}
                  </div>
                )}
                {groupedByDay.length === 0 ? (
                  <section className={styles.emptyState}>
                    <span className={styles.emptyGlyph}>›</span>
                    <h2>{t('pages.recent.emptyRecentTitle')}</h2>
                    <p>
                      {hasTrackedAnime
                        ? t('pages.recent.emptyRecentTracked')
                        : t('pages.recent.emptyRecentUntracked')}
                    </p>
                  </section>
                ) : (
                  <div className={styles.dayTimeline}>
                    {groupedByDay.map(({ key, date, episodes }) => (
                      <section key={key} className={styles.daySection}>
                        <header className={styles.dayHeader}>
                          <div className={styles.dayIdentity}>
                            <span className={styles.dayRelative}>{formatRelativeDate(date)}</span>
                            {/* Para fechas >= 7 días formatRelativeDate ya devuelve la fecha
                                absoluta: el dayDate agrega solo el día de la semana para
                                no duplicarla (misma lógica que History). */}
                            <span className={styles.dayDate}>
                              {date.toLocaleDateString(
                                dateLocale,
                                isRelativeDate(date)
                                  ? { weekday: 'long', day: 'numeric', month: 'short' }
                                  : { weekday: 'long' },
                              )}
                            </span>
                          </div>
                          <span className={styles.dayCount}>
                            <strong>{episodes.length}</strong>{' '}
                            {t('pages.recent.episodeWord', { count: episodes.length })}
                          </span>
                        </header>
                        <div className={styles.episodeList}>
                          {episodes.map(({ anime, ep, isWatched, localFile, candidateFiles }) => {
                            const isFinalEpisode = isAnimeFinalEpisode(anime, ep);
                            const isPlaying =
                              Number(playingEp?.animeId) === Number(anime.malId || anime.mal_id) &&
                              playingEp?.epNumber === ep;
                            const keyForEpisode = `${anime.malId || anime.mal_id}-${ep}`;
                            const availability = torrentMatchesMap[keyForEpisode] || DEFAULT_AVAILABILITY;
                            const stored = torrentRelevantMyAnimeMap[anime.malId || anime.mal_id];

                            return (
                              <RecentEpisodeCard
                                key={keyForEpisode}
                                anime={anime}
                                ep={ep}
                                isWatched={isWatched}
                                localFile={localFile}
                                candidateFiles={candidateFiles}
                                availability={availability}
                                isFinalEpisode={isFinalEpisode}
                                isPlaying={isPlaying}
                                isPop={isPop}
                                isTorrentPending={isTorrentPending}
                                stored={stored}
                                onNavigate={handleNavigateToAnime}
                                onPlay={handlePlayEpisode}
                                onOpenTorrentModal={handleOpenTorrentModal}
                                onOpenSearchModal={handleOpenSearchModal}
                              />
                            );
                          })}
                        </div>
                      </section>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        ) : (
          <div
            className={styles.scheduleContent}
            id="panel-horario"
            role="tabpanel"
            aria-labelledby="tactical-tab-horario"
          >
            <div className={styles.daySelector}>
              {dayNamesShort.map((day, index) => (
                <button
                  key={index}
                  className={`${styles.dayBtn} ${activeDay === index ? styles.activeDayBtn : ''} ${todayDayOfWeek === index ? styles.todayDayBtn : ''}`}
                  onClick={() => setActiveDay(index)}
                  data-today={todayDayOfWeek === index ? 'true' : undefined}
                >
                  <span className={styles.dayBtnName}>{day}</span>
                  {scheduleByDay[index].length > 0 && (
                    <span className={styles.dayBtnCount}>{scheduleByDay[index].length}</span>
                  )}
                </button>
              ))}
            </div>

            <div className={styles.scheduleGrid}>
              {scheduleByDay[activeDay].length === 0 ? (
                <section className={styles.emptyState}>
                  <span className={styles.emptyGlyph}>›</span>
                  <h2>{t('pages.recent.emptyScheduleTitle')}</h2>
                  <p>{t('pages.recent.emptyScheduleDesc', { day: dayNames[activeDay].toLowerCase() })}</p>
                </section>
              ) : (
                scheduleByDay[activeDay].map(({ anime, nextEp, airingAt, status }) => {
                  const isAired = status === 'aired_recently';
                  const isFinale = status === 'finished';
                  const isFinalEp = isAnimeFinalEpisode(anime, nextEp);
                  const isFinalCard = isFinale || isFinalEp;
                  const badgeLabel = isFinale
                    ? t('pages.recent.finishedBadge')
                    : status === 'hiatus_or_unknown'
                      ? t('pages.recent.noDateBadge')
                      : null;
                  const scheduleTitle = getPreferredAnimeTitle(anime, titleLanguage, anime.title || '');
                  const trackedId = String(anime.malId || anime.mal_id || '');
                  const isTrackedSeries = Boolean(trackedId && data?.myAnimes?.[trackedId]);
                  const isReminderActive = Boolean(
                    isTrackedSeries && data?.settings?.airingReminders?.[trackedId]?.enabled,
                  );
                  return (
                    <div
                      key={getAnimeKey(anime)}
                      className={`${styles.scheduleCard} ${isAired ? styles.aired : ''} ${isFinalCard ? styles.finaleCard : ''}`}
                      data-instant={isPop || undefined}
                      onClick={() => navigate(`/anime/${anime.malId || anime.mal_id}`)}
                      role="button"
                      tabIndex={0}
                      aria-label={t('pages.recent.openAnimeAria', { title: scheduleTitle })}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          if (event.target.closest('button, a, input, select, textarea')) return;
                          event.preventDefault();
                          navigate(`/anime/${anime.malId || anime.mal_id}`);
                        }
                      }}
                    >
                      <div className={styles.scheduleCardPoster}>
                        <img
                          src={anime.coverImage || anime.images?.jpg?.large_image_url}
                          alt=""
                          loading="lazy"
                          draggable={false}
                        />
                        <div className={styles.scheduleCardOverlay}>
                          {isFinalEp ? (
                            <div className={styles.scheduleEpSplit}>
                              <span className={styles.scheduleEpSplitLeft}>EP {nextEp}</span>
                              <span className={styles.scheduleEpSplitRight}>{t('pages.recent.finalBadge')}</span>
                            </div>
                          ) : (
                            <span className={styles.scheduleEp}>EP {nextEp}</span>
                          )}
                        </div>
                      </div>
                      <div className={styles.scheduleCardInfo}>
                        <h3 className={styles.scheduleCardTitle}>{scheduleTitle}</h3>
                        <div className={styles.scheduleCardMeta}>
                          {isAired ? (
                            <span className={styles.airedBadge}>
                              <svg
                                viewBox="0 0 24 24"
                                width="12"
                                height="12"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2.5"
                                strokeLinecap="square"
                                strokeLinejoin="miter"
                                aria-hidden="true"
                              >
                                <path d="M20 6L9 17l-5-5" />
                              </svg>
                              {t('pages.recent.airedBadge')}
                            </span>
                          ) : isFinale ? (
                            <span className={styles.finalizedBadge}>
                              <svg
                                viewBox="0 0 24 24"
                                fill="currentColor"
                                width="12"
                                height="12"
                                aria-hidden="true"
                              >
                                <path d="M14.4 6L14 4H5v17h2v-7h5.6l.4 2h7V6z" />
                              </svg>
                              {t('pages.recent.finishedBadge')}
                            </span>
                          ) : badgeLabel ? (
                            <span
                              className={styles.pendingBadge}
                              aria-label={t('pages.recent.noDateAria')}
                            >
                              <svg
                                viewBox="0 0 24 24"
                                fill="currentColor"
                                width="12"
                                height="12"
                                aria-hidden="true"
                              >
                                <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 17h-2v-2h2v2zm2.07-7.75l-.9.92C13.45 12.9 13 13.5 13 15h-2v-.5c0-1.1.45-2.1 1.17-2.83l1.24-1.26c.37-.36.59-.86.59-1.41 0-1.1-.9-2-2-2s-2 .9-2 2H8c0-2.21 1.79-4 4-4s4 1.79 4 4c0 .88-.36 1.68-.93 2.25z" />
                              </svg>
                              {badgeLabel}
                            </span>
                          ) : (
                            <span
                              className={styles.countdownBadge}
                              aria-label={formatTimeUntilFull(airingAt)}
                            >
                              <svg
                                viewBox="0 0 24 24"
                                fill="currentColor"
                                width="12"
                                height="12"
                                aria-hidden="true"
                              >
                                <path d="M15 1H9v2h6V1zm-4 13h2V8h-2v6zm8.03-6.61l1.42-1.42c-.43-.51-.9-.99-1.41-1.41l-1.42 1.42C16.07 4.74 14.12 4 12 4c-4.97 0-9 4.03-9 9s4.02 9 9 9 9-4.03 9-9c0-2.12-.74-4.07-1.97-5.61zM12 20c-3.86 0-7-3.14-7-7s3.14-7 7-7 7 3.14 7 7-3.14 7-7 7z" />
                              </svg>
                              {formatTimeUntil(airingAt)}
                            </span>
                          )}
                          {/* La hora solo acompaña estados con fecha real: en SIN FECHA
                              airingAt es la del último episodio (pasado) y confundiría. */}
                          <div className={styles.scheduleMetaRight}>
                            {status !== 'hiatus_or_unknown' && (
                              <span className={styles.scheduleTime}>
                                {formatTime24h(new Date(airingAt))}
                              </span>
                            )}
                            {isTrackedSeries && !isFinale && status !== 'hiatus_or_unknown' && typeof setSettings === 'function' && (
                              <Tooltip
                                content={
                                  isReminderActive
                                    ? t('pages.recent.reminderOnTooltip')
                                    : t('pages.recent.reminderOffTooltip')
                                }
                                position="top"
                              >
                                <button
                                  type="button"
                                  className={styles.reminderToggleBtn}
                                  data-active={isReminderActive || undefined}
                                  aria-pressed={isReminderActive}
                                  aria-label={
                                    isReminderActive
                                      ? t('pages.recent.reminderOnAria', { title: scheduleTitle })
                                      : t('pages.recent.reminderOffAria', { title: scheduleTitle })
                                  }
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    handleToggleReminder(trackedId, scheduleTitle);
                                  }}
                                >
                                  <BellIcon size={13} />
                                </button>
                              </Tooltip>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>

      {/* NOTA CRÍTICA: los modales y el toast viven FUERA de .page a propósito.
          .page anima transform (pageIn), y un transform en un ancestro convierte
          el position: fixed del overlay del modal en relativo a ese ancestro:
          el modal se posicionaría mal y scrollearía la página. Como hermanos,
          su fixed queda anclado al viewport. */}
      <TorrentDownloadModal
        isOpen={torrentModalOpen}
        onClose={() => setTorrentModalOpen(false)}
        animeTitle={torrentModalAnimeTitle}
        items={torrentModalItems}
        malId={torrentModalMalId}
        episodeNumber={torrentModalEpisode}
      />

      <TorrentSearchModal
        isOpen={searchModalOpen}
        onClose={() => setSearchModalOpen(false)}
        animeTitle={searchModalItem?.title}
        malId={searchModalItem?.malId}
      />
    </>
  );
}

export default Recent;
