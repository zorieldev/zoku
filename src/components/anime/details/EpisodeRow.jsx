import { memo, useCallback, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getRatingCategoryId } from '../../../utils/ratings';
import { normalizeComparablePath } from '../../../services/fileSystem';
import { CheckIcon, DownloadIcon, FileIcon, PlayIcon, StarIcon, TrashIcon } from '../../icons';
import { Tooltip } from '../../ui/Tooltip';
import styles from './EpisodeRow.module.css';

const EMPTY_FILES = [];

export const EpisodeRow = memo(function EpisodeRow({
  epNum,
  localFileMode = false,
  hasLocalFile,
  fileName,
  contextLabel,
  isInformational = false,
  filePath,
  statusLabel,
  statusType,
  hasFile,
  isPlayable,
  playbackDisabled = false,
  isPlaying,
  isSelected,
  canToggleDelete,
  selectionMode = false,
  onToggleSelect,
  isFinal,
  canRate,
  ratingScore,
  matches,
  hasPrincipalMatch,
  hasFansub,
  registerCard,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onEpisodeClick,
  onRateEpisode,
  onOpenTorrents,
  showRating = true,
  duplicateFiles = EMPTY_FILES,
  activeFilePath = null,
  canDeleteFiles = false,
  onDeleteEpisodeFile,
}) {
  const { t } = useTranslation();
  const copiesPanelId = useId();
  const [copiesOpen, setCopiesOpen] = useState(false);
  const setCardRef = useCallback((node) => registerCard(epNum, node), [epNum, registerCard]);
  const hasDuplicates = duplicateFiles.length > 1;
  const isWatched = statusType === 'tagWatched';
  const isDownloading = statusType === 'tagDownloading';
  const canOpenTorrents = hasFansub && !isPlayable && !isPlaying && matches.length > 0;
  const translatedStatus = statusType
    ? t(`pages.animeDetails.episodes.status.${statusType}`, { defaultValue: '' })
    : '';
  const stateText = isPlaying
    ? t('pages.animeDetails.episodes.status.playing')
    : translatedStatus || statusLabel;
  const localName = contextLabel || (hasLocalFile && fileName
    ? fileName
    : statusType === 'tagAired'
      ? t('pages.animeDetails.episodes.status.tagAired')
      : translatedStatus || statusLabel || t('pages.animeDetails.episodes.status.unavailable'));

  const rowNode = (
    <div
      ref={hasDuplicates ? undefined : setCardRef}
      data-episode-number={epNum}
      data-state={isPlaying ? 'playing' : statusType}
      data-selected={isSelected || undefined}
      data-selection-mode={selectionMode && canToggleDelete ? 'true' : undefined}
      className={`${styles.row} ${isPlayable && !playbackDisabled ? styles.playable : ''} ${canToggleDelete ? styles.selectable : ''} ${isSelected ? styles.selected : ''}`}
      role="group"
      aria-label={localFileMode
        ? epNum == null
          ? t('pages.animeDetails.episodes.row.unnumberedFileAria', { suffix: fileName ? ` · ${fileName}` : '' })
          : t('pages.animeDetails.episodes.row.episodeAria', { ep: epNum, suffix: fileName ? ` · ${fileName}` : '' })
        : isInformational
          ? t('pages.animeDetails.episodes.row.nextEpisodeAria', { ep: epNum })
          : t('pages.animeDetails.episodes.row.episodeAria', { ep: epNum, suffix: isSelected ? t('pages.animeDetails.episodes.row.selectedSuffix') : '' })}
      onPointerDown={isInformational ? undefined : (event) => onPointerDown(event, epNum)}
      onPointerMove={isInformational ? undefined : onPointerMove}
      onPointerUp={isInformational ? undefined : onPointerUp}
      onPointerCancel={isInformational ? undefined : onPointerUp}
      onClick={isInformational ? undefined : (event) => {
        if (selectionMode && canToggleDelete) {
          event.stopPropagation();
          onToggleSelect?.(epNum, event.shiftKey);
          return;
        }
        if (isPlayable && !playbackDisabled) {
          onEpisodeClick(event, epNum, filePath, isPlayable);
        }
      }}
      onKeyDown={isInformational ? undefined : (event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          if (selectionMode && canToggleDelete) {
            onToggleSelect?.(epNum, event.shiftKey);
            return;
          }
          if (isPlayable && !playbackDisabled) {
            onEpisodeClick(event, epNum, filePath, isPlayable);
          }
        }
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {selectionMode && canToggleDelete && (
        <button
          type="button"
          role="checkbox"
          aria-checked={Boolean(isSelected)}
          aria-label={t('pages.animeDetails.episodes.row.selectEpAria', { ep: epNum })}
          className={styles.selectCheckbox}
          data-checked={isSelected || undefined}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onToggleSelect?.(epNum, event.shiftKey);
          }}
        >
          {isSelected ? <CheckIcon size={12} strokeWidth={3} /> : null}
        </button>
      )}

      {isPlayable ? (
        <button
          type="button"
          className={`${styles.number} ${styles.numberButton}`}
          data-play-trigger
          aria-hidden={Boolean(selectionMode && canToggleDelete) || undefined}
          tabIndex={selectionMode && canToggleDelete ? -1 : undefined}
          aria-label={selectionMode && canToggleDelete
            ? t('pages.animeDetails.episodes.row.selectEpAria', { ep: epNum })
            : localFileMode
              ? epNum == null
                ? t('pages.animeDetails.episodes.row.playFileAria', { name: fileName || t('pages.animeDetails.episodes.row.localFallback') })
                : t('pages.animeDetails.episodes.row.playEpFileAria', { ep: epNum, name: fileName || t('pages.animeDetails.episodes.row.localFileFallback') })
              : t('pages.animeDetails.episodes.row.playEpAria', { ep: epNum })}
          disabled={playbackDisabled}
          onClick={(event) => {
            event.stopPropagation();
            if (selectionMode && canToggleDelete) {
              onToggleSelect?.(epNum, event.shiftKey);
              return;
            }
            if (!playbackDisabled) onEpisodeClick(event, epNum, filePath, isPlayable);
          }}
        >
          <span className={styles.numberText} aria-hidden="true">
            {epNum == null ? '—' : String(epNum).padStart(2, '0')}
          </span>
          <span className={styles.playCue} aria-hidden="true">
            <PlayIcon size={13} />
          </span>
        </button>
      ) : (
        <span className={styles.number} aria-hidden="true">
          <span className={styles.numberText}>{epNum == null ? '—' : String(epNum).padStart(2, '0')}</span>
        </span>
      )}

      <div className={styles.meta}>
        <Tooltip content={stateText} disabled={stateText === localName}>
          {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- El estado recibe foco para consultar su significado sin depender del icono o el color. */}
          <span className={styles.status} role="img" aria-label={stateText} tabIndex={0}>
            {isPlaying ? (
              <span className={styles.equalizer} aria-hidden="true"><span /><span /><span /></span>
            ) : isWatched ? (
              <CheckIcon size={16} strokeWidth={2.5} />
            ) : isDownloading ? (
              <span className={styles.spinner} aria-hidden="true" />
            ) : hasFile ? (
              <FileIcon size={16} />
            ) : (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <circle cx="12" cy="12" r="9" />
                <path d="M12 7v5l3 2" />
              </svg>
            )}
          </span>
        </Tooltip>
        {contextLabel ? (
          <span className={styles.fileName}>{contextLabel}</span>
        ) : (
          <Tooltip content={localName} align="start" disabled={!hasLocalFile} onlyWhenTruncated className={styles.fileTooltip}>
            {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Permite leer por teclado el nombre completo truncado mediante el tooltip. */}
            <span className={styles.fileName} tabIndex={hasLocalFile ? 0 : undefined}>
              {localName}
            </span>
          </Tooltip>
        )}
        {hasDuplicates && (
          <Tooltip content={t('pages.animeDetails.episodes.row.copiesToggleTooltip', { count: duplicateFiles.length })}>
            <button
              type="button"
              className={styles.copiesBadgeBtn}
              aria-expanded={copiesOpen}
              aria-controls={copiesOpen ? copiesPanelId : undefined}
              aria-label={t('pages.animeDetails.episodes.row.copiesToggleAria', { count: duplicateFiles.length })}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                setCopiesOpen((prev) => !prev);
              }}
            >
              {t('pages.animeDetails.episodes.row.copiesBadge', { count: duplicateFiles.length })}
            </button>
          </Tooltip>
        )}
        {isFinal && <span className={styles.finalBadge}>{t('pages.animeDetails.episodes.row.finalBadge')}</span>}
      </div>

      {showRating && !isInformational && <div className={styles.rating}>
        {canRate && (ratingScore || isWatched) ? (
          <Tooltip content={ratingScore
            ? t('pages.animeDetails.episodes.row.yourScoreTooltip', { score: ratingScore })
            : t('pages.animeDetails.episodes.row.rateEpTooltip')}>
            <button
              type="button"
              className={styles.ratingButton}
              data-rating={getRatingCategoryId(ratingScore)}
              aria-label={ratingScore
                ? t('pages.animeDetails.episodes.row.yourRatingAria', {
                    score: ratingScore,
                    category: t(`pages.ratings.categories.${getRatingCategoryId(ratingScore)}`),
                  })
                : t('pages.animeDetails.episodes.row.rateBtnAria')}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onRateEpisode?.(epNum);
              }}
            >
              <StarIcon size="1em" fill={ratingScore ? 'currentColor' : 'none'} />
              <span>{ratingScore || null}</span>
            </button>
          </Tooltip>
        ) : (
          <span className={styles.noRating} aria-label={t('pages.animeDetails.episodes.row.noRatingAria')}>—</span>
        )}
      </div>}

      {canOpenTorrents && (
        <div className={styles.actionCol}>
          <Tooltip content={hasPrincipalMatch
            ? t('pages.animeDetails.episodes.row.torrentsPrincipal')
            : t('pages.animeDetails.episodes.row.torrentsOther')}>
            <button
              type="button"
              className={`${styles.action} ${styles.downloadAction}`}
              aria-label={t('pages.animeDetails.episodes.row.torrentsEpAria', { ep: epNum })}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onOpenTorrents(matches, epNum);
              }}
            >
              <DownloadIcon size={14} />
            </button>
          </Tooltip>
        </div>
      )}
    </div>
  );

  if (!hasDuplicates) {
    return rowNode;
  }

  return (
    <div ref={setCardRef} className={styles.rowWrapper}>
      {rowNode}
      {copiesOpen && (
        <div
          id={copiesPanelId}
          className={styles.copiesPanel}
          role="list"
          aria-label={t('pages.animeDetails.episodes.row.copiesToggleAria', { count: duplicateFiles.length })}
        >
          {duplicateFiles.map((copy) => {
            const isCopyActive = Boolean(
              activeFilePath && normalizeComparablePath(copy.path) === activeFilePath,
            );
            const copyLabel = copy.name || copy.path;
            return (
              <div
                key={copy.path || copyLabel}
                className={styles.copyItem}
                data-active={isCopyActive || undefined}
                role="listitem"
              >
                <Tooltip content={copyLabel} align="start" onlyWhenTruncated className={styles.copyNameTooltip}>
                  {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Permite leer por teclado el nombre completo truncado de la copia. */}
                  <span className={styles.copyName} tabIndex={0}>
                    {copyLabel}
                  </span>
                </Tooltip>
                {isCopyActive && (
                  <span className={styles.copyActiveTag}>
                    {t('pages.animeDetails.episodes.row.playingCopyBadge')}
                  </span>
                )}
                <div className={styles.copyActions}>
                  <Tooltip content={t('pages.animeDetails.episodes.row.playCopyTooltip')}>
                    <button
                      type="button"
                      className={`${styles.copyActionBtn} ${styles.copyPlayBtn}`}
                      aria-label={t('pages.animeDetails.episodes.row.playCopyAria', { name: copyLabel })}
                      disabled={playbackDisabled}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (!playbackDisabled) onEpisodeClick(event, epNum, copy.path, true);
                      }}
                    >
                      <PlayIcon size={12} />
                    </button>
                  </Tooltip>
                  {canDeleteFiles && onDeleteEpisodeFile && (
                    <Tooltip content={t('pages.animeDetails.episodes.row.deleteCopyTooltip')}>
                      <button
                        type="button"
                        className={`${styles.copyActionBtn} ${styles.copyDeleteBtn}`}
                        aria-label={t('pages.animeDetails.episodes.row.deleteCopyAria', { name: copyLabel })}
                        onClick={(event) => {
                          event.stopPropagation();
                          onDeleteEpisodeFile(epNum, copy);
                        }}
                      >
                        <TrashIcon size={12} />
                      </button>
                    </Tooltip>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
