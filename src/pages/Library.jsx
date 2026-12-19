import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams, useNavigationType } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useStore } from '../hooks/useStore';
import { useToast } from '../hooks/useToast';
import { useLibrary } from '../context/LibraryContext';
import { useOptionalPlaybackContext } from '../context/PlaybackContext';
import useSafeAsync from '../hooks/useSafeAsync';
import { deleteFolderFromDisk, deleteVirtualFolderFiles, openLibraryFolder, selectFolder } from '../services/fileSystem';
import { acceptSuggestedFolder, unlinkAnimeFolder, isAvailableLinkFolder } from '../utils/linkingState';
import { getRemainingAnimeFiles } from '../utils/deletionFiles';
import { getAnimeProgressDetails } from '../utils/animeProgress';
import {
  buildLibraryViewModel,
  DEFAULT_SORT_ORDER_BY_KEY,
  LIBRARY_SORT_KEYS,
  sortLibraryAnimeEntries,
} from '../utils/libraryView';
import { getPreferredAnimeTitle } from '../utils/animeEntry';
import { useTitleLanguage } from '../hooks/useTitleLanguage';
import { normalizeFolderIdentity, normalizeLibraryRoot, findFolderByIdentity, getFolderKind } from '../utils/folderIdentity';
import { DEFAULT_LIBRARY_PREFERENCES, normalizeUserPreferences } from '../utils/userPreferences';
import { ORPHAN_ANIME_ID } from '../constants';
import Button from '../components/ui/Button';
import ConfirmModal from '../components/ui/ConfirmModal';
import FolderLinkModal from '../components/ui/FolderLinkModal';
import LoadingSpinner from '../components/ui/LoadingSpinner';
import Pagination from '../components/ui/Pagination';
import LibraryAnimeCard from '../components/anime/LibraryAnimeCard';
import LibraryPreviewPanel from '../components/anime/LibraryPreviewPanel';
import { preloadImageUrl } from '../utils/imageCache';
import TacticalTabs from '../components/ui/TacticalTabs';
import { SyncStatusBadge } from '../components/ui/SyncStatusBadge';
import { ContextualGuide, GuideHelpTrigger } from '../components/ui/ContextualGuide';
import styles from './Library.module.css';
import SearchLocal from '../components/anime/SearchLocal';
import { normalizeSearchText } from '../utils/searchText';
import { GridIcon, ListIcon, FolderIcon, AlertCircleIcon } from '../components/icons';
import { formatDisplayPath } from '../utils/backupConfig';

const LIBRARY_PAGE_SIZE = 35;

const SORT_KEYS = LIBRARY_SORT_KEYS;

const SORT_OPTION_KEYS = [
  SORT_KEYS.ADDED_AT,
  SORT_KEYS.TITLE,
  SORT_KEYS.LAST_WATCHED,
  SORT_KEYS.AIRING_DATE,
];

const scrollToTop = () => {
  const scrollContainer = document.querySelector('main') || window;
  scrollContainer.scrollTo({ top: 0, behavior: 'smooth' });
};

const LIBRARY_FILTERS = {
  ALL: 'ALL',
  LINKED: 'LINKED',
  NOT_LINKED: 'NOT_LINKED',
};

const STATUS_FILTER_META = [
  { id: 'total', statKey: 'total', userFilter: 'ALL' },
  { id: 'watching', statKey: 'watching', userFilter: 'WATCHING' },
  { id: 'plan-to-watch', statKey: 'planToWatch', userFilter: 'PLAN_TO_WATCH' },
  { id: 'completed', statKey: 'completed', userFilter: 'COMPLETED' },
  { id: 'paused', statKey: 'paused', userFilter: 'PAUSED' },
  { id: 'dropped', statKey: 'dropped', userFilter: 'DROPPED' },
];

const ARCHIVE_FILTER_META = [
  { id: 'all', statKey: 'total', libraryFilter: LIBRARY_FILTERS.ALL },
  { id: 'linked', statKey: 'linked', libraryFilter: LIBRARY_FILTERS.LINKED },
  { id: 'not-linked', statKey: 'notLinked', libraryFilter: LIBRARY_FILTERS.NOT_LINKED },
];

function Library() {
  const { t } = useTranslation();
  const titleLanguage = useTitleLanguage();
  const sortOptions = useMemo(
    () => SORT_OPTION_KEYS.map((value) => ({ value, label: t(`pages.library.sort.${value}`) })),
    [t],
  );
  const statusFilters = useMemo(
    () => STATUS_FILTER_META.map((item) => ({ ...item, label: t(`pages.library.status.${item.id}`) })),
    [t],
  );
  const archivesFilters = useMemo(
    () => ARCHIVE_FILTER_META.map((item) => ({ ...item, label: t(`pages.library.archives.${item.id}`) })),
    [t],
  );
  const { data, loading, libraryScopeReady, libraryScopeError, loadError, reloadStore, setMyAnimes, setFolderPath, setSettings, retryLibraryScope } =
    useStore();
  const { performSync, performAutomaticSync = performSync, syncLibraryDetailed, syncing, localFilesIndex, lastSyncTime, scanError, libraryAvailability } = useLibrary();
  const playback = useOptionalPlaybackContext();
  const { showToast } = useToast();
  const availabilityRef = useRef(libraryAvailability);
  availabilityRef.current = { availability: libraryAvailability, root: normalizeLibraryRoot(data.folderPath) };
  const libraryScopeReadyRef = useRef(libraryScopeReady);
  libraryScopeReadyRef.current = libraryScopeReady;
  const libraryMountedRef = useRef(true);
  const libraryLinkLockRef = useRef(null);
  const libraryLinkRequestRef = useRef(0);
  const libraryRootRef = useRef(normalizeLibraryRoot(data.folderPath));
  const unlinkLockRef = useRef(new Set());
  const [unlinkingIds, setUnlinkingIds] = useState(() => new Set());
  const { safeExecute } = useSafeAsync();
  const [confirmModal, setConfirmModal] = useState(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isSelectingFolder, setIsSelectingFolder] = useState(false);
  const [isGuideOpen, setIsGuideOpen] = useState(false);
  const selectingFolderLockRef = useRef(false);
  const handlePickLibraryFolder = useCallback(async () => {
    if (selectingFolderLockRef.current) return;
    if (typeof setFolderPath !== 'function' || typeof selectFolder !== 'function') {
      return;
    }
    selectingFolderLockRef.current = true;
    setIsSelectingFolder(true);
    try {
      const selectedPath = await selectFolder();
      if (!libraryMountedRef.current || !selectedPath) return;
      await setFolderPath(selectedPath);
    } catch (error) {
      console.error('[Library] Error eligiendo carpeta:', error);
      if (libraryMountedRef.current) {
        showToast(t('config.library.folderError'), 'error');
      }
    } finally {
      selectingFolderLockRef.current = false;
      if (libraryMountedRef.current) {
        setIsSelectingFolder(false);
      }
    }
  }, [setFolderPath, showToast, t]);
  const [isSavingLibraryLink, setIsSavingLibraryLink] = useState(false);
  const [linkingAnime, setLinkingAnime] = useState(null);
  const [folderSearch, setFolderSearch] = useState('');
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const navType = useNavigationType();
  const isPop = navType === 'POP';
  const resolveSavedLibraryPreferences = () => {
    if (loading || loadError) return null;
    const saved = normalizeUserPreferences(data.settings).libraryPreferences;
    return saved.rememberViewAndSort ? saved : DEFAULT_LIBRARY_PREFERENCES;
  };
  const [libraryPreferences, setLibraryPreferences] = useState(resolveSavedLibraryPreferences);
  if (!loading && !loadError && libraryPreferences === null) {
    setLibraryPreferences(resolveSavedLibraryPreferences());
  }
  const currentPreferences = libraryPreferences ?? DEFAULT_LIBRARY_PREFERENCES;

  useEffect(() => {
    libraryMountedRef.current = true;
    return () => {
      libraryMountedRef.current = false;
      libraryLinkRequestRef.current += 1;
      libraryLinkLockRef.current = null;
    };
  }, []);

  useEffect(() => {
    const nextRoot = normalizeLibraryRoot(data.folderPath);
    if (libraryRootRef.current === nextRoot) return;
    libraryRootRef.current = nextRoot;
    libraryLinkRequestRef.current += 1;
    libraryLinkLockRef.current = null;
    setIsSavingLibraryLink(false);
    setConfirmModal((current) => current?.linkOperation ? null : current);
    setLinkingAnime(null);
    setFolderSearch('');
  }, [data.folderPath]);

  const activeCollectionView = searchParams.get('view') === 'local' ? 'LOCAL_FILES' : 'ANIMES';
  const userFilter = searchParams.get('user') || 'ALL';
  const libraryFilter = searchParams.get('lib') || LIBRARY_FILTERS.ALL;
  const searchTerm = searchParams.get('q') || '';
  const urlSort = searchParams.get('sort');
  const urlOrder = searchParams.get('order');
  const sortKey = Object.values(SORT_KEYS).includes(urlSort) ? urlSort : currentPreferences.sortKey;
  const sortOrder = ['ASC', 'DESC'].includes(urlOrder) ? urlOrder : currentPreferences.sortOrder;
  const currentPage = Math.max(1, parseInt(searchParams.get('page') || '1', 10));

  const [sortOpen, setSortOpen] = useState(false);
  const sortRef = useRef(null);
  const sortTriggerRef = useRef(null);

  const [statusOpen, setStatusOpen] = useState(false);
  const statusRef = useRef(null);
  const statusTriggerRef = useRef(null);

  const [filesOpen, setFilesOpen] = useState(false);
  const filesRef = useRef(null);
  const filesTriggerRef = useRef(null);

  useEffect(() => {
    const handleClickOutside = (event) => {
      if (sortRef.current && !sortRef.current.contains(event.target)) {
        setSortOpen(false);
      }
      if (statusRef.current && !statusRef.current.contains(event.target)) {
        setStatusOpen(false);
      }
      if (filesRef.current && !filesRef.current.contains(event.target)) {
        setFilesOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const closeSortMenu = useCallback(() => {
    setSortOpen(false);
    sortTriggerRef.current?.focus();
  }, []);

  const closeStatusMenu = useCallback(() => {
    setStatusOpen(false);
    statusTriggerRef.current?.focus();
  }, []);

  const closeFilesMenu = useCallback(() => {
    setFilesOpen(false);
    filesTriggerRef.current?.focus();
  }, []);

  const updateSearchParams = useCallback(
    (updates, { resetPage = false, replace = false } = {}) => {
      if (typeof setSearchParams !== 'function') return;
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          Object.entries(updates).forEach(([key, val]) => {
            if (
              val === null ||
              val === undefined ||
              val === '' ||
              val === 'ALL' ||
              (key === 'page' && Number(val) <= 1) ||
              (key === 'view' && val === 'animes')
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
    [setSearchParams],
  );

  const viewMode = currentPreferences.viewMode;
  const [isDesktopSplit, setIsDesktopSplit] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
    return window.matchMedia('(min-width: 1024px)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mediaQuery = window.matchMedia('(min-width: 1024px)');
    const handleChange = (event) => setIsDesktopSplit(Boolean(event.matches));
    setIsDesktopSplit(Boolean(mediaQuery.matches));
    mediaQuery.addEventListener?.('change', handleChange);
    return () => mediaQuery.removeEventListener?.('change', handleChange);
  }, []);

  const isMasterDetailActive = viewMode === 'LIST' && isDesktopSplit;
  const [selectedListAnimeId, setSelectedListAnimeId] = useState(null);
  const listContainerRef = useRef(null);

  const rememberLibraryChoice = (changes) => {
    setLibraryPreferences((previous) => ({ ...(previous ?? currentPreferences), ...changes }));
    if (!normalizeUserPreferences(data.settings).libraryPreferences.rememberViewAndSort) return;
    void safeExecute(
      () => setSettings((previous) => {
        const saved = normalizeUserPreferences(previous).libraryPreferences;
        if (!saved.rememberViewAndSort) return previous;
        return { ...previous, libraryPreferences: { ...saved, ...changes } };
      }),
      t('pages.library.modals.rememberViewError'),
    );
  };

  const handleSetViewMode = (mode) => {
    rememberLibraryChoice({ viewMode: mode });
  };

  const showInfoModal = (title, message) => {
    setConfirmModal({
      title,
      message,
      variant: 'primary',
      confirmLabel: t('pages.library.modals.understoodConfirm'),
      hideCancel: true,
      onConfirm: () => setConfirmModal(null),
    });
  };

  const normalizeTrackedPath = (path) =>
    String(path || '')
      .replace(/\\/g, '/')
      .replace(/\/+$/, '')
      .toLowerCase();

  const getRemainingRootFiles = (localFilesSnapshot, filesToCheck) => {
    const targetPaths = new Set(
      (filesToCheck || []).map((file) => normalizeTrackedPath(file.path)).filter(Boolean),
    );
    if (targetPaths.size === 0) return [];

    return Object.values(localFilesSnapshot || {})
      .flatMap((folder) => folder.files || [])
      .filter((file) => targetPaths.has(normalizeTrackedPath(file.path)));
  };

  const hasRemainingPhysicalFolder = (localFilesSnapshot, physicalPath) => {
    const normalizedTarget = normalizeTrackedPath(physicalPath);
    if (!normalizedTarget) return false;

    return Object.values(localFilesSnapshot || {}).some(
      (folder) => normalizeTrackedPath(folder.physicalPath) === normalizedTarget,
    );
  };

  useEffect(() => {
    if (!data?.folderPath || !libraryScopeReady) return;
    performAutomaticSync({ reuseCurrentInventory: true });
  }, [data?.folderPath, libraryScopeReady, performAutomaticSync]);

  const { animeEntries, localEntries } = useMemo(
    () => buildLibraryViewModel(data.myAnimes, data.localFiles, localFilesIndex, { libraryAvailability, titleLanguage }),
    [data.myAnimes, data.localFiles, localFilesIndex, libraryAvailability, titleLanguage],
  );

  const overallStats = useMemo(() => {
    const total = animeEntries.length;
    const linked = animeEntries.filter((entry) => entry.libraryStatus === 'LINKED').length;
    return { total, linked };
  }, [animeEntries]);

  const searchMatchedAnimeEntries = useMemo(() => {
    if (!searchTerm) return animeEntries;
    const needle = normalizeSearchText(searchTerm);
    return animeEntries.filter((entry) =>
      [entry.anime?.title, entry.anime?.title_english, entry.anime?.title_romaji]
        .some((candidate) => candidate && normalizeSearchText(candidate).includes(needle)),
    );
  }, [animeEntries, searchTerm]);

  // Conteos facetados para ESTADO: contextualizados por el filtro de archivos activo
  const statusStats = useMemo(() => {
    const pool = searchMatchedAnimeEntries.filter((entry) => {
      if (libraryFilter === LIBRARY_FILTERS.LINKED) return entry.hasFiles;
      if (libraryFilter === LIBRARY_FILTERS.NOT_LINKED) return !entry.hasFiles;
      return true;
    });

    return {
      total: pool.length,
      watching: pool.filter((entry) => entry.computedStatus === 'WATCHING').length,
      completed: pool.filter((entry) => entry.computedStatus === 'COMPLETED').length,
      planToWatch: pool.filter((entry) => entry.computedStatus === 'PLAN_TO_WATCH').length,
      paused: pool.filter((entry) => entry.computedStatus === 'PAUSED').length,
      dropped: pool.filter((entry) => entry.computedStatus === 'DROPPED').length,
    };
  }, [searchMatchedAnimeEntries, libraryFilter]);

  // Conteos facetados para ARCHIVOS: contextualizados por el filtro de estado activo
  const filesStats = useMemo(() => {
    const pool = searchMatchedAnimeEntries.filter((entry) => {
      if (userFilter !== 'ALL' && entry.computedStatus !== userFilter) return false;
      return true;
    });

    return {
      total: pool.length,
      linked: pool.filter((entry) => entry.hasFiles).length,
      notLinked: pool.filter((entry) => !entry.hasFiles).length,
    };
  }, [searchMatchedAnimeEntries, userFilter]);

  const libraryTabs = useMemo(
    () => [
      {
        id: 'ANIMES',
        label: t('pages.library.tabAnimes'),
        icon: <GridIcon size={16} />,
        count: overallStats.total,
        panelId: 'panel-animes',
      },
      {
        id: 'LOCAL_FILES',
        label: t('pages.library.tabLocalFiles'),
        icon: <FolderIcon size={16} />,
        count: localEntries.length,
        panelId: 'panel-local-files',
      },
    ],
    [overallStats.total, localEntries.length, t],
  );

  const filteredAnimeEntries = useMemo(() => {
    return searchMatchedAnimeEntries.filter((entry) => {
      if (userFilter !== 'ALL' && entry.computedStatus !== userFilter) return false;
      if (libraryFilter === LIBRARY_FILTERS.LINKED) return entry.hasFiles;
      if (libraryFilter === LIBRARY_FILTERS.NOT_LINKED) return !entry.hasFiles;
      return true;
    });
  }, [searchMatchedAnimeEntries, userFilter, libraryFilter]);

  const handleSetSortKey = (key) => {
    const nextOrder = key === sortKey ? sortOrder : (DEFAULT_SORT_ORDER_BY_KEY[key] || 'DESC');
    rememberLibraryChoice({ sortKey: key, sortOrder: nextOrder });
    updateSearchParams({ sort: key, order: nextOrder }, { resetPage: true, replace: false });
  };

  const handleToggleSortOrder = () => {
    const nextOrder = sortOrder === 'ASC' ? 'DESC' : 'ASC';
    rememberLibraryChoice({ sortKey, sortOrder: nextOrder });
    updateSearchParams({ order: nextOrder }, { resetPage: true, replace: false });
  };

  const sortedAnimeEntries = useMemo(
    () => sortLibraryAnimeEntries(filteredAnimeEntries, { sortKey, sortOrder, titleLanguage }),
    [filteredAnimeEntries, sortKey, sortOrder, titleLanguage],
  );

  const filteredLocalEntries = useMemo(() => {
    const needle = normalizeSearchText(searchTerm);
    return localEntries.filter((folder) => {
      const displayTitle =
        folder.suggestedAnimeData?.title || folder.resolvedAnimeData?.title || folder.name;
      return normalizeSearchText(displayTitle).includes(needle);
    });
  }, [localEntries, searchTerm]);

  const totalAnimePages = Math.max(1, Math.ceil(sortedAnimeEntries.length / LIBRARY_PAGE_SIZE));
  const currentAnimePage = Math.min(currentPage, totalAnimePages);

  const displayedAnimeEntries = useMemo(() => {
    const start = (currentAnimePage - 1) * LIBRARY_PAGE_SIZE;
    return sortedAnimeEntries.slice(start, start + LIBRARY_PAGE_SIZE);
  }, [sortedAnimeEntries, currentAnimePage]);

  const getEntrySelectionId = useCallback(
    (entry, index = 0) =>
      String(
        entry?.malId ??
          entry?.anime?.mal_id ??
          entry?.matchedFolder?.name ??
          entry?.anime?.folderName ??
          entry?.anime?.title ??
          `row-${index}`,
      ),
    [],
  );

  const { selectedListEntry, selectedListEntryIndex } = useMemo(() => {
    if (!isMasterDetailActive || displayedAnimeEntries.length === 0) {
      return { selectedListEntry: null, selectedListEntryIndex: -1 };
    }
    if (selectedListAnimeId) {
      const matchedIndex = displayedAnimeEntries.findIndex(
        (entry, index) => getEntrySelectionId(entry, index) === selectedListAnimeId,
      );
      if (matchedIndex >= 0) {
        return {
          selectedListEntry: displayedAnimeEntries[matchedIndex],
          selectedListEntryIndex: matchedIndex,
        };
      }
    }
    return { selectedListEntry: displayedAnimeEntries[0], selectedListEntryIndex: 0 };
  }, [isMasterDetailActive, displayedAnimeEntries, selectedListAnimeId, getEntrySelectionId]);

  const selectedListEntryId =
    selectedListEntry && selectedListEntryIndex >= 0
      ? getEntrySelectionId(selectedListEntry, selectedListEntryIndex)
      : null;

  useEffect(() => {
    if (selectedListEntry?.anime?.bannerImage) {
      preloadImageUrl(selectedListEntry.anime.bannerImage, { persistent: true });
    }
  }, [selectedListEntry?.anime?.bannerImage]);

  const focusListOptionAtIndex = useCallback((index) => {
    const container = listContainerRef.current;
    if (!container) return;
    const options = container.querySelectorAll('[role="option"]');
    const target = options[index];
    if (!target) return;
    target.focus?.();
    target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, []);

  const totalLocalPages = Math.max(1, Math.ceil(filteredLocalEntries.length / LIBRARY_PAGE_SIZE));
  const currentLocalPage = Math.min(currentPage, totalLocalPages);

  const displayedLocalEntries = useMemo(() => {
    const start = (currentLocalPage - 1) * LIBRARY_PAGE_SIZE;
    return filteredLocalEntries.slice(start, start + LIBRARY_PAGE_SIZE);
  }, [filteredLocalEntries, currentLocalPage]);

  const availableLinkFolders = useMemo(() => {
    const searchLower = folderSearch.toLowerCase();
    return localEntries
      .filter((folder) => {
        const folderName = folder.folderName || folder.name || '';
        return !folderSearch || folderName.toLowerCase().includes(searchLower);
      })
      .map((folder) => ({
        ...folder,
        key: folder.groupId || folder.folderName || folder.name,
        files: folder.files || [],
      }));
  }, [localEntries, folderSearch]);

  const handlePageChange = (newPage) => {
    updateSearchParams({ page: newPage }, { resetPage: false, replace: false });
    scrollToTop();
  };

  const applyStatFilter = (userFilter) => {
    updateSearchParams(
      {
        view: 'animes',
        user: userFilter,
      },
      { resetPage: true, replace: false },
    );
    scrollToTop();
  };

  const applyLibraryFilter = (libFilter) => {
    updateSearchParams(
      {
        view: 'animes',
        lib: libFilter,
      },
      { resetPage: true, replace: false },
    );
    scrollToTop();
  };

  const handleSetActiveCollectionView = (view) => {
    updateSearchParams(
      { view: view === 'LOCAL_FILES' ? 'local' : 'animes' },
      { resetPage: true, replace: false },
    );
    scrollToTop();
  };

  const handleOpenAnimeEntry = (item) => {
    const folder = item.folderMatch;
    const resolvedMalId = folder?.resolvedMalId || folder?.malId || item?.malId;

    if (resolvedMalId) {
      const folderParam = folder?.folderName
        ? `?folder=${encodeURIComponent(folder.folderName)}${folder.groupId ? `&groupId=${encodeURIComponent(folder.groupId)}` : ''}`
        : '';
      navigate(`/anime/${resolvedMalId}${folderParam}`);
      return;
    }

    navigate(`/anime/${ORPHAN_ANIME_ID}?folder=${encodeURIComponent(folder?.folderName || '')}${folder?.groupId ? `&groupId=${encodeURIComponent(folder.groupId)}` : ''}`);
  };

  const handleListKeyDown = (event) => {
    if (!isMasterDetailActive || displayedAnimeEntries.length === 0) return;
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;

    const eventTarget = event.composedPath?.()[0] || event.target;
    if (eventTarget?.matches?.('input, textarea, select, [contenteditable="true"]')) return;

    const safeIndex = selectedListEntryIndex >= 0 ? selectedListEntryIndex : 0;

    if (event.key === 'ArrowDown') {
      if (safeIndex >= displayedAnimeEntries.length - 1) return;
      event.preventDefault();
      const nextIndex = safeIndex + 1;
      setSelectedListAnimeId(getEntrySelectionId(displayedAnimeEntries[nextIndex], nextIndex));
      focusListOptionAtIndex(nextIndex);
    } else if (event.key === 'ArrowUp') {
      if (safeIndex <= 0) return;
      event.preventDefault();
      const prevIndex = safeIndex - 1;
      setSelectedListAnimeId(getEntrySelectionId(displayedAnimeEntries[prevIndex], prevIndex));
      focusListOptionAtIndex(prevIndex);
    } else if (event.key === 'Home') {
      event.preventDefault();
      setSelectedListAnimeId(getEntrySelectionId(displayedAnimeEntries[0], 0));
      focusListOptionAtIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      const lastIndex = displayedAnimeEntries.length - 1;
      setSelectedListAnimeId(getEntrySelectionId(displayedAnimeEntries[lastIndex], lastIndex));
      focusListOptionAtIndex(lastIndex);
    } else if (event.key === ' ' || event.key === 'Spacebar') {
      event.preventDefault();
      setSelectedListAnimeId(getEntrySelectionId(displayedAnimeEntries[safeIndex], safeIndex));
    } else if (event.key === 'Enter' && selectedListEntry) {
      event.preventDefault();
      handleOpenAnimeEntry(selectedListEntry);
    }
  };

  const handleOpenLocalFolder = (folder) => {
    const folderName = folder?.folderName || folder?.name || '';
    if (!folderName) return;

    navigate(`/anime/${ORPHAN_ANIME_ID}?folder=${encodeURIComponent(folderName)}${folder.groupId ? `&groupId=${encodeURIComponent(folder.groupId)}` : ''}`);
  };

  const handleResolveLocalFolder = (folder) => {
    const folderName = folder?.folderName || folder?.name || '';
    if (!folderName) return;

    navigate(`/anime/${ORPHAN_ANIME_ID}?folder=${encodeURIComponent(folderName)}${folder.groupId ? `&groupId=${encodeURIComponent(folder.groupId)}` : ''}&resolve=1`);
  };

  const notifyRemovedFromList = (animeId, previousEntry, fallbackTitle = '') => {
    if (!previousEntry) return;
    showToast(t('pages.discover.removedToast'), 'info', 6000, {
      kicker: t('pages.hudToast.kickerWatchlist'),
      title: fallbackTitle || getPreferredAnimeTitle(previousEntry, titleLanguage, t('common.seriesFallback')),
      poster: previousEntry.coverImage || previousEntry.images?.jpg?.large_image_url || '',
      action: {
        label: t('common.undo'),
        onClick: async () => {
          const restored = await setMyAnimes((prev) => (prev[animeId] ? prev : { ...prev, [animeId]: previousEntry }));
          if (previousEntry.folderName) {
            performSync(restored);
          }
        },
      },
    });
  };

  const promptRemoveFromLibrary = (malId, title = '', entryOverride = null) => {
    const entry = entryOverride || data.myAnimes?.[malId];
    const progress = getAnimeProgressDetails(entry);

    if (!progress.hasProgress) {
      safeExecute(async () => {
        const nextMyAnimes = await setMyAnimes((prev) => {
          const next = { ...prev };
          delete next[malId];
          return next;
        });
        setConfirmModal(null);
        if (entry?.folderName) {
          performSync(nextMyAnimes);
        }
        notifyRemovedFromList(malId, entry, title);
      }, t('pages.library.modals.removeError'));
      return;
    }

    setConfirmModal({
      variant: 'danger',
      badge: t('pages.library.modals.dangerBadge'),
      title: t('pages.library.modals.removeFromLibraryTitle'),
      message: t('pages.library.modals.removeFromLibraryMsg', { title }),
      reasons: progress.reasons,
      confirmLabel: t('pages.library.modals.removeConfirm'),
      onConfirm: async () => {
        setConfirmModal(null);
        await safeExecute(async () => {
          const nextMyAnimes = await setMyAnimes((prev) => {
            const next = { ...prev };
            delete next[malId];
            return next;
          });
          if (entry?.folderName) {
            performSync(nextMyAnimes);
          }
        }, t('pages.library.modals.removeError'));
      },
    });
  };

  const unlinkDeletedFolder = async (folder, root) => {
    if (!folder.malId) return null;
    const originalName = data.myAnimes?.[folder.malId]?.folderName;
    if (!originalName || normalizeFolderIdentity(originalName) !== normalizeFolderIdentity(folder.folderName || folder.name)) return null;
    return setMyAnimes((prev, state) => {
      const current = prev[folder.malId];
      if (availabilityRef.current.availability !== 'available' || availabilityRef.current.root !== root ||
          normalizeLibraryRoot(state.folderPath) !== root || !current ||
          normalizeFolderIdentity(current.folderName) !== normalizeFolderIdentity(originalName) ||
          (current.linkedFolderKind && current.linkedFolderKind !== getFolderKind(folder))) return prev;
      return { ...prev, [folder.malId]: unlinkAnimeFolder(current) };
    }, { awaitSave: true });
  };

  const handleDeleteFolder = (folder, titleOverride = null) => {
    if (libraryAvailability !== 'available') { showToast(t('pages.library.modals.libraryAccessWarn'), 'warn'); return; }
    const displayTitle =
      titleOverride ||
      folder?.resolvedAnimeData?.title ||
      folder?.animeData?.title ||
      folder?.name ||
      t('common.seriesFallback');

    if (folder.isTracking) {
      const entry = data.myAnimes?.[folder.malId];
      const progress = getAnimeProgressDetails(entry);

      if (!progress.hasProgress) {
        safeExecute(async () => {
          const nextMyAnimes = await setMyAnimes((prev) => {
            const next = { ...prev };
            delete next[folder.malId];
            return next;
          });
          setConfirmModal(null);
          if (entry?.folderName) {
            performSync(nextMyAnimes);
          }
          notifyRemovedFromList(folder.malId, entry, displayTitle);
        }, t('pages.library.modals.removeError'));
        return;
      }

      setConfirmModal({
        variant: 'warning',
        badge: t('pages.library.modals.trackingBadge'),
        title: t('pages.library.modals.untrackTitle'),
        message: t('pages.library.modals.untrackMsg', { title: displayTitle }),
        reasons: progress.reasons,
        confirmLabel: t('pages.library.modals.untrackConfirm'),
        onConfirm: async () => {
          setConfirmModal(null);
          await safeExecute(async () => {
            const nextMyAnimes = await setMyAnimes((prev) => {
              const next = { ...prev };
              delete next[folder.malId];
              return next;
            });
            if (entry?.folderName) {
              performSync(nextMyAnimes);
            }
          }, t('pages.library.modals.removeError'));
        },
      });
      return;
    }

    const deleteToTrash = data.settings?.deleteToTrash !== false;
    if (folder.isRootFile) {
      const fileCount = folder.files?.length || 0;
      if (fileCount === 0) {
        showInfoModal(
          t('pages.library.modals.noFilesTitle'),
          t('pages.library.modals.noFilesMsg', { name: folder.name }),
        );
        return;
      }

      setConfirmModal({
        title: t('pages.library.modals.deleteFilesTitle'),
        kicker: deleteToTrash ? t('pages.library.modals.trashKicker') : t('pages.library.modals.permFilesKicker'),
        message: deleteToTrash ? t('pages.library.modals.deleteFilesTrashMsg', { count: fileCount }) : t('pages.library.modals.deleteFilesPermMsg', { count: fileCount }),
        files: folder.files.map((file) => file.name || file.path),
        variant: 'danger',
        dangerNote: !deleteToTrash,
        safeNote: null,
        onConfirm: async () => {
          if (availabilityRef.current.availability !== 'available' || availabilityRef.current.root !== normalizeLibraryRoot(data.folderPath)) { showToast(t('pages.library.modals.libraryAccessWarn'), 'warn'); return; }
          setIsDeleting(true);
          const root = normalizeLibraryRoot(data.folderPath);
          const result = await deleteVirtualFolderFiles(folder.files, data.folderPath, { toTrash: deleteToTrash });
          const nextLocalFiles = await performSync();

          if (nextLocalFiles === null) {
            setIsDeleting(false);
            showInfoModal(
              t('pages.library.modals.verifyDeleteFailedTitle'),
              t('pages.library.modals.verifyDeleteFailedMsg'),
            );
            return;
          }

          const remainingFiles = getRemainingRootFiles(nextLocalFiles, folder.files);
          if (remainingFiles.length > 0) {
            setIsDeleting(false);
            const lockedFile = result.errors.find((item) => item.code === 'FILE_IN_USE');
            const remainingNames = remainingFiles.map((file) => file.name).join('\n- ');
            showInfoModal(
              t('pages.library.modals.deleteIncompleteTitle'),
              lockedFile?.error ||
                t('pages.library.modals.filesInUseMsg', { names: remainingNames }),
            );
            return;
          }

          if (result.failed > 0 && result.deleted === 0) {
            setIsDeleting(false);
            showInfoModal(
              t('pages.library.modals.deleteIncompleteTitle'),
              result.errors[0]?.error || t('pages.library.modals.filesNotDeletedMsg'),
            );
            return;
          }

          if (getRemainingAnimeFiles(nextLocalFiles, folder.files, folder).length) {
            setIsDeleting(false);
            setConfirmModal(null);
            showToast(t('pages.library.modals.filesDeletedSomeRemain'), 'info');
            return;
          }
          let nextMyAnimes = null;
          try {
            if (result.failed === 0 && result.deleted > 0) nextMyAnimes = await unlinkDeletedFolder(folder, root);
          } catch {
            setIsDeleting(false);
            showInfoModal(t('pages.library.modals.unlinkSaveErrorTitle'), t('pages.library.modals.unlinkSaveErrorFilesMsg'));
            return;
          }
          if (nextMyAnimes) {
            const rescan = await performSync(nextMyAnimes);
            if (rescan == null) {
              setIsDeleting(false);
              showInfoModal(t('pages.library.modals.verifyDeleteFailedTitle'), t('pages.library.modals.unlinkVerifyFailedMsg'));
              return;
            }
            if (getRemainingAnimeFiles(rescan, folder.files, folder).length) {
              setIsDeleting(false);
              showInfoModal(t('pages.library.modals.newFilesDetectedTitle'), t('pages.library.modals.newFilesDetectedMsg'));
              return;
            }
          }

          setIsDeleting(false);
          if (folder.malId) {
            await promptRemoveFromLibrary(folder.malId, displayTitle);
          } else {
            setConfirmModal(null);
          }
        },
      });
      return;
    }

    setConfirmModal({
      title: t('pages.library.modals.deleteFolderTitle'),
      kicker: deleteToTrash ? t('pages.library.modals.trashKicker') : t('pages.library.modals.permFolderKicker'),
      message: deleteToTrash ? t('pages.library.modals.deleteFolderTrashMsg', { title: displayTitle }) : t('pages.library.modals.deleteFolderPermMsg', { title: displayTitle }),
      variant: 'danger',
      dangerNote: !deleteToTrash && t('pages.library.modals.deleteFolderDangerNote'),
      safeNote: null,
      onConfirm: async () => {
        if (availabilityRef.current.availability !== 'available' || availabilityRef.current.root !== normalizeLibraryRoot(data.folderPath)) { showToast(t('pages.library.modals.libraryAccessWarn'), 'warn'); return; }
        setIsDeleting(true);
        const root = normalizeLibraryRoot(data.folderPath);
        const result = await deleteFolderFromDisk(folder.physicalPath, data.folderPath, { toTrash: deleteToTrash });
        const nextLocalFiles = await performSync();

        if (nextLocalFiles === null) {
          setIsDeleting(false);
          showInfoModal(
            t('pages.library.modals.verifyDeleteFailedTitle'),
            t('pages.library.modals.verifyDeleteFailedMsg'),
          );
          return;
        }

        const folderStillExists = hasRemainingPhysicalFolder(nextLocalFiles, folder.physicalPath);
        if (folderStillExists) {
          setIsDeleting(false);
          showInfoModal(
            t('pages.library.modals.deleteFolderErrorTitle'),
            result.code === 'FILE_IN_USE'
              ? t('pages.library.modals.folderInUseMsg', { error: result.error, title: displayTitle })
              : result.error || t('pages.library.modals.folderStillExistsMsg', { title: displayTitle }),
          );
          return;
        }

        if (!result.ok && result.code && result.code !== 'FILE_IN_USE') {
          setIsDeleting(false);
          showInfoModal(
            t('pages.library.modals.deleteFolderErrorTitle'),
            result.error || t('pages.library.modals.folderNotDeletedMsg'),
          );
          return;
        }

        let nextMyAnimes = null;
        try {
          if (result.ok) nextMyAnimes = await unlinkDeletedFolder(folder, root);
        } catch {
          setIsDeleting(false);
          showInfoModal(t('pages.library.modals.unlinkSaveErrorTitle'), t('pages.library.modals.unlinkSaveErrorFolderMsg'));
          return;
        }
        if (nextMyAnimes) {
          const rescan = await performSync(nextMyAnimes);
          if (rescan == null) {
            setIsDeleting(false);
            showInfoModal(t('pages.library.modals.verifyDeleteFailedTitle'), t('pages.library.modals.unlinkVerifyFailedMsg'));
            return;
          }
          if (hasRemainingPhysicalFolder(rescan, folder.physicalPath)) {
            setIsDeleting(false);
            showInfoModal(t('pages.library.modals.newFilesDetectedTitle'), t('pages.library.modals.newFilesDetectedMsg'));
            return;
          }
        }

        setIsDeleting(false);
        showToast(
          t(
            deleteToTrash
              ? 'pages.library.modals.folderMovedTrashToast'
              : 'pages.library.modals.folderDeletedDiskToast',
          ),
          'success',
        );
        if (folder.malId) {
          await promptRemoveFromLibrary(folder.malId, displayTitle, nextMyAnimes?.[folder.malId] || null);
        } else {
          setConfirmModal(null);
        }
      },
    });
  };

  const handleDeleteAnimeEntry = (item) => {
    const folder = item.folderMatch;
    if (!folder) {
      const entry = (item.malId && data.myAnimes?.[item.malId]) || item.anime;
      const progress = getAnimeProgressDetails(entry);

      if (!progress.hasProgress) {
        safeExecute(async () => {
          const nextMyAnimes = await setMyAnimes((prev) => {
            const next = { ...prev };
            delete next[item.malId];
            return next;
          });
          setConfirmModal(null);
          if (entry?.folderName) {
            performSync(nextMyAnimes);
          }
          notifyRemovedFromList(item.malId, entry, getPreferredAnimeTitle(item.anime, titleLanguage, ''));
        }, t('pages.library.modals.removeError'));
        return;
      }

      setConfirmModal({
        variant: 'warning',
        badge: t('pages.library.modals.trackingBadge'),
        title: t('pages.library.modals.untrackTitle'),
        message: t('pages.library.modals.untrackMsg', { title: getPreferredAnimeTitle(item.anime, titleLanguage, '') }),
        reasons: progress.reasons,
        confirmLabel: t('pages.library.modals.untrackConfirm'),
        onConfirm: async () => {
          setConfirmModal(null);
          await safeExecute(async () => {
            const nextMyAnimes = await setMyAnimes((prev) => {
              const next = { ...prev };
              delete next[item.malId];
              return next;
            });
            if (entry?.folderName) {
              performSync(nextMyAnimes);
            }
          }, t('pages.library.modals.removeError'));
        },
      });
      return;
    }

    handleDeleteFolder(folder, getPreferredAnimeTitle(item.anime, titleLanguage, ''));
  };

  const handleUnlinkAnime = async (item) => {
    const id = item.malId;
    if (!id || unlinkLockRef.current.has(id)) return;
    unlinkLockRef.current.add(id);
    setUnlinkingIds((previous) => new Set(previous).add(id));
    try {
      let previousEntry;
      let unlinkedEntry;
      const nextMyAnimes = await setMyAnimes((prev) => {
        previousEntry = prev[id];
        if (!previousEntry || previousEntry.autoLinkDisabled) return prev;
        unlinkedEntry = unlinkAnimeFolder(previousEntry);
        return { ...prev, [id]: unlinkedEntry };
      }, { awaitSave: true });
      if (!unlinkedEntry) return;
      void performSync(nextMyAnimes);
      showToast(t('pages.library.modals.unlinkedToast'), 'success', 8000, {
        action: {
          label: t('common.undo'),
          onClick: async () => {
            try {
              let restored = null;
              const updated = await setMyAnimes((prev) => {
                if (prev[id] !== unlinkedEntry) return prev;
                restored = { ...prev[id] };
                for (const field of ['linkedFolderKind', 'folderName', 'autoLinkDisabled', 'linkSuggestion', 'rejectedSuggestion', 'downloadIntentAt', 'downloadTrackingMode']) {
                  if (Object.hasOwn(previousEntry, field)) restored[field] = previousEntry[field];
                  else delete restored[field];
                }
                return { ...prev, [id]: restored };
              }, { awaitSave: true });
              if (!restored) {
                showToast(t('pages.library.modals.undoUnlinkChanged'), 'warn');
                return;
              }
              void performSync(updated);
              showToast(t('pages.library.modals.linkRestoredToast'), 'success');
            } catch {
              showToast(t('pages.library.modals.undoUnlinkError'), 'error');
            }
          },
        },
      });
    } catch {
      showToast(t('pages.library.modals.unlinkError'), 'error');
    } finally {
      unlinkLockRef.current.delete(id);
      setUnlinkingIds((previous) => { const next = new Set(previous); next.delete(id); return next; });
    }
  };

  const commitLibraryFolderLink = async (item, folderKey, origin) => {
    if (!item?.malId || !folderKey || libraryLinkLockRef.current) return;
    const animeId = item.malId;
    const capturedAnime = item.anime;
    const root = normalizeLibraryRoot(data.folderPath);
    const lock = Symbol('library-link');
    const requestId = ++libraryLinkRequestRef.current;
    libraryLinkLockRef.current = lock;
    setIsSavingLibraryLink(true);
    const isCurrent = () => libraryMountedRef.current && libraryLinkRequestRef.current === requestId &&
      availabilityRef.current.root === root && normalizeLibraryRoot(data.folderPath) === root;
    const ownsLock = () => libraryLinkLockRef.current === lock;
    let accepted = false;
    let nextMyAnimes;
    try {
      nextMyAnimes = await setMyAnimes((prev, state) => {
        const currentEntry = prev[animeId];
        if (!isCurrent() || !libraryScopeReadyRef.current || availabilityRef.current.availability !== 'available' ||
            availabilityRef.current.root !== root || normalizeLibraryRoot(state.folderPath) !== root || !currentEntry ||
            currentEntry.folderName !== capturedAnime.folderName || currentEntry.linkedFolderKind !== capturedAnime.linkedFolderKind || currentEntry.autoLinkDisabled !== capturedAnime.autoLinkDisabled ||
            currentEntry.rejectedSuggestion !== capturedAnime.rejectedSuggestion ||
            currentEntry.linkSuggestion?.folderName !== capturedAnime.linkSuggestion?.folderName ||
            !isAvailableLinkFolder(folderKey, animeId, state.localFiles, prev)) return prev;
        if (origin === 'suggestion' && (capturedAnime.autoLinkDisabled ||
            (item.folderMatch?.groupId || item.folderMatch?.folderName || capturedAnime.linkSuggestion?.groupId || capturedAnime.linkSuggestion?.folderName) !== folderKey)) return prev;
        accepted = true;
        return {
          ...prev,
          [animeId]: acceptSuggestedFolder(currentEntry, findFolderByIdentity(state.localFiles, folderKey)?.[1], { myAnimes: prev }),
        };
      }, { awaitSave: true });
    } catch {
      if (isCurrent()) showToast(t('pages.library.modals.linkFolderError'), 'error');
      return;
    } finally {
      if (ownsLock()) {
        libraryLinkLockRef.current = null;
        if (isCurrent()) setIsSavingLibraryLink(false);
      }
    }

    if (!isCurrent()) return;
    if (!accepted) {
      showToast(t('pages.library.modals.linkFolderUnavailable'), 'warn');
      return;
    }

    if (origin === 'suggestion') {
      setConfirmModal((current) => current?.linkOperation ? null : current);
    } else {
      setLinkingAnime(null);
      setFolderSearch('');
    }
    showToast(t('pages.library.modals.linkFolderSuccess'), 'success');

    try {
      const result = await syncLibraryDetailed(nextMyAnimes);
      if (result?.status === 'error' && result.stage === 'publish' && isCurrent()) {
        showToast(t('pages.library.modals.linkFolderPartialWarn'), 'warn');
      }
    } catch {
      if (isCurrent()) showToast(t('pages.library.modals.linkFolderPartialWarn'), 'warn');
    }
  };

  const handleLinkAnime = (item) => {
    if (!item?.malId) return;

    const suggestedName = item.anime?.autoLinkDisabled ? null : item.folderMatch?.groupId || item.folderMatch?.folderName || item.anime?.linkSuggestion?.groupId || item.anime?.linkSuggestion?.folderName;
    if (suggestedName) {
      setConfirmModal({
        linkOperation: true,
        title: t('pages.library.modals.linkSuggestedTitle'),
        message: t('pages.library.modals.linkSuggestedMsg', {
          folder: item.folderMatch?.folderName || item.anime?.linkSuggestion?.folderName || suggestedName,
          title: getPreferredAnimeTitle(item.anime, titleLanguage, ''),
        }),
        confirmLabel: t('pages.library.modals.linkConfirm'),
        onConfirm: () => commitLibraryFolderLink(item, suggestedName, 'suggestion'),
        onCancel: () => setConfirmModal(null),
      });
      return;
    }

    if (localEntries.length === 0) {
      showInfoModal(
        t('pages.library.modals.noFoldersTitle'),
        t('pages.library.modals.noFoldersMsg'),
      );
      return;
    }

    setLinkingAnime(item);
    setFolderSearch('');
  };

  const handleConfirmLinkFolder = (folderKey) => {
    if (!linkingAnime?.malId) return;
    void commitLibraryFolderLink(linkingAnime, folderKey, 'picker');
  };

  const handlePlayNextEpisode = async (item) => {
    if (!item?.nextEpisodeFile?.path || typeof playback?.playEpisode !== 'function') return;
    await playback.playEpisode({
      animeId: item.malId,
      episodeNumber: item.nextEpisode,
      filePath: item.nextEpisodeFile.path,
      candidateFiles: item.candidateFiles || [],
    });
  };

  const handleOpenAnimeFolder = async (item) => {
    const folderPath = item?.folderMatch?.physicalPath;
    if (!folderPath || !data.folderPath) return;
    const result = await openLibraryFolder(folderPath, data.folderPath);
    if (!result?.ok) {
      showToast(result?.error || t('pages.library.modals.openFolderError'), 'warn');
    }
  };

  const cardHandlersRef = useRef(null);
  cardHandlersRef.current = {
    handleOpenAnimeEntry,
    handleLinkAnime,
    handleUnlinkAnime,
    handleDeleteAnimeEntry,
    promptRemoveFromLibrary,
    handlePlayNextEpisode,
    handleOpenAnimeFolder,
    canPlayFromLibrary: typeof playback?.playEpisode === 'function',
    titleLanguage,
  };
  const cardActionsByItemRef = useRef(new WeakMap());
  const getCardActions = (item) => {
    let cached = cardActionsByItemRef.current.get(item);
    if (!cached) {
      cached = {
        onOpen: () => cardHandlersRef.current.handleOpenAnimeEntry(item),
        onLink: () => cardHandlersRef.current.handleLinkAnime(item),
        onUnlink: () => cardHandlersRef.current.handleUnlinkAnime(item),
        onDelete: () => cardHandlersRef.current.handleDeleteAnimeEntry(item),
        onPlayNext: item.nextEpisodeFile && cardHandlersRef.current.canPlayFromLibrary
          ? () => cardHandlersRef.current.handlePlayNextEpisode(item)
          : undefined,
        onOpenFolder: item.canOpenFolder
          ? () => cardHandlersRef.current.handleOpenAnimeFolder(item)
          : undefined,
        onRemove: () =>
          cardHandlersRef.current.promptRemoveFromLibrary(
            item.malId,
            getPreferredAnimeTitle(item.anime, cardHandlersRef.current.titleLanguage, ''),
          ),
      };
      cardActionsByItemRef.current.set(item, cached);
    }
    return cached;
  };

  // Va antes que cualquier gate dependiente de data: si la carga del store
  // falló, data trae los defaults y el empty-state/scope taparían el error.
  if (loadError) {
    return (
      <div className={styles.errorState}>
        <div className={styles.errorContent}>
          <div className={styles.errorIconLarge}><AlertCircleIcon size={40} /></div>
          <h1>{t('pages.library.loadErrorTitle')}</h1>
          <p>{loadError}</p>
          <div className={styles.errorActions}>
            <Button onClick={reloadStore} variant="secondary">
              {t('common.retry')}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (loading) {
    return <div className={styles.loadingState} role="status">{t('pages.library.loading')}</div>;
  }

  if (!data.folderPath) {
    return (
      <div className={styles.emptyState}>
        <div className={styles.emptyContent}>
          <div className={styles.folderIconLarge}>
            <FolderIcon size={40} />
          </div>
          <h1>{t('pages.library.emptyTitle')}</h1>
          <p>{t('pages.library.emptyDesc')}</p>
          <p>{t('pages.library.emptyHint')}</p>
          <ul className={styles.emptyBullets}>
            <li>{t('pages.library.setupBullet1')}</li>
            <li>{t('pages.library.setupBullet2')}</li>
          </ul>
          <div className={styles.emptyActions}>
            <Button onClick={() => void handlePickLibraryFolder()} disabled={isSelectingFolder}>
              {isSelectingFolder ? t('config.library.changingFolder') : t('pages.library.configureFolder')}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (libraryScopeError) {
    return (
      <div className={styles.errorState}>
        <div className={styles.errorContent}>
          <div className={styles.errorIconLarge}>
            <AlertCircleIcon size={40} />
          </div>
          <h1>{t('pages.library.accessErrorTitle')}</h1>
          <p>{libraryScopeError}</p>
          <div className={styles.errorActions}>
            <Button onClick={retryLibraryScope} variant="secondary">
              {t('common.retry')}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (!libraryScopeReady) {
    return (
      <div className={styles.loadingState}>
        <div className={styles.loadingContent}>
          <LoadingSpinner size={44} compact />
          <p>{t('pages.library.authorizingAccess')}</p>
        </div>
      </div>
    );
  }

  const pageTitle = t('pages.library.title');

  return (
    <div className={styles.page}>
      <header className={styles.pageHeader}>
        <div className={styles.titleUnit}>
          <span className={styles.titleKicker}>{t('pages.library.kicker')}</span>
          <div className={styles.titleRow}>
            <span className={styles.titleWing} aria-hidden="true">
              [
            </span>
            <h1 className={styles.pageTitle} aria-label={pageTitle}>
              {pageTitle.split('').map((letter, i) => (
                <span key={i} className={styles.titleLetter} aria-hidden="true">
                  {letter}
                </span>
              ))}
              <span className={styles.titleGhost} aria-hidden="true">
                {pageTitle}
              </span>
            </h1>
            <span className={styles.titleWing} aria-hidden="true">
              ]
            </span>
          </div>
          <div className={styles.archiveMeta}>
            <span>
              <strong>{overallStats.total}</strong> {t('pages.library.seriesCount')}
            </span>
            <span className={styles.metaDot} aria-hidden="true">
              ·
            </span>
            <span>
              <strong>{overallStats.linked}</strong> {t('pages.library.linkedCount')}
            </span>
            <span className={styles.metaDot} aria-hidden="true">
              ·
            </span>
            <span>
              <strong>{localEntries.length}</strong> {t('pages.library.localCount')}
            </span>
          </div>
        </div>

        <div className={styles.headerRight}>
          <div className={styles.headerTopRow}>
            <SyncStatusBadge
              timestamp={lastSyncTime}
              onRefresh={() => performSync()}
              isRefreshing={syncing}
              variant="compact"
              label={syncing ? t('pages.library.scanning') : t('pages.library.localLabel')}
              status="synced"
              refreshTitle={t('pages.library.rescanTooltip')}
              tooltipContent={
                data.folderPath
                  ? t('pages.library.folderTooltip', { path: formatDisplayPath(data.folderPath) })
                  : t('pages.library.clickToRescan')
              }
            />
            <GuideHelpTrigger
              label={t('guides.common.openGuideAria')}
              isActive={isGuideOpen}
              onClick={() => setIsGuideOpen((prev) => !prev)}
            />
          </div>
          <TacticalTabs
            tabs={libraryTabs}
            activeTab={activeCollectionView}
            onChange={handleSetActiveCollectionView}
            ariaLabel={t('pages.library.tabsAria')}
          />
        </div>
      </header>

      {scanError && (
        <div className={styles.scanErrorBanner} role="alert">
          <div className={styles.scanErrorInfo}>
            <AlertCircleIcon size={20} className={styles.scanErrorIcon} />
            <p>
              {t('pages.library.scanErrorBanner', { error: scanError })}
            </p>
          </div>
          <button className={styles.scanErrorRetry} onClick={() => performSync()}>
            {t('pages.library.retryScan')}
          </button>
        </div>
      )}

      <div className={styles.commandBar}>
        <div className={styles.commandBarSearch}>
          <SearchLocal
            onSearch={(term) => updateSearchParams({ q: term }, { resetPage: true, replace: true })}
            placeholder={t('pages.library.searchPlaceholder')}
            initialValue={searchTerm}
          />
        </div>

        {activeCollectionView === 'ANIMES' && (
          <div className={styles.commandBarActions}>
            <div className={styles.hudDropdownWrapper} ref={statusRef}>
              <button
                type="button"
                ref={statusTriggerRef}
                className={`${styles.hudDropdownTrigger} ${
                  userFilter !== 'ALL'
                    ? styles.hudDropdownTriggerActive
                    : ''
                }`}
                onClick={() => setStatusOpen((open) => !open)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') closeStatusMenu();
                }}
                aria-haspopup="listbox"
                aria-expanded={statusOpen}
                aria-label={t('pages.library.statusFilterAria')}
              >
                <span className={styles.hudPrefix}>{t('pages.library.statusFilterPrefix')}</span>{' '}
                <span className={styles.hudValue}>
                  {statusFilters.find((f) => f.userFilter === userFilter)?.label || t('pages.library.status.total')}
                </span>{' '}
                <span className={styles.hudCount}>
                  (
                  {
                    statusStats[
                      statusFilters.find((f) => f.userFilter === userFilter)?.statKey || 'total'
                    ]
                  }
                  )
                </span>
                <span className={styles.hudArrow} aria-hidden="true">
                  ▾
                </span>
              </button>

              {statusOpen && (
                <div
                  className={styles.hudDropdownMenu}
                  role="listbox"
                  aria-label={t('pages.library.statusFiltersAria')}
                >
                  {statusFilters.map((statFilter) => {
                    const isSelected = userFilter === statFilter.userFilter;
                    return (
                      <button
                        key={statFilter.id}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        className={`${styles.hudDropdownOption} ${
                          isSelected ? styles.hudDropdownOptionActive : ''
                        }`}
                        onClick={() => {
                          applyStatFilter(statFilter.userFilter);
                          closeStatusMenu();
                        }}
                      >
                        <span className={styles.hudDropdownCheck} aria-hidden="true">
                          {isSelected ? '✓' : ''}
                        </span>
                        <span className={styles.hudDropdownOptionLabel}>{statFilter.label}</span>
                        <span className={styles.hudDropdownOptionPill}>
                          {statusStats[statFilter.statKey]}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className={styles.hudDropdownWrapper} ref={filesRef}>
              <button
                type="button"
                ref={filesTriggerRef}
                className={`${styles.hudDropdownTrigger} ${
                  libraryFilter !== LIBRARY_FILTERS.ALL
                    ? styles.hudDropdownTriggerActive
                    : ''
                }`}
                onClick={() => setFilesOpen((open) => !open)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') closeFilesMenu();
                }}
                aria-haspopup="listbox"
                aria-expanded={filesOpen}
                aria-label={t('pages.library.filesFilterAria')}
              >
                <span className={styles.hudPrefix}>{t('pages.library.filesFilterPrefix')}</span>{' '}
                <span className={styles.hudValue}>
                  {archivesFilters.find((f) => f.libraryFilter === libraryFilter)?.label || t('pages.library.archives.all')}
                </span>{' '}
                <span className={styles.hudCount}>
                  (
                  {
                    filesStats[
                      archivesFilters.find((f) => f.libraryFilter === libraryFilter)?.statKey || 'total'
                    ]
                  }
                  )
                </span>
                <span className={styles.hudArrow} aria-hidden="true">
                  ▾
                </span>
              </button>

              {filesOpen && (
                <div
                  className={styles.hudDropdownMenu}
                  role="listbox"
                  aria-label={t('pages.library.filesFiltersAria')}
                >
                  {archivesFilters.map((filter) => {
                    const isSelected = libraryFilter === filter.libraryFilter;
                    return (
                      <button
                        key={filter.id}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        className={`${styles.hudDropdownOption} ${
                          isSelected ? styles.hudDropdownOptionActive : ''
                        }`}
                        onClick={() => {
                          applyLibraryFilter(filter.libraryFilter);
                          closeFilesMenu();
                        }}
                      >
                        <span className={styles.hudDropdownCheck} aria-hidden="true">
                          {isSelected ? '✓' : ''}
                        </span>
                        <span className={styles.hudDropdownOptionLabel}>{filter.label}</span>
                        <span className={styles.hudDropdownOptionPill}>
                          {filesStats[filter.statKey]}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className={styles.commandBarDivider} aria-hidden="true" />

            <div className={styles.hudDropdownWrapper} ref={sortRef}>
              <div className={styles.hudSortGroup}>
                <button
                  type="button"
                  ref={sortTriggerRef}
                  className={styles.hudDropdownTrigger}
                  onClick={() => setSortOpen((open) => !open)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') closeSortMenu();
                  }}
                  aria-haspopup="listbox"
                  aria-expanded={sortOpen}
                  aria-label={t('pages.library.sortAria')}
                >
                  <span className={styles.hudPrefix}>{t('pages.library.sortPrefix')}</span>{' '}
                  <span className={styles.hudValue}>
                    {sortOptions.find((opt) => opt.value === sortKey)?.label || t('pages.library.sortByFallback')}
                  </span>
                  <span className={styles.hudArrow} aria-hidden="true">
                    ▾
                  </span>
                </button>
                <button
                  type="button"
                  className={styles.hudDirectionBtn}
                  onClick={handleToggleSortOrder}
                  aria-label={
                    sortOrder === 'ASC'
                      ? t('pages.library.sortAscAria')
                      : t('pages.library.sortDescAria')
                  }
                >
                  {sortOrder === 'ASC' ? '↑' : '↓'}
                </button>
              </div>

              {sortOpen && (
                <div
                  className={`${styles.hudDropdownMenu} ${styles.hudSortDropdownMenu}`}
                  role="listbox"
                  aria-label={t('pages.library.sortCriteriaAria')}
                >
                  {sortOptions.map((option) => {
                    const isSelected = option.value === sortKey;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        className={`${styles.hudDropdownOption} ${isSelected ? styles.hudDropdownOptionActive : ''}`}
                        onClick={() => {
                          handleSetSortKey(option.value);
                          closeSortMenu();
                        }}
                      >
                        <span className={styles.hudDropdownCheck} aria-hidden="true">
                          {isSelected ? '✓' : ''}
                        </span>
                        <span className={styles.hudDropdownOptionLabel}>
                          {option.label.toUpperCase()}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className={styles.commandBarDivider} aria-hidden="true" />

            <div className={styles.viewModeGroup} role="group" aria-label={t('pages.library.viewModeAria')}>
              <button
                type="button"
                className={[styles.viewModeBtn, viewMode === 'GRID' && styles.viewModeBtnActive]
                  .filter(Boolean)
                  .join(' ')}
                onClick={() => handleSetViewMode('GRID')}
                aria-label={t('pages.library.gridViewAria')}
                aria-pressed={viewMode === 'GRID'}
              >
                <GridIcon size={16} />
              </button>
              <button
                type="button"
                className={[styles.viewModeBtn, viewMode === 'LIST' && styles.viewModeBtnActive]
                  .filter(Boolean)
                  .join(' ')}
                onClick={() => handleSetViewMode('LIST')}
                aria-label={t('pages.library.listViewAria')}
                aria-pressed={viewMode === 'LIST'}
              >
                <ListIcon size={16} />
              </button>
            </div>
          </div>
        )}
      </div>

      {isGuideOpen && (
        <ContextualGuide
          kicker={t('guides.library.kicker')}
          title={t('guides.library.title')}
          items={[
            { title: t('guides.library.step1Title'), detail: t('guides.library.step1Desc') },
            { title: t('guides.library.step2Title'), detail: t('guides.library.step2Desc') },
            { title: t('guides.library.step3Title'), detail: t('guides.library.step3Desc') },
          ]}
          onClose={() => setIsGuideOpen(false)}
        />
      )}

      {activeCollectionView === 'ANIMES' ? (
        <div id="panel-animes" role="tabpanel" aria-labelledby="tactical-tab-ANIMES">
          {filteredAnimeEntries.length === 0 ? (
            <div className={styles.emptyGrid}>
              <div className={styles.emptyGlyph}>[ Ø ]</div>
              <h2 className={styles.emptyTitle}>{t('pages.library.emptyResultsTitle')}</h2>
              <p>{t('pages.library.emptyResultsDesc')}</p>
              <p className={styles.emptyHint}>
                {t('pages.library.emptyResultsHint')}
              </p>
            </div>
          ) : isMasterDetailActive ? (
            <div className={styles.listMasterDetail}>
              <div className={styles.listMasterColumn}>
                <section
                  ref={listContainerRef}
                  key={`${activeCollectionView}-${viewMode}-${userFilter}-${libraryFilter}-${sortKey}-${sortOrder}-${currentAnimePage}`}
                  className={styles.listContainer}
                  role="listbox"
                  aria-label={t('pages.libraryPreview.listAria')}
                  onKeyDown={handleListKeyDown}
                >
                  {displayedAnimeEntries.map((item, index) => {
                    const actions = getCardActions(item);
                    const entryId = getEntrySelectionId(item, index);
                    const isSelected = entryId === selectedListEntryId;
                    return (
                      <LibraryAnimeCard
                        key={item.malId || item.anime?.mal_id || item.anime?.title || index}
                        item={item}
                        viewMode={viewMode}
                        instant={isPop}
                        selectable
                        isSelected={isSelected}
                        rowTabIndex={isSelected ? 0 : -1}
                        onSelect={() => setSelectedListAnimeId(entryId)}
                        onOpen={actions.onOpen}
                        onLink={actions.onLink}
                        onUnlink={actions.onUnlink}
                        isUnlinking={unlinkingIds.has(item.malId)}
                        onDelete={actions.onDelete}
                        onPlayNext={actions.onPlayNext}
                        onOpenFolder={actions.onOpenFolder}
                        onRemove={actions.onRemove}
                      />
                    );
                  })}
                </section>

                <Pagination
                  currentPage={currentAnimePage}
                  totalPages={totalAnimePages}
                  totalItems={filteredAnimeEntries.length}
                  pageSize={LIBRARY_PAGE_SIZE}
                  onPageChange={handlePageChange}
                  itemLabel={t('pages.library.paginationAnimesItem')}
                  ariaLabel={t('pages.library.paginationAnimesAria')}
                />
              </div>

              <aside className={styles.listMasterAside}>
                {selectedListEntry && (() => {
                  const previewActions = getCardActions(selectedListEntry);
                  return (
                    <LibraryPreviewPanel
                      item={selectedListEntry}
                      isUnlinking={unlinkingIds.has(selectedListEntry.malId)}
                      onOpen={previewActions.onOpen}
                      onLink={previewActions.onLink}
                      onUnlink={previewActions.onUnlink}
                      onDelete={previewActions.onDelete}
                      onPlayNext={previewActions.onPlayNext}
                      onOpenFolder={previewActions.onOpenFolder}
                      onRemove={previewActions.onRemove}
                    />
                  );
                })()}
              </aside>
            </div>
          ) : (
            <>
              <section
                key={`${activeCollectionView}-${viewMode}-${userFilter}-${libraryFilter}-${sortKey}-${sortOrder}-${currentAnimePage}`}
                className={viewMode === 'LIST' ? styles.listContainer : styles.gridContainer}
              >
                {displayedAnimeEntries.map((item, index) => {
                  const actions = getCardActions(item);
                  return (
                    <LibraryAnimeCard
                      key={item.malId || item.anime?.mal_id || item.anime?.title || index}
                      item={item}
                      viewMode={viewMode}
                      instant={isPop}
                      onOpen={actions.onOpen}
                      onLink={actions.onLink}
                      onUnlink={actions.onUnlink}
                      isUnlinking={unlinkingIds.has(item.malId)}
                      onDelete={actions.onDelete}
                      onPlayNext={actions.onPlayNext}
                      onOpenFolder={actions.onOpenFolder}
                      onRemove={actions.onRemove}
                    />
                  );
                })}
              </section>

              <Pagination
                currentPage={currentAnimePage}
                totalPages={totalAnimePages}
                totalItems={filteredAnimeEntries.length}
                pageSize={LIBRARY_PAGE_SIZE}
                onPageChange={handlePageChange}
                itemLabel={t('pages.library.paginationAnimesItem')}
                ariaLabel={t('pages.library.paginationAnimesAria')}
              />
            </>
          )}
        </div>
      ) : (
        <div id="panel-local-files" role="tabpanel" aria-labelledby="tactical-tab-LOCAL_FILES">
          {filteredLocalEntries.length === 0 ? (
            <div className={styles.emptyGrid}>
              <div className={styles.emptyGlyph}>[ Ø ]</div>
              <h2 className={styles.emptyTitle}>{t('pages.library.emptyOrphansTitle')}</h2>
              {searchTerm ? (
                <p>{t('pages.library.emptyOrphansSearch')}</p>
              ) : (
                <p>{t('pages.library.emptyOrphansDefault')}</p>
              )}
            </div>
          ) : (
            <>
              <section
                key={`${activeCollectionView}-${currentLocalPage}`}
                className={styles.localGrid}
              >
                {displayedLocalEntries.map((folder) => {
                  const displayTitle =
                    folder.suggestedAnimeData?.title ||
                    folder.resolvedAnimeData?.title ||
                    folder.name;
                  const subtitle = folder.isSuggested
                    ? t('pages.library.suggestedFor', { title: folder.suggestedAnimeData?.title || t('pages.library.aSeries') })
                    : folder.isRootFile
                      ? t('pages.library.rootFilesDesc')
                      : t('pages.library.unlinkedFolderDesc');

                  return (
                    <div
                      key={folder.physicalPath || folder.folderName || folder.name}
                      className={styles.localCard}
                      data-instant={isPop || undefined}
                      onClick={() => handleOpenLocalFolder(folder)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(event) => {
                        if (event.target.closest('button, a, input, select, textarea')) return;
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          handleOpenLocalFolder(folder);
                        }
                      }}
                    >
                      <div className={styles.localCardBody}>
                        <div className={styles.localCardHeader}>
                          <div>
                            <h3 className={styles.localTitle}>{displayTitle}</h3>
                            <p className={styles.localSubtitle}>{subtitle}</p>
                          </div>
                          <span
                            className={[
                              styles.localBadge,
                              folder.isSuggested
                                ? styles.localBadgeSuggested
                                : styles.localBadgeUnlinked,
                            ]
                              .filter(Boolean)
                              .join(' ')}
                          >
                            {folder.isSuggested ? t('pages.library.suggestedBadge') : t('pages.library.unlinkedBadge')}
                          </span>
                        </div>
                        <div className={styles.localMeta}>
                          <span>{t('pages.library.fileCount', { count: folder.fileCount })}</span>
                          <span className={styles.localPathText}>
                            {folder.folderName || folder.name}
                          </span>
                        </div>
                      </div>
                      <div className={styles.localActions}>
                        <button
                          type="button"
                          className={styles.localActionBtn}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleResolveLocalFolder(folder);
                          }}
                        >
                          {t('pages.library.resolve')}
                        </button>
                        <button
                          type="button"
                          className={[styles.localActionBtn, styles.localDangerBtn].join(' ')}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDeleteFolder(folder);
                          }}
                        >
                          {t('pages.library.delete')}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </section>

              <Pagination
                currentPage={currentLocalPage}
                totalPages={totalLocalPages}
                totalItems={filteredLocalEntries.length}
                pageSize={LIBRARY_PAGE_SIZE}
                onPageChange={handlePageChange}
                itemLabel={t('pages.library.paginationFoldersItem')}
                ariaLabel={t('pages.library.paginationFoldersAria')}
              />
            </>
          )}
        </div>
      )}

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
          hideCancel={confirmModal.hideCancel}
          isLoading={isDeleting || (Boolean(confirmModal.linkOperation) && isSavingLibraryLink)}
          onConfirm={confirmModal.onConfirm}
          onCancel={confirmModal.onCancel || (() => !isDeleting && setConfirmModal(null))}
        />
      )}

      <FolderLinkModal
        isOpen={Boolean(linkingAnime)}
        animeTitle={
          linkingAnime
            ? getPreferredAnimeTitle(linkingAnime.anime || linkingAnime, titleLanguage, linkingAnime.title || '')
            : undefined
        }
        onClose={() => {
          if (isSavingLibraryLink) return;
          libraryLinkRequestRef.current += 1;
          setLinkingAnime(null);
          setFolderSearch('');
        }}
        isLoading={isSavingLibraryLink}
        folderSearch={folderSearch}
        setFolderSearch={setFolderSearch}
        filteredFolders={availableLinkFolders}
        onLink={handleConfirmLinkFolder}
      />
    </div>
  );
}

export default Library;
