import { useCallback, useEffect, useLayoutEffect, useRef, useState, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { formatLastUpdated } from '../../../utils/dateFormat';
import { calculateUserStatus } from '../../../utils/animeStatus';
import { isAnimeActivelyAiring } from '../../../utils/airingStatus';
import { getDetectedFansubs } from '../../../utils/fileParsing';
import { normalizeFolderIdentity } from '../../../utils/folderIdentity';
import styles from '../../../pages/AnimeDetails.module.css';
import Tooltip from '../../ui/Tooltip';
import {
  BellIcon,
  FolderIcon,
  LinkIcon,
  TrashIcon,
  SearchIcon,
  CheckIcon,
  PlusIcon,
  MinusIcon,
  ChevronDownIcon,
} from '../../icons';

export function AnimeSidebar({
  animeId,
  isInLibrary = false,
  mainAnime = {},
  linkedFolder,
  hasLocalFiles = false,
  effectiveTorrentFansub,
  onAdd,
  isAdding = false,
  isRemoving = false,
  onRemove,
  onSearchTorrent,
  canSearchTorrent = false,
  onToggleAllWatched,
  canToggleAllWatched = false,
  areAllWatched = false,
  onLinkFolder,
  onOpenFolder,
  onEditAlias,
  onManageDiskAliases,
  onUnlink,
  isUnlinking = false,
  onDeleteFiles,
  canDeleteFiles = false,
  onChangeStatus,
  airingReminderEnabled = false,
  onToggleAiringReminder,
  onRefreshMetadata,
  isRefreshingMetadata = false,
  isLocal = false,
}) {
  const { t } = useTranslation();
  const isTracked = Boolean(isInLibrary || mainAnime?.isInLibrary);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuClosing, setMenuClosing] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const [statusOpensDown, setStatusOpensDown] = useState(false);
  const sidebarRef = useRef(null);
  const menuRef = useRef(null);
  const statusRef = useRef(null);
  const menuCloseTimerRef = useRef(null);
  const menuId = `anime-options-${animeId || mainAnime.malId || mainAnime.mal_id || 'details'}`;
  const statusId = `${menuId}-status`;

  useLayoutEffect(() => {
    const sidebar = sidebarRef.current;
    if (!sidebar || typeof window === 'undefined') return;
    const scrollport = sidebar.closest('main');
    let cleanedUp = false;
    const measure = () => {
      if (cleanedUp) return;
      const scrollportHeight = scrollport ? scrollport.clientHeight : window.innerHeight;
      const sidebarHeight = sidebar.offsetHeight;
      if (scrollportHeight <= 0 || sidebarHeight <= 0) return;
      sidebar.style.setProperty(
        '--details-sidebar-top',
        `${Math.min(22, scrollportHeight - sidebarHeight - 22)}px`,
      );
    };

    measure();
    let observer;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure);
      observer.observe(sidebar);
      if (scrollport) observer.observe(scrollport);
    } else {
      window.addEventListener('resize', measure);
    }
    return () => {
      cleanedUp = true;
      observer?.disconnect();
      if (!observer) window.removeEventListener('resize', measure);
      sidebar.style.removeProperty('--details-sidebar-top');
    };
  }, []);

  const openPosterMenu = () => {
    if (menuCloseTimerRef.current) {
      clearTimeout(menuCloseTimerRef.current);
      menuCloseTimerRef.current = null;
    }
    setMenuClosing(false);
    setMenuOpen(true);
  };

  const closePosterMenu = useCallback((restoreFocus = false) => {
    if (!menuOpen || menuClosing) return;
    setMenuClosing(true);
    menuCloseTimerRef.current = setTimeout(() => {
      setMenuOpen(false);
      setMenuClosing(false);
      menuCloseTimerRef.current = null;
    }, 135);
    if (restoreFocus) {
      menuRef.current?.querySelector('button')?.focus();
    }
  }, [menuOpen, menuClosing]);

  useEffect(() => {
    return () => {
      if (menuCloseTimerRef.current) {
        clearTimeout(menuCloseTimerRef.current);
      }
    };
  }, []);

  const closeMenu = () => {
    closePosterMenu(true);
  };

  useEffect(() => {
    const isMenuActive = menuOpen && !menuClosing;
    if (!isMenuActive && !statusOpen) return;
    const handleClickOutside = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) closePosterMenu(false);
      if (statusRef.current && !statusRef.current.contains(e.target)) setStatusOpen(false);
    };
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        if (menuOpen) {
          if (menuCloseTimerRef.current) {
            clearTimeout(menuCloseTimerRef.current);
            menuCloseTimerRef.current = null;
          }
          setMenuClosing(false);
          setMenuOpen(false);
          menuRef.current?.querySelector('button')?.focus();
        }
        if (statusOpen) {
          setStatusOpen(false);
          statusRef.current?.querySelector('button')?.focus();
        }
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuOpen, menuClosing, statusOpen, closePosterMenu]);

  const persistedFolderName =
    !mainAnime.autoLinkDisabled &&
    typeof mainAnime.folderName === 'string' &&
    normalizeFolderIdentity(mainAnime.folderName) &&
    !mainAnime.folderName.trim().startsWith('AUTO_UNMATCHED_')
      ? mainAnime.folderName.trim()
      : '';
  const physicalLinkedFolderName = linkedFolder?.name || linkedFolder?.folderName || '';
  const hasPhysicalLinkedFolder = Boolean(
    !mainAnime.autoLinkDisabled &&
    linkedFolder?.isLinked &&
    !linkedFolder?.isMissing &&
    !linkedFolder?.isTracking &&
    physicalLinkedFolderName &&
    !physicalLinkedFolderName.startsWith('AUTO_UNMATCHED_'),
  );
  const isLinked = Boolean(persistedFolderName || hasPhysicalLinkedFolder);

  const effectiveStatus = useMemo(() => calculateUserStatus(mainAnime), [mainAnime]);
  const isAiring = useMemo(() => isAnimeActivelyAiring(mainAnime), [mainAnime]);

  const STATUS_OPTIONS = useMemo(
    () =>
      ['PLAN_TO_WATCH', 'WATCHING', 'PAUSED', 'COMPLETED', 'DROPPED'].map((value) => ({
        value,
        label: t(`pages.animeDetails.sidebar.statuses.${value}`),
      })),
    [t],
  );

  const currentStatus = useMemo(() => {
    return STATUS_OPTIONS.find((opt) => opt.value === effectiveStatus) || STATUS_OPTIONS[0];
  }, [effectiveStatus, STATUS_OPTIONS]);

  const folderDisplayName = useMemo(() => {
    if (!isLinked) return t('pages.animeDetails.sidebar.unlinked');
    return (
      persistedFolderName ||
      (hasPhysicalLinkedFolder
        ? physicalLinkedFolderName
        : t('pages.animeDetails.sidebar.linkedFolderFallback'))
    );
  }, [isLinked, persistedFolderName, hasPhysicalLinkedFolder, physicalLinkedFolderName, t]);

  const folderFileCount = hasPhysicalLinkedFolder ? linkedFolder?.files?.length || 0 : 0;
  const isOfflineLinkedFolder = isLinked && !hasPhysicalLinkedFolder;
  const hasLinkedLocalContext = folderFileCount > 0 || isOfflineLinkedFolder;
  const explicitTorrentFansub =
    typeof mainAnime.torrentSourceFansub === 'string' && mainAnime.torrentSourceFansub.trim()
      ? mainAnime.torrentSourceFansub.trim()
      : null;

  const detectedLocalFansubs = useMemo(() => {
    if (!hasLinkedLocalContext) return [];
    return getDetectedFansubs(
      hasPhysicalLinkedFolder ? linkedFolder?.files : [],
      persistedFolderName || physicalLinkedFolderName,
    );
  }, [
    hasLinkedLocalContext,
    hasPhysicalLinkedFolder,
    linkedFolder?.files,
    persistedFolderName,
    physicalLinkedFolderName,
  ]);

  const fansubDisplayName = useMemo(() => {
    if (hasLinkedLocalContext) {
      if (detectedLocalFansubs.length > 0) return detectedLocalFansubs.join(', ');
      if (explicitTorrentFansub) return explicitTorrentFansub;
      return null;
    }
    return effectiveTorrentFansub || t('pages.animeDetails.sidebar.noFansub');
  }, [
    hasLinkedLocalContext,
    detectedLocalFansubs,
    explicitTorrentFansub,
    effectiveTorrentFansub,
    t,
  ]);

  const hasApiIdentity =
    Number.isInteger(Number(mainAnime.malId || mainAnime.mal_id)) &&
    Number(mainAnime.malId || mainAnime.mal_id) > 0;

  const aliasDisplayName = mainAnime.torrentAlias || t('pages.animeDetails.sidebar.noAlias');

  const lastSyncText = useMemo(() => {
    const raw = mainAnime.lastMetadataFetch || mainAnime.lastUpdated;
    return raw
      ? t('pages.animeDetails.sidebar.updatedAt', { time: formatLastUpdated(raw) })
      : t('pages.animeDetails.sidebar.notUpdated');
  }, [mainAnime.lastMetadataFetch, mainAnime.lastUpdated, t]);

  return (
    <div className={styles.sidebarColumn}>
    <aside className={styles.sidebar} ref={sidebarRef}>
      <div className={styles.posterCard}>
        {mainAnime.coverImage ? (
          <img
            src={mainAnime.coverImage}
            className={styles.posterImg}
            alt={mainAnime.title}
            draggable={false}
          />
        ) : (
          <div className={styles.posterFallback}>{t('pages.animeDetails.sidebar.noCover')}</div>
        )}

        {!isLocal && mainAnime.score ? (
          <div className={styles.posterScoreBadge}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="m12 2 3.1 6.3 6.9 1-5 4.9 1.2 6.8-6.2-3.2-6.2 3.2L7 14.2l-5-4.9 6.9-1z" />
            </svg>
            <span>{Number(mainAnime.score).toFixed(1)}</span>
          </div>
        ) : null}

        {!isLocal && isTracked && (
          <div className={styles.posterMenuWrapper} ref={menuRef}>
            <Tooltip content={t('pages.animeDetails.sidebar.moreOptions')}>
              <button
                type="button"
                className={styles.posterMenuBtn}
                onClick={() => {
                  setStatusOpen(false);
                  if (menuOpen && !menuClosing) closePosterMenu(false);
                  else openPosterMenu();
                }}
                aria-label={t('pages.animeDetails.sidebar.moreOptions')}
                aria-haspopup="menu"
                aria-expanded={menuOpen && !menuClosing}
                aria-controls={menuOpen ? menuId : undefined}
                data-poster-menu-trigger
              >
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="5" r="1.8" />
                  <circle cx="12" cy="12" r="1.8" />
                  <circle cx="12" cy="19" r="1.8" />
                </svg>
              </button>
            </Tooltip>
            {menuOpen && (
              <div
                className={`${styles.posterDropdownMenu} ${menuClosing ? styles.posterDropdownMenuClosing : ''}`}
                id={menuId}
              >
                {onToggleAllWatched && canToggleAllWatched && (
                  <button
                    className={styles.dropdownMenuItem}
                    onClick={() => {
                      closeMenu();
                      onToggleAllWatched();
                    }}
                    type="button"
                  >
                    <CheckIcon size={14} />
                    {areAllWatched
                      ? t('pages.animeDetails.sidebar.markAllUnwatched')
                      : t('pages.animeDetails.sidebar.markAllWatched')}
                  </button>
                )}
                {onSearchTorrent && canSearchTorrent && (
                  <button
                    className={styles.dropdownMenuItem}
                    onClick={() => {
                      closeMenu();
                      onSearchTorrent();
                    }}
                    type="button"
                  >
                    <SearchIcon size={14} />
                    {t('pages.animeDetails.sidebar.searchTorrent')}
                  </button>
                )}
                {onEditAlias && (
                  <button
                    className={styles.dropdownMenuItem}
                    onClick={() => {
                      closeMenu();
                      onEditAlias();
                    }}
                    type="button"
                  >
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      aria-hidden="true"
                    >
                      <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                      <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                    </svg>
                    {t('pages.animeDetails.sidebar.configureTorrents')}
                  </button>
                )}
                {hasPhysicalLinkedFolder && onOpenFolder && (
                  <button
                    className={styles.dropdownMenuItem}
                    onClick={() => {
                      closeMenu();
                      onOpenFolder();
                    }}
                    type="button"
                  >
                    <FolderIcon size={14} />
                    {t('pages.animeDetails.sidebar.openFolder')}
                  </button>
                )}
                {onLinkFolder && (
                  <button
                    className={styles.dropdownMenuItem}
                    onClick={() => {
                      closeMenu();
                      onLinkFolder();
                    }}
                    type="button"
                  >
                    <FolderIcon size={14} />
                    {isLinked
                      ? t('pages.animeDetails.sidebar.changeLinkedFolder')
                      : t('pages.animeDetails.sidebar.linkFolder')}
                  </button>
                )}
                {onManageDiskAliases && (
                  <button
                    className={styles.dropdownMenuItem}
                    onClick={() => {
                      closeMenu();
                      onManageDiskAliases();
                    }}
                    type="button"
                  >
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      aria-hidden="true"
                    >
                      <rect x="2" y="2" width="20" height="20" rx="2.18" ry="2.18" />
                      <line x1="7" y1="2" x2="7" y2="22" />
                      <line x1="17" y1="2" x2="17" y2="22" />
                      <line x1="2" y1="12" x2="22" y2="12" />
                    </svg>
                    {t('pages.animeDetails.sidebar.manageDiskAliases')}
                  </button>
                )}
                {isLinked && onUnlink && (
                  <button
                    className={styles.dropdownMenuItem}
                    disabled={isUnlinking}
                    onClick={() => {
                      closeMenu();
                      onUnlink();
                    }}
                    type="button"
                  >
                    <LinkIcon size={14} />
                    {t('pages.animeDetails.sidebar.unlinkFolder')}
                  </button>
                )}
                {onRefreshMetadata && hasApiIdentity && (
                  <button
                    className={styles.dropdownMenuItem}
                    onClick={() => {
                      closeMenu();
                      onRefreshMetadata();
                    }}
                    disabled={isRefreshingMetadata}
                    type="button"
                  >
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      aria-hidden="true"
                    >
                      <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
                      <path d="M21 3v5h-5" />
                    </svg>
                    {isRefreshingMetadata
                      ? t('pages.animeDetails.sidebar.updating')
                      : t('pages.animeDetails.sidebar.updateInfo')}
                  </button>
                )}
                {canDeleteFiles && onDeleteFiles && (
                  <button
                    className={`${styles.dropdownMenuItem} ${styles.dropdownMenuItemDanger}`}
                    onClick={() => {
                      closeMenu();
                      onDeleteFiles();
                    }}
                    type="button"
                  >
                    <TrashIcon size={14} />
                    {t('pages.animeDetails.sidebar.deleteFiles')}
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {!isLocal && mainAnime.genres && mainAnime.genres.length > 0 && (
          <div className={styles.posterGenres}>
            {mainAnime.genres.slice(0, 4).map((g) => (
              <span key={g.mal_id || g.name || g} className={styles.posterGenreChip}>
                {g.name || g}
              </span>
            ))}
          </div>
        )}
      </div>

      {!isLocal && isTracked && (
        <div className={styles.sidebarDetailsPanel} data-anime-mode-controls>
          <div className={styles.sidebarStatusRow}>
            <div
              className={styles.statusDropdownWrapper}
              ref={statusRef}
              data-open-down={statusOpensDown || undefined}
            >
              <button
                className={styles.statusTriggerBtn}
                onClick={(event) => {
                  setMenuOpen(false);
                  if (!statusOpen) {
                    setStatusOpensDown(
                      event.currentTarget.getBoundingClientRect().top < window.innerHeight / 2,
                    );
                  }
                  setStatusOpen(!statusOpen);
                }}
                type="button"
                aria-label={t('pages.animeDetails.sidebar.seriesStatusAria', {
                  label: currentStatus.label,
                })}
                aria-expanded={statusOpen}
                aria-haspopup="listbox"
                aria-controls={statusOpen ? statusId : undefined}
              >
                <span
                  className={styles.statusIndicatorDot}
                  data-status={currentStatus.value}
                  aria-hidden="true"
                />
                <span className={styles.statusTriggerText}>{currentStatus.label}</span>
                <span
                  className={`${styles.statusTriggerArrow} ${statusOpen ? styles.statusTriggerArrowOpen : ''}`}
                  aria-hidden="true"
                >
                  <ChevronDownIcon size={14} />
                </span>
              </button>
              {statusOpen && (
                <div
                  className={styles.statusDropdownList}
                  id={statusId}
                  role="listbox"
                  aria-label={t('pages.animeDetails.sidebar.seriesStatusLabel')}
                >
                  {STATUS_OPTIONS.map((opt) => {
                    const isCompletedLocked = opt.value === 'COMPLETED' && isAiring;
                    const isSelected = opt.value === effectiveStatus;
                    const optionButton = (
                      <button
                        key={opt.value}
                        className={[
                          styles.statusDropdownItem,
                          isSelected && styles.statusDropdownItemActive,
                          isCompletedLocked && styles.statusDropdownItemDisabled,
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        aria-disabled={isCompletedLocked ? 'true' : undefined}
                        onClick={() => {
                          if (isCompletedLocked) return;
                          setStatusOpen(false);
                          statusRef.current?.querySelector('button')?.focus();
                          onChangeStatus(opt.value);
                        }}
                        role="option"
                        aria-selected={isSelected}
                        type="button"
                      >
                        <span
                          className={styles.statusOptionDot}
                          data-status={opt.value}
                          aria-hidden="true"
                        />
                        <span>{opt.label}</span>
                      </button>
                    );

                    return isCompletedLocked ? (
                      <Tooltip
                        key={opt.value}
                        content={t('pages.animeDetails.sidebar.completedDisabledAiring')}
                        position="right"
                        className={styles.statusDropdownTooltip}
                      >
                        {optionButton}
                      </Tooltip>
                    ) : (
                      optionButton
                    );
                  })}
                </div>
              )}
            </div>
            {isAiring && effectiveStatus !== 'DROPPED' && onToggleAiringReminder && (
              <Tooltip
                content={
                  airingReminderEnabled
                    ? t('pages.animeDetails.sidebar.reminderDisableTooltip')
                    : t('pages.animeDetails.sidebar.reminderEnableTooltip')
                }
                position="top"
                className={styles.sidebarReminderTooltip}
              >
                <button
                  type="button"
                  className={styles.sidebarReminderBtn}
                  data-active={airingReminderEnabled || undefined}
                  aria-pressed={airingReminderEnabled}
                  aria-label={
                    airingReminderEnabled
                      ? t('pages.animeDetails.sidebar.reminderDisableAria')
                      : t('pages.animeDetails.sidebar.reminderEnableAria')
                  }
                  onClick={onToggleAiringReminder}
                >
                  <BellIcon size={14} />
                </button>
              </Tooltip>
            )}
            <Tooltip
              content={t('pages.animeDetails.sidebar.removeFromList')}
              position="top"
              align="end"
              className={styles.sidebarRemoveTooltip}
            >
              <button
                type="button"
                className={styles.sidebarRemoveBtn}
                onClick={onRemove}
                disabled={isAdding || isRemoving}
                aria-label={
                  isRemoving
                    ? t('pages.animeDetails.sidebar.removing')
                    : t('pages.animeDetails.sidebar.removeFromList')
                }
                aria-busy={isRemoving ? 'true' : undefined}
                data-anime-follow-action
              >
                {isRemoving ? (
                  <span className={styles.sidebarAddSpinner} aria-hidden="true" />
                ) : (
                  <span className={styles.sidebarRemoveIcon}>
                    <MinusIcon size={12} />
                  </span>
                )}
              </button>
            </Tooltip>
          </div>

          <div className={styles.sidebarSyncRow}>
            <span
              className={styles.syncStatusDot}
              data-synced={Boolean(mainAnime.lastMetadataFetch || mainAnime.lastUpdated)}
              aria-hidden="true"
            />
            <span className={styles.syncStatusText}>{lastSyncText}</span>
          </div>
          <dl className={styles.sidebarManagement}>
            {[
              {
                id: 'folder',
                label: t('pages.animeDetails.sidebar.folderLabel'),
                value: folderDisplayName,
              },
              fansubDisplayName
                ? {
                    id: 'fansub',
                    label: t('pages.animeDetails.sidebar.fansubLabel'),
                    value: fansubDisplayName,
                  }
                : null,
              {
                id: 'alias',
                label: t('pages.animeDetails.sidebar.aliasLabel'),
                value: aliasDisplayName,
              },
            ]
              .filter(Boolean)
              .map(({ id, label, value }) => (
              <div
                className={`${styles.mgmtRow} ${id === 'alias' ? styles.mgmtAlias : ''}`}
                key={id}
              >
                <dt className={styles.mgmtLabel}>{label}</dt>
                <dd className={styles.mgmtValueWrapper}>
                  <Tooltip
                    content={value}
                    onlyWhenTruncated
                    className={styles.sidebarValueTooltip}
                    align="start"
                  >
                    {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- El foco permite leer valores truncados con teclado mediante el tooltip. */}
                    <span className={styles.mgmtVal} tabIndex={0}>
                      {value}
                      {id === 'folder' && folderFileCount > 0 && (
                        <span className={styles.mgmtSubVal}>
                          {' '}
                          ({t('pages.animeDetails.sidebar.fileCount', { count: folderFileCount })})
                        </span>
                      )}
                    </span>
                  </Tooltip>
                  {id === 'folder' && hasPhysicalLinkedFolder && onOpenFolder && (
                    <Tooltip content={t('pages.animeDetails.sidebar.openFolderTooltip')} position="top">
                      <button
                        type="button"
                        className={styles.mgmtActionBtn}
                        onClick={onOpenFolder}
                        aria-label={t('pages.animeDetails.sidebar.openFolder')}
                      >
                        <FolderIcon size={13} />
                      </button>
                    </Tooltip>
                  )}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {(isLocal || !isTracked) && (
        <button
          type="button"
          className={`${styles.sidebarLibraryBtn} ${styles.sidebarLibraryBtnAdd}`}
          onClick={onAdd}
          disabled={isAdding || isRemoving}
          aria-busy={isAdding || isRemoving ? 'true' : undefined}
          data-anime-follow-action
        >
          {isAdding && !isLocal ? (
            <span className={styles.sidebarAddSpinner} aria-hidden="true" />
          ) : (
            <PlusIcon size={16} />
          )}
          {isLocal
            ? t('pages.animeDetails.sidebar.identifySeries')
            : isRemoving
              ? t('pages.animeDetails.sidebar.removing')
              : isAdding
                ? t('pages.animeDetails.sidebar.adding')
                : t('pages.animeDetails.sidebar.addToList')}
        </button>
      )}
      {isLocal && (
        <p className={styles.noticeText}>
          {t('pages.animeDetails.sidebar.identifyNotice')}
        </p>
      )}

      {!isLocal && !isTracked && hasLocalFiles && (
        <div className={`${styles.sidebarGlassCard} ${styles.libraryNoticeInfo}`}>
          <p className={styles.noticeText}>
            {t('pages.animeDetails.sidebar.localFilesDetectedNotice')}
          </p>
          <button
            className={styles.linkAddBtn}
            onClick={onLinkFolder}
            disabled={isAdding || isRemoving}
            aria-busy={isAdding ? 'true' : undefined}
            type="button"
          >
            {isAdding ? (
              <>
                <span className={styles.sidebarAddSpinner} aria-hidden="true" />
                {t('pages.animeDetails.sidebar.adding')}
              </>
            ) : (
              t('pages.animeDetails.sidebar.linkAndAdd')
            )}
          </button>
        </div>
      )}
    </aside>
    </div>
  );
}
