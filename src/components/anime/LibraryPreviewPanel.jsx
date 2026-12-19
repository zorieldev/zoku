import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertCircleIcon,
  CloseIcon,
  FolderIcon,
  LinkIcon,
  PlayIcon,
  StarIcon,
  TrashIcon,
  UnlinkIcon,
} from '../icons';
import { useTitleLanguage } from '../../hooks/useTitleLanguage';
import { buildLibraryPreviewModel } from '../../utils/libraryView';
import styles from './LibraryPreviewPanel.module.css';

const SPARK_WIDTH = 360;
const SPARK_HEIGHT = 78;
const SPARK_PAD_X = 14;
const SPARK_PAD_TOP = 24;
const SPARK_PAD_BOTTOM = 10;
const SPARK_MAX_SCORE = 10;

function buildSparklineGeometry(points) {
  if (!Array.isArray(points) || points.length < 2) return null;

  const scores = points.map((point) => point.score);
  const rawMin = Math.min(...scores);
  const rawMax = Math.max(...scores);
  const rawSpan = rawMax - rawMin;

  let minScore;
  let maxScore;
  if (rawSpan < 2) {
    const mid = (rawMin + rawMax) / 2;
    minScore = Math.max(0, mid - 1);
    maxScore = Math.min(SPARK_MAX_SCORE, minScore + 2);
    minScore = Math.max(0, maxScore - 2);
  } else {
    minScore = Math.max(0, rawMin - 0.5);
    maxScore = Math.min(SPARK_MAX_SCORE, rawMax + 0.5);
  }

  const span = Math.max(0.5, maxScore - minScore);
  const plotHeight = SPARK_HEIGHT - SPARK_PAD_TOP - SPARK_PAD_BOTTOM;

  const coords = points.map((point, index) => {
    const x =
      SPARK_PAD_X +
      (index / (points.length - 1)) * (SPARK_WIDTH - SPARK_PAD_X * 2);
    const clampedScore = Math.max(minScore, Math.min(maxScore, point.score));
    const y =
      SPARK_PAD_TOP +
      ((maxScore - clampedScore) / span) * plotHeight;

    return {
      ...point,
      x: Number(x.toFixed(1)),
      y: Number(y.toFixed(1)),
    };
  });

  const coordsWithBands = coords.map((point, index) => {
    const prevX = index === 0 ? 0 : (coords[index - 1].x + point.x) / 2;
    const nextX =
      index === coords.length - 1 ? SPARK_WIDTH : (point.x + coords[index + 1].x) / 2;
    const bandX = Number(prevX.toFixed(1));
    const bandEndX = Number(nextX.toFixed(1));

    return {
      ...point,
      bandX,
      bandWidth: Number((bandEndX - bandX).toFixed(1)),
    };
  });

  const linePath = coordsWithBands
    .map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x},${point.y}`)
    .join(' ');
  const firstPoint = coordsWithBands[0];
  const lastPoint = coordsWithBands[coordsWithBands.length - 1];
  const areaPath = `${linePath} L${lastPoint.x},${SPARK_HEIGHT - 2} L${firstPoint.x},${SPARK_HEIGHT - 2} Z`;
  const guideYs = [maxScore, (maxScore + minScore) / 2, minScore].map((score) =>
    Number(
      (
        SPARK_PAD_TOP +
        ((maxScore - score) / span) * plotHeight
      ).toFixed(1),
    ),
  );

  return { coords: coordsWithBands, linePath, areaPath, guideYs };
}

function LibraryPreviewPanel({
  item,
  isUnlinking = false,
  onOpen,
  onPlayNext,
  onOpenFolder,
  onLink,
  onUnlink,
  onDelete,
  onRemove,
}) {
  const { t, i18n } = useTranslation();
  const titleLanguage = useTitleLanguage();
  const gradientId = useId();
  const [hoveredPoint, setHoveredPoint] = useState(null);
  const [coverFailed, setCoverFailed] = useState(false);
  const [bannerFailed, setBannerFailed] = useState(false);
  const recentListRef = useRef(null);
  const [hasMoreRecentBelow, setHasMoreRecentBelow] = useState(false);

  const preview = useMemo(
    () => buildLibraryPreviewModel(item, { titleLanguage, locale: i18n.language }),
    [item, titleLanguage, i18n.language],
  );

  useEffect(() => {
    setHoveredPoint(null);
    setCoverFailed(false);
    setBannerFailed(false);
  }, [item?.malId, preview?.coverSrc, preview?.bannerSrc]);

  useEffect(() => {
    if (recentListRef.current) {
      recentListRef.current.scrollTop = 0;
    }
  }, [item?.malId]);

  useEffect(() => {
    const el = recentListRef.current;
    if (!el || preview?.isUntouched) {
      setHasMoreRecentBelow(false);
      return undefined;
    }

    const updateFade = () => {
      setHasMoreRecentBelow(el.scrollHeight - el.clientHeight - el.scrollTop > 4);
    };

    updateFade();
    el.addEventListener('scroll', updateFade, { passive: true });
    let observer = null;
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(updateFade);
      observer.observe(el);
    }

    return () => {
      el.removeEventListener('scroll', updateFade);
      observer?.disconnect();
    };
  }, [item?.malId, preview?.recentWatched?.length, preview?.isUntouched]);

  const sparkline = useMemo(
    () => (preview?.hasSparkline ? buildSparklineGeometry(preview.ratingPoints) : null),
    [preview?.hasSparkline, preview?.ratingPoints],
  );

  if (!item || !preview) return null;

  const {
    computedStatus,
    libraryStatus,
    fileCount = 0,
    isMissing = false,
    nextEpisode,
    nextEpisodeFile,
    canOpenFolder = false,
  } = item;

  const effectiveNextEp = Number.isFinite(nextEpisode)
    ? nextEpisode
    : preview.progress.watchedCount + 1;
  const canPlayNext = Boolean(nextEpisodeFile && onPlayNext);
  const canDelete = libraryStatus === 'LINKED' && fileCount > 0 && !isMissing;
  const canOpenLinkedFolder = Boolean(canOpenFolder && onOpenFolder && !isMissing);

  const metaParts = [
    preview.typeLabel,
    preview.year ? String(preview.year) : null,
    preview.communityScore
      ? t('pages.libraryPreview.anilistScoreShort', { score: preview.communityScore.toFixed(1) })
      : null,
  ].filter(Boolean);

  const filesText = isMissing
    ? t('pages.libraryPreview.missingFolder')
    : fileCount > 0
      ? t('pages.libraryCard.fileShort', { count: fileCount })
      : t('pages.libraryPreview.noFiles');

  const formattedWatchTime = preview.watchTime
    ? preview.watchTime.hours > 0
      ? t('pages.libraryPreview.watchTimeHoursMinutes', {
          hours: preview.watchTime.hours,
          minutes: preview.watchTime.minutes,
        })
      : t('pages.libraryPreview.watchTimeMinutes', { minutes: preview.watchTime.minutes })
    : '—';

  const progressAria =
    preview.progress.totalEpisodes > 0
      ? t('pages.libraryCard.progressAria', {
          watched: preview.progress.watchedCount,
          total: preview.progress.totalEpisodes,
        })
      : t('pages.libraryCard.progressUnknownAria', {
          watched: preview.progress.watchedCount,
        });

  const activePoint = hoveredPoint || preview.peakRating;
  const bestSummaryText = preview.peakRating
    ? t('pages.libraryPreview.bestLabel', {
        ep: preview.peakRating.episode,
        score: preview.peakRating.score.toFixed(1),
      })
    : '';
  const hoveredReadoutText = hoveredPoint
    ? t('pages.libraryPreview.pointReadout', {
        ep: hoveredPoint.episode,
        score: hoveredPoint.score.toFixed(1),
      })
    : '';
  const sparkAriaReadout = hoveredReadoutText || bestSummaryText;
  const pillWidth = hoveredPoint
    ? Math.max(78, Math.round(hoveredReadoutText.length * 6.4 + 16))
    : 0;
  const pillHeight = 18;
  const pillY = 1;
  const pillX = hoveredPoint
    ? Number(
        Math.max(2, Math.min(SPARK_WIDTH - pillWidth - 2, hoveredPoint.x - pillWidth / 2)).toFixed(
          1,
        ),
      )
    : 0;
  const pillCenterX = hoveredPoint ? Number((pillX + pillWidth / 2).toFixed(1)) : 0;

  const showBanner = Boolean(preview.bannerSrc && !bannerFailed);
  const showCover = Boolean(preview.coverSrc && !coverFailed);
  const isDenseSparkline = preview.ratingPoints.length > 18;

  const actionDock = (
    <div className={styles.actionDock}>
      {canPlayNext ? (
        <>
          <button
            type="button"
            className={styles.primaryPlayBtn}
            onClick={() => onPlayNext?.()}
          >
            <PlayIcon size={13} />
            <span>{t('pages.libraryPreview.playEpisode', { ep: effectiveNextEp })}</span>
          </button>
          <button
            type="button"
            className={styles.secondaryOpenBtn}
            onClick={() => onOpen?.()}
          >
            {t('pages.libraryPreview.viewDetails')}
          </button>
        </>
      ) : (
        <button
          type="button"
          className={styles.primaryOpenBtn}
          onClick={() => onOpen?.()}
        >
          {t('pages.libraryPreview.viewDetails')}
        </button>
      )}

      <div className={styles.utilityActions}>
        {canOpenLinkedFolder && (
          <button
            type="button"
            className={styles.iconBtn}
            onClick={() => onOpenFolder?.()}
            aria-label={t('pages.libraryCard.openFolderAria')}
            data-tooltip={t('pages.libraryCard.openFolderTooltip')}
          >
            <FolderIcon size={14} />
          </button>
        )}

        {libraryStatus === 'LINKED' ? (
          onUnlink && (
            <button
              type="button"
              className={styles.iconBtn}
              onClick={() => onUnlink?.()}
              disabled={isUnlinking}
              aria-label={t('pages.libraryCard.unlinkAria')}
              data-tooltip={t('pages.libraryCard.unlinkTooltip')}
            >
              <UnlinkIcon size={14} />
            </button>
          )
        ) : onLink ? (
          <button
            type="button"
            className={styles.iconBtn}
            onClick={() => onLink?.()}
            aria-label={t('pages.libraryCard.linkAria')}
            data-tooltip={t('pages.libraryCard.linkTooltip')}
          >
            <LinkIcon size={14} />
          </button>
        ) : null}

        {canDelete && onDelete && (
          <button
            type="button"
            className={[styles.iconBtn, styles.dangerIconBtn].join(' ')}
            onClick={() => onDelete?.()}
            aria-label={t('pages.libraryCard.deleteFilesAria')}
            data-tooltip={t('pages.libraryCard.deleteFilesTooltip')}
          >
            <TrashIcon size={14} />
          </button>
        )}

        {onRemove && (
          <button
            type="button"
            className={[styles.iconBtn, styles.dangerIconBtn].join(' ')}
            onClick={() => onRemove?.()}
            aria-label={t('pages.libraryCard.removeFromListAria')}
            data-tooltip={t('pages.libraryCard.removeFromListTooltip')}
          >
            <CloseIcon size={14} />
          </button>
        )}
      </div>
    </div>
  );

  if (preview.isUntouched) {
    return (
      <section
        className={styles.panel}
        data-status={computedStatus}
        aria-label={t('pages.libraryPreview.panelAria')}
      >
        <div className={styles.posterShowcase}>
          {showBanner && (
            <img
              src={preview.bannerSrc}
              alt=""
              className={styles.showcaseBackdrop}
              draggable={false}
              onError={() => setBannerFailed(true)}
            />
          )}
          <div className={styles.showcaseScrim} aria-hidden="true" />

          <div className={styles.showcaseCoverFrame}>
            {showCover ? (
              <img
                src={preview.coverSrc}
                alt={preview.title}
                className={styles.coverImg}
                draggable={false}
                onError={() => setCoverFailed(true)}
              />
            ) : (
              <div className={styles.coverFallback}>{t('pages.libraryCard.noCover')}</div>
            )}
          </div>
        </div>

        <div className={styles.untouchedBody}>
          <div className={styles.untouchedHeader}>
            {metaParts.length > 0 && (
              <span className={styles.heroMetaLine}>{metaParts.join(' · ')}</span>
            )}
            <h2 className={styles.seriesTitle}>{preview.title}</h2>
          </div>

          <div className={styles.sectionCard}>
            <div className={styles.untouchedProgressRow}>
              <span className={styles.metricValue}>
                {preview.progress.progressText}
                {preview.progress.totalEpisodes > 0 && (
                  <span className={styles.metricSub}> ({preview.progress.percent}%)</span>
                )}
              </span>
              <span className={styles.fileStatusChip} data-missing={isMissing || undefined} data-has-files={fileCount > 0 && !isMissing || undefined}>
                {isMissing && <AlertCircleIcon size={12} />}
                <span>{filesText}</span>
              </span>
            </div>
            {preview.progress.totalEpisodes > 0 && (
              <progress
                className={styles.progressBar}
                value={Math.min(preview.progress.watchedCount, preview.progress.totalEpisodes)}
                max={preview.progress.totalEpisodes}
                data-status={computedStatus}
                aria-label={progressAria}
              />
            )}
          </div>
        </div>

        {actionDock}
      </section>
    );
  }

  return (
    <section
      className={styles.panel}
      data-status={computedStatus}
      aria-label={t('pages.libraryPreview.panelAria')}
    >
      <header className={styles.heroHeader}>
        {showBanner && (
          <img
            src={preview.bannerSrc}
            alt=""
            className={styles.heroBanner}
            draggable={false}
            onError={() => setBannerFailed(true)}
          />
        )}
        <div className={styles.heroScrim} aria-hidden="true" />

        <div className={styles.heroContent}>
          <div className={styles.heroCoverFrame}>
            {showCover ? (
              <img
                src={preview.coverSrc}
                alt={preview.title}
                className={styles.coverImg}
                draggable={false}
                onError={() => setCoverFailed(true)}
              />
            ) : (
              <div className={styles.coverFallback}>{t('pages.libraryCard.noCoverShort')}</div>
            )}
          </div>

          <div className={styles.heroText}>
            {metaParts.length > 0 && (
              <div className={styles.heroMetaRow}>
                <span className={styles.heroMetaLine}>{metaParts.join(' · ')}</span>
              </div>
            )}
            <h2 className={styles.seriesTitle}>{preview.title}</h2>
          </div>
        </div>
      </header>

      <div className={styles.metricsGrid}>
        <div className={styles.metricTile}>
          <span className={styles.metricLabel}>{t('pages.libraryPreview.yourScore')}</span>
          <div className={styles.metricBody}>
            <span className={styles.scoreValue} data-empty={!preview.effectiveUserScore || undefined}>
              {preview.effectiveUserScore ? (
                <>
                  <StarIcon size={16} fill="currentColor" />
                  <span>{preview.effectiveUserScore.toFixed(1)}</span>
                </>
              ) : (
                '—'
              )}
            </span>
          </div>
        </div>

        <div className={styles.metricTile}>
          <span className={styles.metricLabel}>{t('pages.libraryPreview.watchTime')}</span>
          <div className={styles.metricBody}>
            <span className={styles.timeValue} data-empty={!preview.watchTime || undefined}>
              {formattedWatchTime}
            </span>
          </div>
        </div>

        <div className={styles.metricTile}>
          <span className={styles.metricLabel}>{t('pages.libraryPreview.progress')}</span>
          <div className={styles.metricBody}>
            <span className={styles.progressValue}>{preview.progress.progressText}</span>
            {preview.progress.totalEpisodes > 0 && (
              <progress
                className={styles.progressBar}
                value={Math.min(preview.progress.watchedCount, preview.progress.totalEpisodes)}
                max={preview.progress.totalEpisodes}
                data-status={computedStatus}
                aria-label={progressAria}
              />
            )}
            <span className={styles.fileText} data-missing={isMissing || undefined}>
              {filesText}
            </span>
          </div>
        </div>
      </div>

      {(sparkline || preview.recentWatched.length > 0) && (
        <div className={styles.middleSection}>
          {sparkline && (
            <div className={[styles.sectionCard, styles.sparkCard].join(' ')}>
              <div className={styles.sectionHeader}>
                <span className={styles.sectionLabel}>{t('pages.libraryPreview.ratingCurve')}</span>
                {preview.peakRating && (
                  <span
                    className={styles.sparkBestSummary}
                    data-dimmed={Boolean(hoveredPoint) || undefined}
                  >
                    <span className={styles.sparkBestPrefix}>
                      {t('pages.libraryPreview.bestPrefix')}:
                    </span>{' '}
                    <span className={styles.sparkBestValue}>
                      {t('pages.libraryPreview.pointReadout', {
                        ep: preview.peakRating.episode,
                        score: preview.peakRating.score.toFixed(1),
                      })}
                    </span>
                  </span>
                )}
              </div>

              <svg
                viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`}
                className={styles.sparkSvg}
                role="img"
                tabIndex={0}
                aria-label={
                  sparkAriaReadout
                    ? `${t('pages.libraryPreview.ratingCurveAria')}: ${sparkAriaReadout}`
                    : t('pages.libraryPreview.ratingCurveAria')
                }
                onMouseLeave={() => setHoveredPoint(null)}
                onBlur={() => setHoveredPoint(null)}
                onKeyDown={(event) => {
                  const coords = sparkline.coords;
                  if (!coords?.length) return;
                  const currentIndex = activePoint
                    ? Math.max(
                        0,
                        coords.findIndex((point) => point.episode === activePoint.episode),
                      )
                    : 0;
                  if (event.key === 'ArrowRight') {
                    event.preventDefault();
                    setHoveredPoint(coords[Math.min(coords.length - 1, currentIndex + 1)]);
                  } else if (event.key === 'ArrowLeft') {
                    event.preventDefault();
                    setHoveredPoint(coords[Math.max(0, currentIndex - 1)]);
                  } else if (event.key === 'Home') {
                    event.preventDefault();
                    setHoveredPoint(coords[0]);
                  } else if (event.key === 'End') {
                    event.preventDefault();
                    setHoveredPoint(coords[coords.length - 1]);
                  } else if (event.key === 'Escape' && hoveredPoint) {
                    event.preventDefault();
                    setHoveredPoint(null);
                  }
                }}
              >
                <defs>
                  <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" className={styles.sparkStopTop} />
                    <stop offset="100%" className={styles.sparkStopBottom} />
                  </linearGradient>
                </defs>

                {sparkline.guideYs.map((gy) => (
                  <line
                    key={gy}
                    x1={SPARK_PAD_X}
                    y1={gy}
                    x2={SPARK_WIDTH - SPARK_PAD_X}
                    y2={gy}
                    className={styles.sparkGuide}
                  />
                ))}

                {hoveredPoint && (
                  <line
                    x1={hoveredPoint.x}
                    y1={pillY + pillHeight}
                    x2={hoveredPoint.x}
                    y2={SPARK_HEIGHT - 2}
                    className={styles.sparkCrosshair}
                    data-crosshair="true"
                  />
                )}

                <path d={sparkline.areaPath} fill={`url(#${gradientId})`} />
                <path d={sparkline.linePath} className={styles.sparkLine} />

                {sparkline.coords.map((point) => {
                  const isPeak = preview.peakRating?.episode === point.episode;
                  const isActive = activePoint?.episode === point.episode;
                  return (
                    <circle
                      key={point.episode}
                      cx={point.x}
                      cy={point.y}
                      r={isActive ? 5 : isPeak ? 4.2 : isDenseSparkline ? 2.4 : 3.2}
                      data-episode={point.episode}
                      className={styles.sparkDot}
                      data-peak={isPeak || undefined}
                      data-active={isActive || undefined}
                    />
                  );
                })}

                {hoveredPoint && (
                  <g
                    className={styles.sparkTooltip}
                    data-spark-tooltip="true"
                    aria-hidden="true"
                  >
                    <rect
                      x={pillX}
                      y={pillY}
                      width={pillWidth}
                      height={pillHeight}
                      rx={4}
                      className={styles.sparkTooltipBg}
                    />
                    <text
                      x={pillCenterX}
                      y={pillY + pillHeight / 2}
                      textAnchor="middle"
                      dominantBaseline="central"
                      className={styles.sparkTooltipText}
                    >
                      {hoveredReadoutText}
                    </text>
                  </g>
                )}

                {sparkline.coords.map((point) => (
                  <rect
                    key={`hit-${point.episode}`}
                    x={point.bandX}
                    y={0}
                    width={point.bandWidth}
                    height={SPARK_HEIGHT}
                    data-episode-hit={point.episode}
                    className={styles.sparkHitBand}
                    onMouseEnter={() => setHoveredPoint(point)}
                  />
                ))}
              </svg>
            </div>
          )}

          {preview.recentWatched.length > 0 && (
            <div className={[styles.sectionCard, styles.recentCard].join(' ')}>
              <div className={styles.sectionHeader}>
                <span className={styles.sectionLabel}>{t('pages.libraryPreview.recentWatched')}</span>
                <span className={styles.sectionCount}>{preview.recentWatched.length}</span>
              </div>
              <ul
                ref={recentListRef}
                className={styles.recentList}
                data-drag-scroll-region
                data-fade-bottom={hasMoreRecentBelow || undefined}
              >
                {preview.recentWatched.map((entry) => (
                  <li key={entry.episode} className={styles.recentRow}>
                    <span className={styles.recentEp}>
                      {t('pages.libraryPreview.episodeFull', {
                        ep: entry.episode,
                      })}
                    </span>
                    <span className={styles.recentDate}>{entry.dateLabel}</span>
                    <span className={styles.recentScore} data-empty={entry.score === null || undefined}>
                      {entry.score !== null ? (
                        <>
                          <StarIcon size={11} fill="currentColor" />
                          <span>{entry.score.toFixed(1)}</span>
                        </>
                      ) : (
                        t('pages.libraryPreview.unrated')
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {actionDock}
    </section>
  );
}

export default memo(LibraryPreviewPanel);
