import { memo, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LinkIcon, UnlinkIcon, TrashIcon, CloseIcon, MoreHorizontalIcon, FolderIcon, PlayIcon } from '../icons';
import Tooltip from '../ui/Tooltip';
import { preloadImageUrl } from '../../utils/imageCache';
import { getPreferredAnimeTitle } from '../../utils/animeEntry';
import { useTitleLanguage } from '../../hooks/useTitleLanguage';
import styles from './LibraryAnimeCard.module.css';

function LibraryAnimeCard({
  item,
  onOpen,
  onUnlink,
  isUnlinking = false,
  onDelete,
  onRemove,
  onLink,
  onPlayNext,
  onOpenFolder,
  viewMode = 'GRID',
  instant = false,
  selectable = false,
  isSelected = false,
  onSelect,
  rowTabIndex,
}) {
  const { t } = useTranslation();
  const titleLanguage = useTitleLanguage();
  const [isOptionsOpen, setIsOptionsOpen] = useState(false);
  const actionsRef = useRef(null);
  const triggerRef = useRef(null);
  const {
    anime,
    computedStatus,
    libraryStatus,
    fileCount,
    isMissing,
    watchedCount: itemWatchedCount,
    totalEpisodes: itemTotalEpisodes,
    nextEpisode: itemNextEpisode,
    nextEpisodeFile,
    canOpenFolder = false,
  } = item;
  const image = anime?.images?.jpg?.large_image_url || anime?.coverImage || '';
  const title = getPreferredAnimeTitle(anime, titleLanguage, t('pages.discoverCard.unknownTitle'));
  const typeLabel = anime?.type ? String(anime.type).replace(/_/g, ' ') : null;
  const canDelete = libraryStatus === 'LINKED' && fileCount > 0 && !isMissing;
  const watchedCount = Number.isFinite(itemWatchedCount)
    ? itemWatchedCount
    : Array.isArray(anime?.watchedEpisodes)
      ? new Set(anime.watchedEpisodes.filter((ep) => Number.isSafeInteger(ep) && ep >= 0)).size
      : 0;
  const rawTotal = Number.isFinite(itemTotalEpisodes)
    ? itemTotalEpisodes
    : Number(anime?.totalEpisodes) || Number(anime?.episodes) || 0;
  const totalEpisodes = Number.isSafeInteger(rawTotal) && rawTotal > 0 ? rawTotal : 0;
  const nextEpisode = Number.isFinite(itemNextEpisode) ? itemNextEpisode : watchedCount + 1;
  const showProgress = totalEpisodes > 0 || watchedCount > 0;
  const progressText = totalEpisodes > 0 ? `${watchedCount}/${totalEpisodes}` : `${watchedCount}/?`;
  const progressAria = totalEpisodes > 0
    ? t('pages.libraryCard.progressAria', { watched: watchedCount, total: totalEpisodes })
    : t('pages.libraryCard.progressUnknownAria', { watched: watchedCount });
  const canPlayNext = Boolean(nextEpisodeFile && onPlayNext);
  const canOpenLinkedFolder = Boolean(canOpenFolder && onOpenFolder);
  const userStatusLabel = computedStatus
    ? t(`pages.libraryCard.userStatus.${computedStatus}`, { defaultValue: computedStatus })
    : null;
  const libraryStatusLabel = libraryStatus
    ? t(`pages.libraryCard.libraryStatus.${libraryStatus}`, {
        defaultValue: t('pages.libraryCard.localFallback'),
      })
    : t('pages.libraryCard.localFallback');

  useEffect(() => {
    if (!isOptionsOpen) return undefined;

    const handleMouseDownOutside = (event) => {
      if (actionsRef.current && !actionsRef.current.contains(event.target)) {
        setIsOptionsOpen(false);
      }
    };

    document.addEventListener('mousedown', handleMouseDownOutside);
    return () => document.removeEventListener('mousedown', handleMouseDownOutside);
  }, [isOptionsOpen]);

  const handleAction = (callback) => () => {
    setIsOptionsOpen(false);
    callback?.();
  };

  const handleActionsKeyDown = (event) => {
    if (event.key === 'Escape' && isOptionsOpen) {
      event.stopPropagation();
      setIsOptionsOpen(false);
      triggerRef.current?.focus();
    }
  };

  const handleKeyDown = (event) => {
    if (event.target.closest('button, a, input, select, textarea')) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onOpen();
    }
  };

  const actionTabIndex = isOptionsOpen ? 0 : -1;

  const actionControls = (
    <>
      <div
        className={styles.optionsMenu}
        data-open={isOptionsOpen ? 'true' : 'false'}
        aria-hidden={!isOptionsOpen}
      >
        {canOpenLinkedFolder && (
          <button
            className={styles.actionButton}
            type="button"
            tabIndex={actionTabIndex}
            onClick={handleAction(onOpenFolder)}
            aria-label={t('pages.libraryCard.openFolderAria')}
            data-tooltip={t('pages.libraryCard.openFolderTooltip')}
          >
            <FolderIcon size={14} />
          </button>
        )}

        {libraryStatus === 'LINKED' ? (
          <button
            className={styles.actionButton}
            type="button"
            tabIndex={actionTabIndex}
            onClick={handleAction(onUnlink)}
            disabled={isUnlinking}
            aria-label={t('pages.libraryCard.unlinkAria')}
            data-tooltip={t('pages.libraryCard.unlinkTooltip')}
          >
            <UnlinkIcon size={14} />
          </button>
        ) : onLink ? (
          <button
            className={styles.actionButton}
            type="button"
            tabIndex={actionTabIndex}
            onClick={handleAction(onLink)}
            aria-label={t('pages.libraryCard.linkAria')}
            data-tooltip={t('pages.libraryCard.linkTooltip')}
          >
            <LinkIcon size={14} />
          </button>
        ) : null}

        {canDelete && (
          <button
            className={[styles.actionButton, styles.dangerAction].join(' ')}
            type="button"
            tabIndex={actionTabIndex}
            onClick={handleAction(onDelete)}
            aria-label={t('pages.libraryCard.deleteFilesAria')}
            data-tooltip={t('pages.libraryCard.deleteFilesTooltip')}
          >
            <TrashIcon size={14} />
          </button>
        )}

        <button
          className={[styles.actionButton, styles.dangerAction].join(' ')}
          type="button"
          tabIndex={actionTabIndex}
          onClick={handleAction(onRemove)}
          aria-label={t('pages.libraryCard.removeFromListAria')}
          data-tooltip={t('pages.libraryCard.removeFromListTooltip')}
        >
          <CloseIcon size={14} />
        </button>
      </div>

      {canPlayNext && (
        <button
          className={[styles.actionButton, styles.playAction].join(' ')}
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onPlayNext();
          }}
          aria-label={t('pages.libraryCard.playNextAria', { ep: nextEpisode })}
          data-tooltip={t('pages.libraryCard.playNextTooltip', { ep: nextEpisode })}
        >
          <PlayIcon size={14} />
        </button>
      )}

      <button
        ref={triggerRef}
        className={[styles.actionButton, styles.optionsTrigger].join(' ')}
        type="button"
        onClick={() => setIsOptionsOpen((prev) => !prev)}
        aria-label={t('pages.libraryCard.optionsAria')}
        aria-expanded={isOptionsOpen}
        data-active={isOptionsOpen || undefined}
      >
        <MoreHorizontalIcon size={14} />
      </button>
    </>
  );

  if (viewMode === 'LIST' && selectable) {
    return (
      <div
        className={[
          styles.listCard,
          styles.listCardSelectable,
          isMissing && styles.missingCard,
        ]
          .filter(Boolean)
          .join(' ')}
        data-status={computedStatus}
        data-selected={isSelected || undefined}
        data-instant={instant || undefined}
        onClick={() => onSelect?.()}
        onDoubleClick={() => onOpen?.()}
        onPointerEnter={() => preloadImageUrl(anime?.bannerImage, { persistent: true })}
        onFocus={() => preloadImageUrl(anime?.bannerImage, { persistent: true })}
        role="option"
        aria-selected={isSelected}
        tabIndex={rowTabIndex ?? (isSelected ? 0 : -1)}
      >
        <span className={styles.listActiveRail} aria-hidden="true" />

        <div className={styles.listPosterFrame}>
          {image ? (
            <img
              src={image}
              alt={title}
              className={styles.listPoster}
              loading="lazy"
              draggable={false}
            />
          ) : (
            <div className={styles.posterFallback}>{t('pages.libraryCard.noCoverShort')}</div>
          )}
        </div>

        <div className={styles.listContent}>
          <h3 className={styles.listTitle}>{title}</h3>

          <div className={styles.listMetaRow}>
            <span className={styles.statusBadge} data-status={computedStatus}>
              {userStatusLabel || t('pages.libraryCard.inListFallback')}
            </span>

            {isMissing && (
              <span className={styles.missingBadge}>{t('pages.libraryCard.missingFolderBadge')}</span>
            )}

            {showProgress && (
              <span className={styles.listProgressGroup}>
                <span className={styles.progressCountText}>{progressText}</span>
                {totalEpisodes > 0 && (
                  <progress
                    className={styles.progressBar}
                    value={Math.min(watchedCount, totalEpisodes)}
                    max={totalEpisodes}
                    data-status={computedStatus}
                    aria-label={progressAria}
                  />
                )}
              </span>
            )}
          </div>
        </div>

        <div className={styles.listSelectAffordance}>
          {canPlayNext && (
            <span
              className={styles.readyDot}
              role="img"
              aria-label={t('pages.libraryPreview.nextEpisodeReadyAria', { ep: nextEpisode })}
            />
          )}
          <span className={styles.selectChevron} aria-hidden="true">›</span>
        </div>
      </div>
    );
  }

  if (viewMode === 'LIST') {
    return (
      <div
        className={[
          styles.listCard,
          isMissing && styles.missingCard,
        ]
          .filter(Boolean)
          .join(' ')}
        data-status={computedStatus}
        data-instant={instant || undefined}
        onClick={onOpen}
        onPointerEnter={() => preloadImageUrl(anime?.bannerImage, { persistent: true })}
        onFocus={() => preloadImageUrl(anime?.bannerImage, { persistent: true })}
        role="button"
        tabIndex={0}
        onKeyDown={handleKeyDown}
      >
        <div className={styles.listPosterFrame}>
          {image ? (
            <img
              src={image}
              alt={title}
              className={styles.listPoster}
              loading="lazy"
              draggable={false}
            />
          ) : (
            <div className={styles.posterFallback}>{t('pages.libraryCard.noCoverShort')}</div>
          )}
        </div>

        <div className={styles.listContent}>
          <div className={styles.listHeaderRow}>
            <h3 className={styles.listTitle}>{title}</h3>
            {typeLabel && <span className={styles.metaChip}>{typeLabel}</span>}
          </div>

          <div className={styles.listMetaRow}>
            <span className={styles.statusBadge} data-status={computedStatus}>
              {userStatusLabel || t('pages.libraryCard.inListFallback')}
            </span>

            <span className={styles.libraryBadge} data-library={libraryStatus}>
              {libraryStatusLabel}
            </span>

            {isMissing && <span className={styles.missingBadge}>{t('pages.libraryCard.missingFolderBadge')}</span>}

            <span className={styles.fileCountBadge}>
              {t('pages.libraryCard.fileUpper', { count: fileCount })}
            </span>

            {showProgress && (
              <span className={styles.listProgressGroup}>
                <span className={styles.progressCountText}>{progressText}</span>
                {totalEpisodes > 0 && (
                  <progress
                    className={styles.progressBar}
                    value={Math.min(watchedCount, totalEpisodes)}
                    max={totalEpisodes}
                    data-status={computedStatus}
                    aria-label={progressAria}
                  />
                )}
              </span>
            )}
          </div>
        </div>

        {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions -- contenedor defensivo para detener propagacion */}
        <div
          ref={actionsRef}
          className={styles.listActions}
          data-open={isOptionsOpen || undefined}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={handleActionsKeyDown}
        >
          {actionControls}
        </div>
      </div>
    );
  }

  return (
    <div
      className={[
        styles.gridCard,
        isMissing && styles.missingCard,
      ]
        .filter(Boolean)
        .join(' ')}
      data-status={computedStatus}
      data-instant={instant || undefined}
      onClick={onOpen}
      onPointerEnter={() => preloadImageUrl(anime?.bannerImage, { persistent: true })}
      onFocus={() => preloadImageUrl(anime?.bannerImage, { persistent: true })}
      role="button"
      tabIndex={0}
      onKeyDown={handleKeyDown}
    >
      <div className={styles.posterFrame}>
        {image ? (
          <img src={image} alt={title} className={styles.poster} loading="lazy" draggable={false} />
        ) : (
          <div className={styles.posterFallback}>{t('pages.libraryCard.noCover')}</div>
        )}

        <div className={styles.stateBadgeTop} data-status={computedStatus}>
          <span>{userStatusLabel || t('pages.libraryCard.listFallback')}</span>
        </div>

        {isMissing && (
          <div className={styles.missingBadgeOverlay}>
            <span>{t('pages.libraryCard.missingBadge')}</span>
          </div>
        )}

        {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions -- contenedor defensivo para detener propagacion */}
        <div
          ref={actionsRef}
          className={styles.quickActionsBar}
          data-open={isOptionsOpen || undefined}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={handleActionsKeyDown}
        >
          {actionControls}
        </div>
      </div>

      <div className={styles.cardFooter}>
        <h3 className={styles.cardTitle}>{title}</h3>

        <div className={styles.cardMetaRow}>
          <Tooltip content={libraryStatusLabel}>
            <span
              className={styles.libraryStatusDot}
              data-library={libraryStatus}
              role="status"
              aria-label={t('pages.libraryCard.libraryStatusAria', { status: libraryStatusLabel })}
            />
          </Tooltip>
          <span className={styles.fileCountText}>
            {t('pages.libraryCard.fileShort', { count: fileCount })}
          </span>
          {showProgress && (
            <span className={styles.progressCountText}>{progressText}</span>
          )}
          {typeLabel && <span className={styles.typeText}>{typeLabel}</span>}
        </div>
        {totalEpisodes > 0 && (
          <progress
            className={styles.progressBar}
            value={Math.min(watchedCount, totalEpisodes)}
            max={totalEpisodes}
            data-status={computedStatus}
            aria-label={progressAria}
          />
        )}
      </div>
    </div>
  );
}

export default memo(LibraryAnimeCard);
