import { useMemo, useCallback, useState, useEffect, useRef } from 'react';
import { useSearchParams, useNavigationType } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAnime } from '../context/AnimeContext';
import { useStore } from '../hooks/useStore';
import { useToast } from '../hooks/useToast';
import { useSearchHistory } from '../hooks/useSearchHistory';
import { useLibrary } from '../context/LibraryContext';
import { searchAnime } from '../services/api';
import { findAnimeFolderCandidates } from '../services/fileSystem';
import DiscoverAnimeCard from '../components/anime/DiscoverAnimeCard';
import SearchLocal from '../components/anime/SearchLocal';
import { normalizeSearchText } from '../utils/searchText';
import Pagination from '../components/ui/Pagination';
import ConfirmModal from '../components/ui/ConfirmModal';
import FolderLinkModal from '../components/ui/FolderLinkModal';
import LoadingSpinner from '../components/ui/LoadingSpinner';
import RetryPanel from '../components/ui/RetryPanel';
import HudHeader from '../components/ui/HudHeader';
import TacticalTabs from '../components/ui/TacticalTabs';
import { SearchIcon, CloseIcon, CompassIcon } from '../components/icons';
import { buildStoredAnimeEntry, getPreferredAnimeTitle } from '../utils/animeEntry';
import { useTitleLanguage } from '../hooks/useTitleLanguage';
import { getAnimeProgressDetails } from '../utils/animeProgress';
import { findFolderByIdentity, normalizeLibraryRoot } from '../utils/folderIdentity';
import { acceptSuggestedFolder, rejectSuggestedFolder, isAvailableLinkFolder } from '../utils/linkingState';
import styles from './Discover.module.css';

const DISCOVER_TAB_META = [
  {
    id: 'seasons',
    labelKey: 'pages.discover.tabSeasons',
    icon: <CompassIcon size={16} />,
    panelId: 'tabpanel-seasons',
  },
  {
    id: 'catalog',
    labelKey: 'pages.discover.tabSearch',
    icon: <SearchIcon size={16} />,
    panelId: 'tabpanel-catalog',
  },
];

const DISCOVER_PAGE_SIZE = 49;
const SEARCH_PAGE_SIZE = 24;

const SEASON_IDS = ['WINTER', 'SPRING', 'SUMMER', 'FALL'];
const FORMAT_IDS = ['ALL', 'TV', 'MOVIE', 'OVA', 'ONA', 'SPECIAL'];

const scrollToTop = () => {
  const scrollContainer = document.querySelector('main') || window;
  scrollContainer.scrollTo({ top: 0, behavior: 'smooth' });
};

function Discover() {
  const { t } = useTranslation();
  const titleLanguage = useTitleLanguage();
  const discoverTabs = useMemo(
    () => DISCOVER_TAB_META.map((tab) => ({ ...tab, label: t(tab.labelKey) })),
    [t],
  );
  const seasons = useMemo(
    () => SEASON_IDS.map((id) => ({ id, label: t(`pages.discover.seasons.${id}`) })),
    [t],
  );
  const formatOptions = useMemo(
    () => FORMAT_IDS.map((id) => ({ id, label: t(`pages.discover.formats.${id}`) })),
    [t],
  );
  const {
    fetchSeasonAnime,
    getCachedSeasonAnime,
    getCurrentSeasonAndYear,
    searchState,
    setSearchState,
  } = useAnime();
  const { data, setMyAnimes } = useStore();
  const { performSync, libraryAvailability = 'available' } = useLibrary();
  const availableLocalFiles = useMemo(
    () => (libraryAvailability === 'available' ? data?.localFiles || {} : {}),
    [libraryAvailability, data?.localFiles],
  );
  const availabilityRef = useRef(null);
  availabilityRef.current = {
    availability: libraryAvailability,
    root: normalizeLibraryRoot(data?.folderPath),
  };
  const { showToast } = useToast();
  const linkLockRef = useRef(false);
  const linkRequestRef = useRef(0);
  const discoverMountedRef = useRef(true);
  useEffect(() => {
    discoverMountedRef.current = true;
    return () => { discoverMountedRef.current = false; linkRequestRef.current += 1; };
  }, []);
  const [isLinking, setIsLinking] = useState(false);

  const [searchParams, setSearchParams] = useSearchParams();
  const navType = useNavigationType();
  const isPop = navType === 'POP';

  const [confirmModal, setConfirmModal] = useState(null);
  const [linkModal, setLinkModal] = useState(null);
  const [folderSearch, setFolderSearch] = useState('');

  const activeTab = searchParams.get('tab') === 'catalog' ? 'catalog' : 'seasons';

  const currentDefaults = useMemo(() => {
    return typeof getCurrentSeasonAndYear === 'function'
      ? getCurrentSeasonAndYear()
      : { season: 'WINTER', year: 2026 };
  }, [getCurrentSeasonAndYear]);

  const selectedSeason = searchParams.get('season') || currentDefaults.season;
  const selectedYear = parseInt(searchParams.get('year') || String(currentDefaults.year), 10);
  const selectedType = searchParams.get('type') || 'ALL';
  const seasonSearchTerm = activeTab === 'seasons' ? searchParams.get('q') || '' : '';
  const seasonPage = Math.max(1, parseInt(searchParams.get('page') || '1', 10));

  const [seasonAnimeList, setSeasonAnimeList] = useState(() => {
    return typeof getCachedSeasonAnime === 'function'
      ? getCachedSeasonAnime(selectedSeason, selectedYear) || []
      : [];
  });
  const [seasonLoading, setSeasonLoading] = useState(() => {
    if (typeof getCachedSeasonAnime !== 'function') return true;
    const cached = getCachedSeasonAnime(selectedSeason, selectedYear);
    return !cached || cached.length === 0;
  });
  const [seasonError, setSeasonError] = useState(null);

  const globalQuery = activeTab === 'catalog' ? searchParams.get('q') || '' : '';
  const globalPage = Math.max(1, parseInt(searchParams.get('page') || '1', 10));
  const [globalInputValue, setGlobalInputValue] = useState(globalQuery);
  const [globalLoading, setGlobalLoading] = useState(false);
  const [globalError, setGlobalError] = useState(null);
  const { items: history, unavailable: historyUnavailable, addHistory, removeHistory } = useSearchHistory();
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyWrapperRef = useRef(null);
  const historyInputRef = useRef(null);
  const historyButtonsRef = useRef([]);
  const composingRef = useRef(false);
  const pendingSubmitRef = useRef(false);
  const visibleHistory = history.filter((item) =>
    item.toLowerCase().includes(globalInputValue.trim().toLowerCase()),
  );
  const showHistory = historyOpen && visibleHistory.length > 0;

  const activeRequestKey = useRef(null);
  const failedRequestKey = useRef(null);

  // Sincronizar input del catálogo con el searchParam cuando cambia externamente
  useEffect(() => {
    if (activeTab === 'catalog') {
      setGlobalInputValue(globalQuery);
    }
    pendingSubmitRef.current = false;
    setHistoryOpen(false);
  }, [globalQuery, globalPage, activeTab]);

  const updateSearchParams = useCallback(
    (updates, { resetPage = false, replace = false } = {}) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          Object.entries(updates).forEach(([key, val]) => {
            if (
              val === null ||
              val === undefined ||
              val === '' ||
              (key === 'tab' && val === 'seasons') ||
              (key === 'type' && val === 'ALL') ||
              (key === 'season' && val === currentDefaults.season) ||
              (key === 'year' && Number(val) === currentDefaults.year) ||
              (key === 'page' && Number(val) <= 1)
            ) {
              next.delete(key);
            } else {
              next.set(key, String(val));
            }
          });
          if (resetPage && !('page' in updates)) {
            next.delete('page');
          }
          return next;
        },
        { replace },
      );
    },
    [currentDefaults, setSearchParams],
  );

  const loadSeasonData = useCallback(async () => {
    const cached =
      typeof getCachedSeasonAnime === 'function'
        ? getCachedSeasonAnime(selectedSeason, selectedYear)
        : null;

    if (cached && cached.length > 0) {
      setSeasonAnimeList(cached);
      setSeasonLoading(false);
      setSeasonError(null);
      return;
    }

    setSeasonLoading(true);
    setSeasonError(null);
    try {
      const animes = await fetchSeasonAnime(selectedSeason, selectedYear);
      setSeasonAnimeList(animes || []);
    } catch (err) {
      console.error('[Discover] Error al cargar temporada:', err);
      setSeasonError(err?.message || t('pages.discover.seasonSyncError'));
    } finally {
      setSeasonLoading(false);
    }
  }, [fetchSeasonAnime, getCachedSeasonAnime, selectedSeason, selectedYear, t]);

  useEffect(() => {
    if (activeTab === 'seasons') {
      loadSeasonData();
    }
  }, [activeTab, loadSeasonData]);

  const loadGlobalResults = useCallback(
    async (currentQuery, currentPage, options = {}) => {
      if (!currentQuery.trim()) return;

      const requestKey = `${currentQuery.trim()}::${currentPage}`;
      if (activeRequestKey.current === requestKey) return;
      if (!options.force && failedRequestKey.current === requestKey) return;

      activeRequestKey.current = requestKey;
      setGlobalLoading(true);
      setGlobalError(null);

      try {
        const result = await searchAnime(currentQuery, currentPage);
        if (activeRequestKey.current !== requestKey) return;

        if (typeof setSearchState === 'function') {
          setSearchState({
            query: currentQuery,
            page: currentPage,
            animes: result.data || [],
            pagination: result.pagination || {
              total: (result.data || []).length,
              current_page: currentPage,
              last_visible_page: 1,
              has_next_page: false,
            },
            hasSearched: true,
          });
        }
        failedRequestKey.current = null;
      } catch (err) {
        if (activeRequestKey.current !== requestKey) return;
        console.error('[Discover] Error al buscar en catálogo:', err);
        failedRequestKey.current = requestKey;
        setGlobalError(err?.message || t('pages.discover.globalSearchError'));
      } finally {
        if (activeRequestKey.current === requestKey) {
          activeRequestKey.current = null;
          setGlobalLoading(false);
        }
      }
    },
    [setSearchState, t],
  );

  useEffect(() => {
    if (activeTab === 'catalog') {
      if (globalQuery) {
        if (!searchState || searchState.query !== globalQuery || searchState.page !== globalPage) {
          loadGlobalResults(globalQuery, globalPage);
        }
      } else if (searchState?.hasSearched) {
        if (typeof setSearchState === 'function') {
          setSearchState({
            query: '',
            page: 1,
            animes: [],
            pagination: { total: 0, current_page: 1, last_visible_page: 1, has_next_page: false },
            hasSearched: false,
          });
        }
      }
    }
  }, [activeTab, globalQuery, globalPage, searchState, loadGlobalResults, setSearchState]);

  const handleTabChange = (nextTab) => {
    if (nextTab === activeTab) return;
    setHistoryOpen(false);
    if (nextTab === 'catalog') {
      updateSearchParams({ tab: 'catalog', q: null, page: null }, { replace: false });
    } else {
      updateSearchParams({ tab: null, q: null, page: null }, { replace: false });
    }
    scrollToTop();
  };

  // Botón puente táctico: saltar de temporadas a catálogo global con el término escrito
  const handleSwitchToGlobal = (term) => {
    if (globalLoading || activeRequestKey.current || pendingSubmitRef.current) return;
    pendingSubmitRef.current = true;
    const trimmed = (term || '').trim();
    addHistory(trimmed);
    setHistoryOpen(false);
    updateSearchParams({ tab: 'catalog', q: trimmed, page: null });
    setGlobalInputValue(trimmed);
    scrollToTop();
  };

  const handleSeasonSelect = (seasonId) => {
    if (seasonId === selectedSeason) return;
    updateSearchParams({ season: seasonId }, { resetPage: true });
    scrollToTop();
  };

  const handleYearStep = (delta) => {
    const nextYear = selectedYear + delta;
    if (nextYear < 1970 || nextYear > currentDefaults.year + 2) return;
    updateSearchParams({ year: nextYear }, { resetPage: true });
    scrollToTop();
  };

  const handleFormatSelect = (typeId) => {
    if (typeId === selectedType) return;
    updateSearchParams({ type: typeId }, { resetPage: true });
    scrollToTop();
  };

  const handleSeasonSearch = (term) => {
    updateSearchParams({ q: term }, { resetPage: true, replace: true });
  };

  const handleSeasonPageChange = (newPage) => {
    updateSearchParams({ page: newPage }, { resetPage: false });
    scrollToTop();
  };

  const submitGlobalQuery = (value) => {
    const newQuery = value.trim();
    if (!newQuery || globalLoading || activeRequestKey.current || pendingSubmitRef.current) return;
    addHistory(newQuery);
    setGlobalInputValue(newQuery);
    setHistoryOpen(false);
    if (newQuery !== globalQuery || globalPage !== 1) {
      pendingSubmitRef.current = true;
      updateSearchParams({ q: newQuery, page: null });
    }
  };

  const handleGlobalSearchSubmit = (e) => {
    e.preventDefault();
    if (composingRef.current || e.nativeEvent.isComposing) return;
    submitGlobalQuery(globalInputValue);
  };

  const handleHistoryRemove = (item, index) => {
    const undo = removeHistory(item);
    if (!undo) return;
    showToast(t('pages.discover.searchRemovedToast'), 'info', 8000, {
      action: {
        label: t('common.undo'),
        onClick: () => {
          if (undo() === 'full') {
            showToast(t('pages.discover.historyFullToast'), 'info');
          }
        },
      },
    });
    requestAnimationFrame(() => {
      const rows = historyWrapperRef.current?.querySelectorAll(`.${styles.historyRow}`);
      const row = rows?.[Math.min(index, rows.length - 1)];
      const nextControl = row?.querySelector('button:not(:disabled)');
      (nextControl || historyInputRef.current)?.focus();
    });
  };

  const handleHistoryKeyDown = (event, index) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      historyInputRef.current?.focus();
      setHistoryOpen(false);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const offset = event.key === 'ArrowDown' ? 1 : -1;
      const next = Math.max(0, Math.min(visibleHistory.length - 1, index + offset));
      historyButtonsRef.current[next]?.focus();
    }
  };

  const handleGlobalClear = () => {
    setHistoryOpen(false);
    setGlobalInputValue('');
    updateSearchParams({ q: null, page: null });
  };

  const handleGlobalPageChange = (newPage) => {
    if (newPage === globalPage) return;
    updateSearchParams({ page: newPage });
    scrollToTop();
  };

  const filteredSeasonAnimes = useMemo(() => {
    const needle = normalizeSearchText(seasonSearchTerm);

    return seasonAnimeList.filter((anime) => {
      if (needle) {
        const titleMatch =
          normalizeSearchText(anime.title).includes(needle) ||
          normalizeSearchText(anime.title_english).includes(needle) ||
          normalizeSearchText(anime.title_romaji).includes(needle);
        if (!titleMatch) return false;
      }

      if (selectedType !== 'ALL') {
        const formatMatch =
          anime.format === selectedType ||
          anime.type === selectedType ||
          (selectedType === 'TV' && (anime.format === 'TV_SHORT' || anime.type === 'TV_SHORT'));
        if (!formatMatch) return false;
      }

      return true;
    });
  }, [seasonAnimeList, seasonSearchTerm, selectedType]);

  const totalSeasonPages = Math.max(1, Math.ceil(filteredSeasonAnimes.length / DISCOVER_PAGE_SIZE));
  const safeSeasonPage = Math.min(seasonPage, totalSeasonPages);
  const displayedSeasonAnimes = useMemo(() => {
    const start = (safeSeasonPage - 1) * DISCOVER_PAGE_SIZE;
    return filteredSeasonAnimes.slice(start, start + DISCOVER_PAGE_SIZE);
  }, [filteredSeasonAnimes, safeSeasonPage]);

  const headerStats = useMemo(() => {
    const myAnimesMap = data?.myAnimes || {};
    let inListCount = 0;
    let scoredCount = 0;
    let scoreSum = 0;

    for (const anime of seasonAnimeList) {
      const id = anime.malId || anime.mal_id || anime.id;
      if (myAnimesMap[id]) inListCount++;
      if (anime.score > 0) {
        scoreSum += Number(anime.score);
        scoredCount++;
      }
    }

    const avgScore = scoredCount > 0 ? (scoreSum / scoredCount).toFixed(1) : null;
    return {
      total: seasonAnimeList.length,
      inList: inListCount,
      avgScore,
    };
  }, [seasonAnimeList, data?.myAnimes]);

  const handleAcceptFolder = useCallback(
    async (animeId, folderName, fallbackEntry) => {
      if (linkLockRef.current) return;
      linkLockRef.current = true;
      setIsLinking(true);
      try {
        let accepted = false;
        const nextMyAnimes = await setMyAnimes((prev, state) => {
          const current = prev[animeId];
          if (
            !current ||
            current.folderName !== fallbackEntry.folderName ||
            current.linkedFolderKind !== fallbackEntry.linkedFolderKind ||
            availabilityRef.current.availability !== 'available' ||
            availabilityRef.current.root !== normalizeLibraryRoot(state?.folderPath) ||
            !isAvailableLinkFolder(folderName, animeId, state?.localFiles, prev)
          ) {
            return prev;
          }
          accepted = true;
          return {
            ...prev,
            [animeId]: acceptSuggestedFolder(
              current,
              findFolderByIdentity(state?.localFiles, folderName)?.[1],
              { myAnimes: prev },
            ),
          };
        }, { awaitSave: true });
        if (!discoverMountedRef.current) return;
        if (!accepted) {
          setConfirmModal(null);
          setLinkModal(null);
          setFolderSearch('');
          showToast(t('pages.discover.toastFolderUnavailable'), 'warn');
          return;
        }
        setConfirmModal(null);
        setLinkModal(null);
        setFolderSearch('');
        performSync(nextMyAnimes);
        showToast(t('pages.discover.linkModalSuccess'), 'success');
      } catch {
        if (discoverMountedRef.current) {
          showToast(t('pages.discover.toastFolderLinkError'), 'warn');
        }
      } finally {
        linkLockRef.current = false;
        if (discoverMountedRef.current) setIsLinking(false);
      }
    },
    [performSync, setMyAnimes, showToast, t],
  );

  const handleRejectFolder = useCallback(
    async (animeId, folderName) => {
      setConfirmModal(null);
      try {
        const nextMyAnimes = await setMyAnimes((prev, state) => {
          if (!prev[animeId]) return prev;
          return {
            ...prev,
            [animeId]: rejectSuggestedFolder(
              prev[animeId],
              findFolderByIdentity(state?.localFiles, folderName)?.[1] || folderName,
            ),
          };
        });
        performSync(nextMyAnimes);
      } catch {
        showToast(t('pages.discover.toastFolderLinkError'), 'warn');
      }
    },
    [performSync, setMyAnimes, showToast, t],
  );

  const filteredModalFolders = useMemo(() => {
    const folders = linkModal?.folders || [];
    if (!folderSearch.trim()) return folders;
    const query = folderSearch.toLowerCase();
    return folders.filter((folder) => (folder.folderName || folder.key || '').toLowerCase().includes(query));
  }, [folderSearch, linkModal]);

  const handleToggleLibrary = async (anime, animeId) => {
    if (linkLockRef.current) return;
    const existing = data?.myAnimes?.[animeId];

    if (existing) {
      const progress = getAnimeProgressDetails(existing);

      if (!progress.hasProgress) {
        // Toggle instantáneo: acción reversible sin datos que perder (0 ms, cero modal)
        const previousEntry = existing;
        const nextMyAnimes = await setMyAnimes((prev) => {
          const next = { ...prev };
          delete next[animeId];
          return next;
        });
        if (existing.folderName) {
          performSync(nextMyAnimes);
        }
        const animeTitle = getPreferredAnimeTitle(anime, titleLanguage, previousEntry.title || t('common.seriesFallback'));
        const poster = anime.coverImage || anime.images?.jpg?.large_image_url || previousEntry.coverImage || '';
        showToast(t('pages.discover.removedToast'), 'info', 6000, {
          kicker: t('pages.hudToast.kickerWatchlist'),
          title: animeTitle,
          poster,
          action: {
            label: t('common.undo'),
            onClick: async () => {
              const restoredMyAnimes = await setMyAnimes((prev) => (prev[animeId] ? prev : { ...prev, [animeId]: previousEntry }));
              if (previousEntry.folderName) {
                performSync(restoredMyAnimes);
              }
            },
          },
        });
        return;
      }

      // Serie con progreso significativo: modal contextual con desglose de impacto
      setConfirmModal({
        variant: 'danger',
        badge: t('pages.library.modals.dangerBadge'),
        title: t('pages.discover.removeTitle'),
        message: t('pages.discover.removeMsg', { title: getPreferredAnimeTitle(anime, titleLanguage, '') }),
        reasons: progress.reasons,
        confirmLabel: t('pages.discover.removeConfirm'),
        onConfirm: async () => {
          setConfirmModal(null);
          const nextMyAnimes = await setMyAnimes((prev) => {
            const next = { ...prev };
            delete next[animeId];
            return next;
          });
          if (existing.folderName) {
            performSync(nextMyAnimes);
          }
        },
      });
      return;
    }

    // Smart toggle: añadir seguimiento sin iniciar una operación de archivos.
    linkLockRef.current = true;
    setIsLinking(true);
    const requestId = ++linkRequestRef.current;
    const isCurrent = () => discoverMountedRef.current && requestId === linkRequestRef.current;
    let addedEntry = null;
    let latestMyAnimes = data?.myAnimes || {};
    try {
      const entry = buildStoredAnimeEntry(anime, { malId: animeId });
      let didAdd = false;
      const savedMyAnimes = await setMyAnimes((prev) => {
        if (!isCurrent() || prev[animeId]) return prev;
        didAdd = true;
        return { ...prev, [animeId]: entry };
      }, { awaitSave: true });
      if (savedMyAnimes && typeof savedMyAnimes === 'object') {
        latestMyAnimes = savedMyAnimes;
      }
      if (didAdd && isCurrent()) {
        addedEntry = entry;
        showToast(t('pages.discover.addedToast'), 'info');
      }
    } catch {
      if (isCurrent()) showToast(t('pages.discover.addErrorToast'), 'warn');
    } finally {
      linkLockRef.current = false;
      if (isCurrent()) setIsLinking(false);
    }

    if (addedEntry && isCurrent() && libraryAvailability === 'available') {
      const candidates = (findAnimeFolderCandidates(addedEntry, availableLocalFiles, { onlyWithFiles: true }) || [])
        .map(([key, folder]) => ({ key, ...folder }))
        .filter((folder) =>
          isAvailableLinkFolder(
            folder.groupId || folder.key || folder.folderName,
            animeId,
            availableLocalFiles,
            latestMyAnimes,
          ),
        );
      if (candidates.length === 1) {
        const folder = candidates[0];
        const folderKey = folder.groupId || folder.key || folder.folderName;
        setConfirmModal({
          variant: 'primary',
          badge: t('pages.discover.linkModalBadge'),
          title: t('pages.discover.linkModalTitle'),
          message: t('pages.discover.linkModalMessage', {
            folder: folder.folderName || folder.key,
            count: folder.files?.length || 0,
          }),
          confirmLabel: t('pages.discover.linkModalConfirm'),
          onConfirm: () => handleAcceptFolder(animeId, folderKey, addedEntry),
          onCancel: () => handleRejectFolder(animeId, folderKey),
        });
      } else if (candidates.length > 1) {
        setLinkModal({ animeId, entry: addedEntry, folders: candidates });
      }
    }
  };

  const globalAnimes = searchState?.animes || [];
  const globalPagination = searchState?.pagination || {
    total: 0,
    current_page: 1,
    last_visible_page: 1,
  };
  const hasSearched = Boolean(searchState?.hasSearched);
  const globalResultCount = globalPagination.total || globalAnimes.length;

  return (
    <>
      <div className={styles.page}>
      <HudHeader
        title={activeTab === 'seasons' ? t('pages.discover.titleDiscover') : t('pages.discover.titleSearch')}
        kicker={
          activeTab === 'seasons' ? t('pages.discover.kickerDiscover') : t('pages.discover.kickerSearch')
        }
        meta={
          activeTab === 'seasons' ? (
            <div className={styles.archiveMeta}>
              <span>
                <strong>{headerStats.total}</strong> {t('pages.discover.seriesWord')}
              </span>
              <span className={styles.metaDot} aria-hidden="true">
                ·
              </span>
              <span>
                <strong>{headerStats.inList}</strong> {t('pages.discover.inYourList')}
              </span>
              {headerStats.avgScore && (
                <>
                  <span className={styles.metaDot} aria-hidden="true">
                    ·
                  </span>
                  <span>
                    {t('pages.discover.average')} <strong>★ {headerStats.avgScore}</strong>
                  </span>
                </>
              )}
            </div>
          ) : hasSearched ? (
            <div className={styles.archiveMeta}>
              <span>
                <strong>{globalResultCount}</strong> {t('pages.discover.resultCount', { count: globalResultCount })}
              </span>
            </div>
          ) : (
            <div className={styles.archiveMeta}>
              <span>{t('pages.discover.searchCatalogHint')}</span>
            </div>
          )
        }
        rightSlot={
          <TacticalTabs
            tabs={discoverTabs}
            activeTab={activeTab}
            onChange={handleTabChange}
            ariaLabel={t('pages.discover.tabsAria')}
          />
        }
      />

      {activeTab === 'seasons' && (
        <div id="tabpanel-seasons" role="tabpanel" aria-labelledby="tab-seasons">
          <nav className={styles.secondaryNav} aria-label={t('pages.discover.seasonYearAria')}>
            <div className={styles.seasonPills} role="group" aria-label={t('pages.discover.seasonGroupAria')}>
              {seasons.map((season) => {
                const isActive = selectedSeason === season.id;
                return (
                  <button
                    key={season.id}
                    type="button"
                    className={styles.seasonPill}
                    data-active={isActive ? 'true' : undefined}
                    onClick={() => handleSeasonSelect(season.id)}
                    aria-pressed={isActive}
                  >
                    {season.label}
                  </button>
                );
              })}
            </div>

            <div className={styles.yearStepper} role="group" aria-label={t('pages.discover.yearSelectorAria')}>
              <button
                type="button"
                className={styles.stepperBtn}
                onClick={() => handleYearStep(-1)}
                aria-label={t('pages.discover.prevYearAria')}
              >
                ◀
              </button>
              <span className={styles.yearDisplay}>{selectedYear}</span>
              <button
                type="button"
                className={styles.stepperBtn}
                onClick={() => handleYearStep(1)}
                disabled={selectedYear >= currentDefaults.year + 1}
                aria-label={t('pages.discover.nextYearAria')}
              >
                ▶
              </button>
            </div>
          </nav>

          {seasonError && (
            <div className={styles.offlineBanner} role="alert">
              <div className={styles.offlineInfo}>
                <span aria-hidden="true">[ ! ]</span>
                <p>{seasonError}</p>
              </div>
              <button type="button" className={styles.retryBtn} onClick={loadSeasonData}>
                {t('common.retry').toUpperCase()}
              </button>
            </div>
          )}

          <section
            className={styles.commandBar}
            aria-label={t('pages.discover.commandBarAria')}
          >
            <nav className={styles.filterRail} aria-label={t('pages.discover.formatFilterAria')}>
              {formatOptions.map((opt) => {
                const isActive = selectedType === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={[styles.filterChip, isActive && styles.filterChipActive]
                      .filter(Boolean)
                      .join(' ')}
                    onClick={() => handleFormatSelect(opt.id)}
                    aria-pressed={isActive}
                  >
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </nav>

            <div className={styles.searchWrapper}>
              <SearchLocal
                onSearch={handleSeasonSearch}
                placeholder={t('pages.discover.seasonSearchPlaceholder')}
                initialValue={seasonSearchTerm}
              />
            </div>
          </section>

          {seasonLoading ? (
            <div className={styles.loadingContainer} aria-busy="true">
              <div className={styles.loadingBox}>
                <LoadingSpinner size={44} compact />
                <span className={styles.loadingText}>
                  {t('pages.discover.syncingSeason', { season: t(`pages.discover.seasons.${selectedSeason}`), year: selectedYear })}
                </span>
              </div>
            </div>
          ) : filteredSeasonAnimes.length === 0 ? (
            <div className={styles.emptyGrid}>
              <div className={styles.emptyGlyph} aria-hidden="true">
                [ Ø ]
              </div>
              <h2 className={styles.emptyTitle}>{t('pages.discover.emptySeasonTitle')}</h2>
              {seasonSearchTerm ? (
                <>
                  <p>
                    {t('pages.discover.emptySeasonSearchDesc', { term: seasonSearchTerm })}
                  </p>
                  <button
                    type="button"
                    className={styles.tacticalBridgeBtn}
                    onClick={() => handleSwitchToGlobal(seasonSearchTerm)}
                  >
                    <SearchIcon className={styles.bridgeIcon} aria-hidden="true" />
                    <span>{t('pages.discover.searchGlobalBridge', { term: seasonSearchTerm })}</span>
                  </button>
                </>
              ) : (
                <p>{t('pages.discover.emptySeasonDefaultDesc')}</p>
              )}
            </div>
          ) : (
            <>
              <section
                key={`${selectedSeason}-${selectedYear}-${selectedType}-${safeSeasonPage}`}
                className={styles.gridContainer}
                aria-label={t('pages.discover.seasonGridAria')}
              >
                {displayedSeasonAnimes.map((anime, index) => {
                  const animeId = anime.malId || anime.mal_id || anime.id;
                  const inLibraryData = data?.myAnimes?.[animeId] || null;

                  return (
                    <DiscoverAnimeCard
                      key={animeId || index}
                      anime={anime}
                      inLibraryData={inLibraryData}
                      onToggleLibrary={handleToggleLibrary}
                      isUpdating={isLinking}
                      instant={isPop}
                    />
                  );
                })}
              </section>

              <Pagination
                currentPage={safeSeasonPage}
                totalPages={totalSeasonPages}
                totalItems={filteredSeasonAnimes.length}
                pageSize={DISCOVER_PAGE_SIZE}
                onPageChange={handleSeasonPageChange}
                itemLabel={t('pages.discover.paginationSeasonItem')}
                ariaLabel={t('pages.discover.paginationSeasonAria')}
              />
            </>
          )}
        </div>
      )}

      {activeTab === 'catalog' && (
        <div
          id="tabpanel-catalog"
          role="tabpanel"
          aria-labelledby="tab-catalog"
          className={styles.globalMode}
        >
          <div
            className={styles.commandBarWrapper}
            data-history-open={showHistory || undefined}
            ref={historyWrapperRef}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setHistoryOpen(false);
            }}
          >
            <form className={styles.commandBarGlobal} onSubmit={handleGlobalSearchSubmit}>
              <SearchIcon className={styles.searchIcon} aria-hidden="true" />
              <input
                type="text"
                ref={historyInputRef}
                className={styles.commandInput}
                placeholder={t('pages.discover.globalSearchPlaceholder')}
                value={globalInputValue}
                onChange={(e) => { setGlobalInputValue(e.target.value); setHistoryOpen(true); }}
                onFocus={() => setHistoryOpen(true)}
                onCompositionStart={() => { composingRef.current = true; }}
                onCompositionEnd={() => { composingRef.current = false; }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && historyOpen && !composingRef.current) {
                    event.preventDefault();
                    setHistoryOpen(false);
                  } else if (event.key === 'ArrowDown' && showHistory && !composingRef.current) {
                    event.preventDefault();
                    historyButtonsRef.current[0]?.focus();
                  }
                }}
                aria-describedby={showHistory ? 'catalog-search-history-title' : undefined}
                spellCheck="false"
                autoComplete="off"
                aria-label={t('pages.discover.globalSearchAria')}
              />
              {globalInputValue && (
                <button
                  type="button"
                  className={styles.clearBtn}
                  onClick={handleGlobalClear}
                  aria-label={t('pages.discover.clearSearchAria')}
                >
                  <CloseIcon aria-hidden="true" />
                </button>
              )}
              <button
                type="submit"
                className={styles.commandAction}
                disabled={globalLoading || !globalInputValue.trim()}
              >
                {t('pages.discover.searchBtn')}
              </button>
            </form>
            {!showHistory && historyUnavailable && (
              <p className={styles.historyNotice} role="status">{t('pages.discover.historySessionOnly')}</p>
            )}
            {showHistory && (
              <section className={styles.historyPanel} aria-labelledby="catalog-search-history-title">
                <h2 id="catalog-search-history-title" className={styles.historyTitle}>{t('pages.discover.recentSearches')}</h2>
                {historyUnavailable && (
                  <p className={styles.historyNotice} role="status">{t('pages.discover.historySessionOnly')}</p>
                )}
                <ul className={styles.historyList}>
                  {visibleHistory.map((item, index) => (
                    <li key={item} className={styles.historyRow}>
                      <button
                        type="button"
                        className={styles.historySelect}
                        data-history-select
                        ref={(node) => { historyButtonsRef.current[index] = node; }}
                        onKeyDown={(event) => handleHistoryKeyDown(event, index)}
                        onClick={() => submitGlobalQuery(item)}
                        disabled={globalLoading}
                      >
                        <SearchIcon className={styles.historyItemIcon} aria-hidden="true" />
                        <span className={styles.historyItemText}>{item}</span>
                      </button>
                      <button
                        type="button"
                        className={styles.historyRemove}
                        aria-label={t('pages.discover.removeSearchAria', { item })}
                        onKeyDown={(event) => handleHistoryKeyDown(event, index)}
                        onClick={() => handleHistoryRemove(item, index)}
                      ><CloseIcon aria-hidden="true" /></button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>

          {globalLoading ? (
            <div className={styles.loadingContainer} aria-busy="true">
              <div className={styles.loadingBox}>
                <LoadingSpinner size={44} compact />
                <span className={styles.loadingText}>{t('pages.discover.queryingAniList')}</span>
              </div>
            </div>
          ) : globalError ? (
            <RetryPanel
              message={globalError}
              onRetry={() => loadGlobalResults(globalQuery, globalPage, { force: true })}
              compact
            />
          ) : hasSearched ? (
            <>
              <div className={styles.resultsHeader}>
                <div className={styles.resultsCount}>
                  {t('pages.discover.resultsColon')} <span>{globalPagination.total || globalAnimes.length}</span>
                </div>
                {globalQuery && (
                  <div className={styles.queryHighlight}>&quot;{globalQuery}&quot;</div>
                )}
                <div className={styles.resultsLine} aria-hidden="true"></div>
              </div>

              {globalAnimes.length === 0 ? (
                <div className={styles.emptyState}>
                  <span className={styles.stateGlyph} aria-hidden="true">
                    [ Ø ]
                  </span>
                  <h2 className={styles.stateTitle}>{t('pages.discover.noMatchesTitle')}</h2>
                  <p className={styles.emptyText}>
                    {t('pages.discover.noMatchesDesc', { query: globalQuery })}
                  </p>
                </div>
              ) : (
                <>
                  <section
                    className={styles.gridContainer}
                    aria-label={t('pages.discover.globalGridAria')}
                  >
                    {globalAnimes.map((anime, index) => {
                      const animeId = anime.malId || anime.mal_id || anime.id;
                      return (
                        <DiscoverAnimeCard
                          key={`search-${animeId}-${index}`}
                          anime={anime}
                          inLibraryData={data?.myAnimes?.[animeId]}
                          onToggleLibrary={handleToggleLibrary}
                          isUpdating={isLinking}
                          instant={isPop}
                        />
                      );
                    })}
                  </section>

                  {(globalPagination.last_visible_page || 1) > 1 && (
                    <div className={styles.paginationWrapper}>
                      <Pagination
                        currentPage={globalPagination.current_page || 1}
                        totalPages={globalPagination.last_visible_page || 1}
                        totalItems={globalPagination.total || globalAnimes.length}
                        pageSize={SEARCH_PAGE_SIZE}
                        onPageChange={handleGlobalPageChange}
                        ariaLabel={t('pages.discover.paginationGlobalAria')}
                      />
                    </div>
                  )}
                </>
              )}
            </>
          ) : (
            <div className={styles.initialState}>
              <span
                className={[styles.stateGlyph, styles.initialGlyph].join(' ')}
                aria-hidden="true"
              >
                [ ? ]
              </span>
              <h2 className={styles.stateTitle}>{t('pages.discover.initialTitle')}</h2>
              <p className={styles.stateDesc}>
                {t('pages.discover.initialDesc')}
              </p>
              <div className={styles.searchHint}>
                <span className={styles.hintText}>{t('pages.discover.press')}</span>
                <span className={styles.keyBadge}>ENTER</span>
                <span className={styles.hintText}>{t('pages.discover.or')}</span>
                <span className={styles.keyBadge}>{t('pages.discover.searchBtn')}</span>
              </div>
            </div>
          )}
        </div>
      )}

      </div>

      {confirmModal && (
        <ConfirmModal
          isOpen={true}
          title={confirmModal.title}
          subtitle={confirmModal.subtitle}
          kicker={confirmModal.kicker}
          message={confirmModal.message}
          confirmLabel={confirmModal.confirmLabel || t('pages.library.modals.confirmDefault')}
          cancelLabel={confirmModal.cancelLabel || t('pages.library.modals.cancelDefault')}
          variant={confirmModal.variant || 'danger'}
          badge={confirmModal.badge}
          reasons={confirmModal.reasons}
          files={confirmModal.files || confirmModal.filesList}
          safeNote={confirmModal.safeNote}
          dangerNote={confirmModal.dangerNote}
          isLoading={isLinking}
          onConfirm={confirmModal.onConfirm}
          onCancel={confirmModal.onCancel || (() => setConfirmModal(null))}
        />
      )}

      {linkModal && (
        <FolderLinkModal
          isOpen={true}
          isLoading={isLinking}
          animeTitle={getPreferredAnimeTitle(linkModal.entry, titleLanguage, linkModal.entry?.title || '')}
          folders={filteredModalFolders}
          searchQuery={folderSearch}
          onSearchChange={setFolderSearch}
          onSelectFolder={(folderName) =>
            handleAcceptFolder(linkModal.animeId, folderName, linkModal.entry)
          }
          onClose={() => {
            setLinkModal(null);
            setFolderSearch('');
          }}
        />
      )}
    </>
  );
}

export default Discover;
