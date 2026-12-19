import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useNavigate, useNavigationType, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import i18n from '../i18n';
import { useStore } from '../hooks/useStore';
import SearchLocal from '../components/anime/SearchLocal';
import { normalizeSearchText } from '../utils/searchText';
import {
  formatRelativeDate,
  formatCompletionRangeText,
  getLocalDayKey,
  isRelativeDate,
  formatTime24h,
} from '../utils/dateFormat';
import { calculateUserStatus } from '../utils/animeStatus';
import { getPreferredAnimeTitle } from '../utils/animeEntry';
import { useTitleLanguage } from '../hooks/useTitleLanguage';
import { getEpisodeRating, getEffectiveSeriesScore, getRatingCategoryId } from '../utils/ratings';
import TacticalTabs from '../components/ui/TacticalTabs';
import { ListIcon, BarChartIcon, ChevronDownIcon } from '../components/icons';
import styles from './History.module.css';

const HISTORY_TAB_META = [
  {
    id: 'days',
    labelKey: 'pages.history.tabDays',
    icon: <ListIcon size={16} />,
    panelId: 'panel-dias',
  },
  {
    id: 'months',
    labelKey: 'pages.history.tabMonths',
    icon: <BarChartIcon size={16} />,
    panelId: 'panel-meses',
  },
];

// Mantener acotado el primer commit evita que una biblioteca con miles de
// eventos bloquee la navegación. El resto se incorpora bajo demanda sin
// perder acceso al historial completo.
const HISTORY_PAGE_SIZE = 100;
const HISTORY_MONTH_PAGE_SIZE = 12;
const SESSION_GAP_MS = 2 * 60 * 60 * 1000;

function formatEpisodeList(episodesArr) {
  if (!Array.isArray(episodesArr) || episodesArr.length === 0) return '';
  const nums = Array.from(
    new Set(episodesArr.map((e) => Number(e?.episode)).filter(Number.isFinite)),
  ).sort((a, b) => a - b);
  if (nums.length === 0) return '';
  const ranges = [];
  let start = nums[0];
  let end = nums[0];
  for (let i = 1; i < nums.length; i++) {
    if (nums[i] === end + 1) {
      end = nums[i];
    } else {
      ranges.push(
        start === end ? `${start}` : start === end - 1 ? `${start}, ${end}` : `${start}-${end}`,
      );
      start = nums[i];
      end = nums[i];
    }
  }
  ranges.push(
    start === end ? `${start}` : start === end - 1 ? `${start}, ${end}` : `${start}-${end}`,
  );
  return ranges.join(', ');
}

/**
 * Agrupa episodios consecutivos del mismo anime vistos en una misma sesión
 * (contiguos en la línea de tiempo y con ≤ 2 h entre episodios seguidos),
 * o los deja sueltos si `groupConsecutive` está desactivado.
 */
function buildEpisodeCards(episodeEvents, completedAnimeIds, highestEpisode, groupConsecutive = true) {
  if (!groupConsecutive) {
    return episodeEvents
      .map((ep) => ({
        type: 'episode',
        animeId: ep.animeId,
        animeTitle: ep.animeTitle,
        coverImage: ep.coverImage,
        episode: ep.episode,
        date: ep.date,
        timestamp: ep.timestamp,
        timeText: formatTime24h(ep.date),
        rating: ep.rating,
        isLastEpisode:
          completedAnimeIds.has(ep.animeId) && highestEpisode[ep.animeId]?.episode === ep.episode,
      }))
      .sort((a, b) => b.timestamp - a.timestamp || b.episode - a.episode);
  }

  const chronological = [...episodeEvents].sort(
    (a, b) => a.timestamp - b.timestamp || a.episode - b.episode,
  );
  const sessions = [];

  chronological.forEach((ev) => {
    const currentSession = sessions[sessions.length - 1];
    const prevEv = currentSession ? currentSession[currentSession.length - 1] : null;
    if (
      currentSession &&
      prevEv &&
      ev.animeId === currentSession[0].animeId &&
      ev.timestamp - prevEv.timestamp <= SESSION_GAP_MS
    ) {
      currentSession.push(ev);
    } else {
      sessions.push([ev]);
    }
  });

  const result = [];

  sessions.forEach((eps) => {
    const firstByTime = eps[0];
    const lastByTime = eps[eps.length - 1];

    const startTime = formatTime24h(firstByTime.date);
    const endTime = formatTime24h(lastByTime.date);
    const timeText =
      startTime !== endTime && eps.length > 1 ? `${startTime} - ${endTime}` : startTime;

    const representative = lastByTime;
    const isCompletedAnime = completedAnimeIds.has(representative.animeId);
    const isHighestOnDay = eps.some(
      (ep) => highestEpisode[ep.animeId]?.episode === ep.episode,
    );
    const isLastEpisode = isCompletedAnime && isHighestOnDay;

    if (eps.length === 1) {
      const ep = eps[0];
      result.push({
        type: 'episode',
        animeId: ep.animeId,
        animeTitle: ep.animeTitle,
        coverImage: ep.coverImage,
        episode: ep.episode,
        date: ep.date,
        timestamp: ep.timestamp,
        timeText,
        rating: ep.rating,
        isLastEpisode,
      });
    } else {
      const epsByNumber = [...eps].sort((a, b) => a.episode - b.episode);
      const startEp = epsByNumber[0].episode;
      const endEp = epsByNumber[epsByNumber.length - 1].episode;
      const isSequential = epsByNumber.every(
        (ep, idx) => idx === 0 || ep.episode === epsByNumber[idx - 1].episode + 1,
      );

      const episodeRange = isSequential
        ? i18n.t('pages.history.epRangeSequential', { start: startEp, end: endEp })
        : i18n.t('pages.history.epRangeList', { list: formatEpisodeList(epsByNumber) });

      const episodeLabel = `${episodeRange} ${i18n.t('pages.history.epCountParen', { count: eps.length })}`;

      const episodes = [...eps]
        .sort((a, b) => b.timestamp - a.timestamp || b.episode - a.episode)
        .map((ep) => ({
          type: 'episode',
          animeId: ep.animeId,
          animeTitle: ep.animeTitle,
          episode: ep.episode,
          date: ep.date,
          timestamp: ep.timestamp,
          timeText: formatTime24h(ep.date),
          rating: ep.rating,
          isLastEpisode:
            isCompletedAnime && highestEpisode[ep.animeId]?.episode === ep.episode,
        }));

      result.push({
        type: 'binge',
        animeId: representative.animeId,
        animeTitle: representative.animeTitle,
        coverImage: representative.coverImage,
        startEp,
        endEp,
        episodeRange,
        episodeLabel,
        count: eps.length,
        date: representative.date,
        firstTimestamp: firstByTime.timestamp,
        timestamp: lastByTime.timestamp,
        timeText,
        rating: null,
        episodes,
        isLastEpisode,
      });
    }
  });

  return result.sort((a, b) => b.timestamp - a.timestamp);
}

function renderScoreCol(event, navigate, t) {
  const score = event.rating?.score ?? event.seriesScore;
  const isAverage = event.rating?.isAverage || event.type === 'completed' || event.type === 'dropped';

  const handleClick = (e) => {
    e.stopPropagation();
    if (event.type === 'episode') {
      navigate(`/anime/${event.animeId}/ratings?episode=${event.episode}`);
    } else {
      navigate(`/anime/${event.animeId}/ratings`);
    }
  };

  if (score == null) {
    if (event.type === 'episode') {
      return (
        <span className={styles.scoreCol}>
          <button
            type="button"
            className={styles.scoreEmptyPrompt}
            onClick={handleClick}
            aria-label={t('pages.history.rateEpisodeAria', { ep: event.episode })}
          >
            <span className={styles.scorePromptPlus}>+</span>
            <span className={styles.scorePromptStar}>★</span>
          </button>
        </span>
      );
    }

    return (
      <span className={styles.scoreCol}>
        <span className={styles.scorePlaceholder} aria-hidden="true">
          —
        </span>
      </span>
    );
  }

  const labelText = isAverage
    ? t('pages.history.avgRatingAria', { score: score.toFixed(1) })
    : t('pages.history.epRatingAria', { ep: event.episode, score: score.toFixed(1) });

  return (
    <span className={styles.scoreCol}>
      <button
        type="button"
        className={styles.scoreBadge}
        data-rating={getRatingCategoryId(score)}
        onClick={handleClick}
        aria-label={`${labelText} ${t(`pages.ratings.categories.${getRatingCategoryId(score)}`)}`.trim()}
      >
        <span className={styles.scoreBadgeStar}>★</span>
        <span className={styles.scoreBadgeValue}>{score.toFixed(1)}</span>
      </button>
    </span>
  );
}

function BingeCard({ event, onOpen, navigate, instant = false }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();

  return (
    <div
      className={styles.bingeGroup}
      data-expanded={expanded ? 'true' : 'false'}
      data-completed={event.isLastEpisode ? 'true' : undefined}
    >
      <div
        className={`${styles.episodeCard} ${styles.bingeHeader} ${event.isLastEpisode ? styles.completedEpisode : ''}`}
        data-instant={instant || undefined}
      >
        <button
          type="button"
          className={styles.bingePosterButton}
          onClick={onOpen}
          aria-label={t('pages.history.openSeriesAria', { title: event.animeTitle })}
        >
          <img
            src={event.coverImage}
            alt=""
            className={styles.poster}
            loading="lazy"
            draggable={false}
          />
        </button>
        {event.isLastEpisode && <span className={styles.completedBg}>{t('pages.history.completedBg')}</span>}
        <span className={styles.episodeDetails}>
          <button
            type="button"
            className={`${styles.episodeTitle} ${styles.bingeTitleButton}`}
            onClick={onOpen}
          >
            {event.animeTitle}
          </button>
          <span className={styles.episodeMeta}>
            <span>{event.episodeRange || t('pages.history.epRangeSequential', { start: event.startEp, end: event.endEp })}</span>{' '}
            <span className={styles.bingeCountInline}>{t('pages.history.epCountParen', { count: event.count })}</span>
            {event.isLastEpisode && <span className={styles.completedMark} />}
          </span>
        </span>
        <div className={styles.cardRightCol}>
          <time className={styles.episodeTime}>{event.timeText || formatTime24h(event.date)}</time>
          <span className={styles.scoreCol}>
            <button
              type="button"
              className={styles.bingeToggleButton}
              aria-expanded={expanded}
              aria-controls={panelId}
              aria-label={t(
                expanded ? 'pages.history.collapseGroupAria' : 'pages.history.expandGroupAria',
                { title: event.animeTitle },
              )}
              onClick={() => setExpanded((prev) => !prev)}
            >
              <ChevronDownIcon size={16} strokeWidth={2.5} className={styles.bingeChevron} />
            </button>
          </span>
        </div>
      </div>
      {expanded && (
        <div id={panelId} className={styles.bingePanel}>
          <ul
            className={styles.bingeEpisodeList}
            aria-label={t('pages.history.sessionEpisodesAria', { title: event.animeTitle })}
          >
            {event.episodes.map((ep) => (
              <li key={`${ep.animeId}-${ep.timestamp}-${ep.episode}`} className={styles.bingeEpisodeRow}>
                <span className={styles.bingeEpisodeLabel}>
                  <span>{t('pages.history.episodeN', { ep: ep.episode })}</span>
                  {ep.isLastEpisode && <span className={styles.completedMark} />}
                </span>
                <div className={styles.cardRightCol}>
                  <time className={styles.bingeEpisodeTime}>{ep.timeText}</time>
                  {renderScoreCol(ep, navigate, t)}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function EpisodeCard({ event, onOpen, navigate, instant = false }) {
  const { t } = useTranslation();
  return (
    <div
      className={`${styles.episodeCard} ${event.isLastEpisode ? styles.completedEpisode : ''}`}
      data-instant={instant || undefined}
      onClick={onOpen}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.target.closest('button, a, input, select, textarea')) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen();
        }
      }}
    >
      <span className={styles.posterFrame}>
        <img
          src={event.coverImage}
          alt=""
          className={styles.poster}
          loading="lazy"
          draggable={false}
        />
      </span>
      {event.isLastEpisode && <span className={styles.completedBg}>{t('pages.history.completedBg')}</span>}
      <span className={styles.episodeDetails}>
        <span className={styles.episodeTitle}>{event.animeTitle}</span>
        <span className={styles.episodeMeta}>
          {t('pages.history.episodeN', { ep: event.episode })}
          {event.isLastEpisode && <span className={styles.completedMark} />}
        </span>
      </span>
      <div className={styles.cardRightCol}>
        <time className={styles.episodeTime}>{event.timeText || formatTime24h(event.date)}</time>
        {renderScoreCol(event, navigate, t)}
      </div>
    </div>
  );
}

function CompletedSeriesCard({ event, onOpen, navigate, instant = false }) {
  const { t } = useTranslation();
  const rangeText = formatCompletionRangeText(event.startedAt, event.completedAt);

  return (
    <div
      className={`${styles.episodeCard} ${styles.completedSeriesCard}`}
      data-instant={instant || undefined}
      onClick={onOpen}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.target.closest('button, a, input, select, textarea')) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen();
        }
      }}
    >
      <span className={styles.posterFrame}>
        <img
          src={event.coverImage}
          alt=""
          className={styles.poster}
          loading="lazy"
          draggable={false}
        />
      </span>
      <span className={styles.completedSeriesBg}>{t('pages.history.completedSeriesBg')}</span>
      <span className={styles.episodeDetails}>
        <span className={styles.episodeTitle}>{event.animeTitle}</span>
        <span className={styles.completedSeriesMeta}>
          {event.totalEpisodes > 0 && (
            <span className={styles.completedSeriesEpCount}>{t('pages.history.totalEpCount', { count: event.totalEpisodes })}</span>
          )}
          <span className={styles.completedMark} />
        </span>
      </span>
      <div className={styles.cardRightCol}>
        <span className={styles.completedSeriesRange}>{rangeText}</span>
        {renderScoreCol(event, navigate, t)}
      </div>
    </div>
  );
}

function DroppedSeriesCard({ event, onOpen, navigate, instant = false }) {
  const { t } = useTranslation();

  return (
    <div
      className={`${styles.episodeCard} ${styles.droppedSeriesCard}`}
      data-instant={instant || undefined}
    >
      <button
        type="button"
        className={styles.cardOpenOverlay}
        onClick={onOpen}
        aria-label={t('pages.history.openSeriesAria', { title: event.animeTitle })}
      />
      <span className={styles.posterFrame}>
        <img
          src={event.coverImage}
          alt=""
          className={styles.poster}
          loading="lazy"
          draggable={false}
        />
      </span>
      <span className={styles.droppedBg}>{t('pages.history.droppedBg')}</span>
      <span className={styles.episodeDetails}>
        <span className={styles.episodeTitle}>{event.animeTitle}</span>
        <span className={styles.droppedMeta}>
          <span className={styles.droppedEpisode}>
            {event.episode != null
              ? t('pages.history.episodeN', { ep: event.episode })
              : t('pages.history.droppedNoEpisodes')}
          </span>
          <span className={styles.droppedMark} aria-hidden="true" />
        </span>
      </span>
      <div className={styles.cardRightCol}>
        <time className={styles.episodeTime}>{formatTime24h(event.date)}</time>
        {renderScoreCol(event, navigate, t)}
      </div>
    </div>
  );
}

function DaySection({ date, events, onOpen, navigate, instant = false, groupConsecutive = true }) {
  const { t, i18n: activeI18n } = useTranslation();
  const dateLocale = activeI18n.language?.startsWith('en') ? 'en-US' : 'es';
  const completedEvents = events.filter((event) => event.type === 'completed');
  const completedAnimeIds = new Set(completedEvents.map((event) => event.animeId));
  const highestEpisode = {};

  events.forEach((event) => {
    if (
      event.type === 'episode' &&
      (!highestEpisode[event.animeId] || event.episode > highestEpisode[event.animeId].episode)
    ) {
      highestEpisode[event.animeId] = event;
    }
  });

  // El label relativo ("HOY"/"AYER"/"HACE N DIAS") se complementa con la
  // fecha completa; para fechas de 7 días o más formatRelativeDate ya
  // devuelve la fecha absoluta, así que el badge solo agrega el día de
  // la semana para no duplicar la fecha.
  const relativeLabel = formatRelativeDate(date);
  const isRelative = isRelativeDate(date);
  const dayDateOptions = isRelative
    ? { weekday: 'long', day: 'numeric', month: 'short' }
    : { weekday: 'long' };

  // Tarjetas de serie completada para animes con startedAt (rango) o cuyo único evento del día es la finalización
  const completedSeriesCards = completedEvents.filter((event) => {
    const hasEpisodesOnThisDay = events.some(
      (e) => e.type === 'episode' && e.animeId === event.animeId,
    );
    return event.startedAt || !hasEpisodesOnThisDay;
  });
  const completedSeriesAnimeIds = new Set(completedSeriesCards.map((e) => e.animeId));

  const episodeCards = (() => {
    const rawEpisodes = events
      .filter((event) => event.type === 'episode')
      .filter((event) => !completedSeriesAnimeIds.has(event.animeId));
    return buildEpisodeCards(rawEpisodes, completedAnimeIds, highestEpisode, groupConsecutive);
  })();

  const droppedCards = events.filter((event) => event.type === 'dropped');
  const timelineCards = [...episodeCards, ...droppedCards].sort((a, b) => {
    if (b.timestamp !== a.timestamp) return b.timestamp - a.timestamp;
    if (a.type === 'dropped' && b.type !== 'dropped') return -1;
    if (b.type === 'dropped' && a.type !== 'dropped') return 1;
    return 0;
  });

  const totalEpisodeCount = episodeCards.reduce(
    (sum, card) => sum + (card.type === 'binge' ? card.count : 1),
    0,
  );

  const totalItems = totalEpisodeCount + completedSeriesCards.length + droppedCards.length;
  if (totalItems === 0) return null;

  const countSegments = [];
  if (totalEpisodeCount > 0) {
    countSegments.push(
      <span key="eps">
        <strong>{totalEpisodeCount}</strong>{' '}
        {t('pages.history.epWord', { count: totalEpisodeCount })}
      </span>,
    );
  }
  if (completedSeriesCards.length > 0) {
    countSegments.push(
      <span key="completed">
        <strong>{completedSeriesCards.length}</strong>{' '}
        {t('pages.history.seriesWord', { count: completedSeriesCards.length })}
      </span>,
    );
  }
  if (droppedCards.length > 0) {
    countSegments.push(
      <span key="dropped" className={styles.dayCountDropped}>
        <strong>{droppedCards.length}</strong>{' '}
        {t('pages.history.droppedWord', { count: droppedCards.length })}
      </span>,
    );
  }

  return (
    <section className={styles.daySection}>
      <header className={styles.dayHeader}>
        <div className={styles.dayIdentity}>
          <span className={styles.dayRelative}>{relativeLabel}</span>
          <span className={styles.dayDate}>{date.toLocaleDateString(dateLocale, dayDateOptions)}</span>
        </div>
        <span className={styles.dayCount}>
          {countSegments.map((segment, idx) => (
            <Fragment key={segment.key}>
              {idx > 0 && ' · '}
              {segment}
            </Fragment>
          ))}
        </span>
      </header>
      <div className={styles.episodeList}>
        {completedSeriesCards.map((event) => (
          <CompletedSeriesCard
            key={`completed-${event.animeId}`}
            event={event}
            onOpen={() => onOpen(event.animeId)}
            navigate={navigate}
            instant={instant}
          />
        ))}
        {timelineCards.map((card, idx) =>
          card.type === 'dropped' ? (
            <DroppedSeriesCard
              key={`dropped-${card.animeId}-${card.timestamp}-${idx}`}
              event={card}
              onOpen={() => onOpen(card.animeId)}
              navigate={navigate}
              instant={instant}
            />
          ) : card.type === 'binge' ? (
            <BingeCard
              key={`binge-${card.animeId}-${card.firstTimestamp}-${card.startEp}`}
              event={card}
              onOpen={() => onOpen(card.animeId)}
              navigate={navigate}
              instant={instant}
            />
          ) : (
            <EpisodeCard
              key={`${card.animeId}-${card.timestamp}-${card.episode}`}
              event={card}
              onOpen={() => onOpen(card.animeId)}
              navigate={navigate}
              instant={instant}
            />
          ),
        )}
      </div>
    </section>
  );
}

function groupEpisodesByDay(episodes) {
  // Autocontenida: ordena por timestamp ascendente sin depender del
  // llamador, para que los días siempre se devuelvan descendentes
  // (más reciente arriba), como una línea de tiempo.
  const sorted = [...episodes].sort((a, b) => a.timestamp - b.timestamp);
  const groups = new Map();
  sorted.forEach((episode) => {
    const key = getLocalDayKey(episode.date);
    if (!groups.has(key)) groups.set(key, { date: episode.date, episodes: [] });
    groups.get(key).episodes.push(episode);
  });
  // El Map preserva el orden de inserción (ascendente por día) y el
  // reverse lo invierte. Dentro de cada grupo, los episodios conservan
  // su orden ascendente ("Ep. 1, 2, 3").
  return [...groups.values()].reverse();
}

function MonthSection({ monthData, onOpen, instant = false }) {
  const { t, i18n: activeI18n } = useTranslation();
  const dateLocale = activeI18n.language?.startsWith('en') ? 'en-US' : 'es';
  const monthNames = t('dates.monthsUpper', { returnObjects: true });
  const { key, year, month, episodeCount, completedCount, droppedCount, events } = monthData;
  const [tooltip, setTooltip] = useState(null);
  const posters = useMemo(() => {
    const eventsByAnime = new Map();

    events.forEach((event) => {
      if (!eventsByAnime.has(event.animeId)) {
        eventsByAnime.set(event.animeId, {
          anyEvent: event,
          episodes: [],
          completedEvent: null,
          droppedEvents: [],
        });
      }

      const animeEvents = eventsByAnime.get(event.animeId);
      if (event.type === 'episode') animeEvents.episodes.push(event);
      if (event.type === 'completed' && !animeEvents.completedEvent)
        animeEvents.completedEvent = event;
      if (event.type === 'dropped') animeEvents.droppedEvents.push(event);
    });

    return [...eventsByAnime.entries()]
      .map(([animeId, animeEvents]) => {
        const { anyEvent, episodes, completedEvent, droppedEvents } = animeEvents;
        const sortedEpisodes = episodes.sort((first, second) => first.timestamp - second.timestamp);
        const sortedDrops = [...droppedEvents].sort((first, second) => second.timestamp - first.timestamp);
        const latestDrop = sortedDrops[0] || null;
        const latestEpisodeTs =
          sortedEpisodes.length > 0 ? sortedEpisodes[sortedEpisodes.length - 1].timestamp : -1;
        return {
          id: animeId,
          src: anyEvent?.coverImage,
          title: anyEvent?.animeTitle,
          completed: Boolean(completedEvent),
          dropped: Boolean(latestDrop) && !completedEvent && latestDrop.timestamp >= latestEpisodeTs,
          startedAt: completedEvent?.startedAt,
          completedAt: completedEvent?.completedAt,
          totalEpisodes: completedEvent?.totalEpisodes || anyEvent?.totalEpisodes || 0,
          episodes: sortedEpisodes,
          episodeGroups: groupEpisodesByDay(sortedEpisodes),
          droppedEvents: sortedDrops,
        };
      })
      .filter((poster) => poster.src);
  }, [events]);

  return (
    <section key={key} className={styles.monthSection}>
      <span className={styles.monthNumber} aria-hidden="true">
        {String(month + 1).padStart(2, '0')}
      </span>
      <header className={styles.monthHeader}>
        <div>
          <h2 className={styles.monthName}>{monthNames[month]}</h2>
          <span className={styles.monthYear}>{year}</span>
        </div>
        <div className={styles.monthNumbers}>
          {episodeCount > 0 && (
            <span>
              <strong>{episodeCount}</strong> {t('pages.history.monthEpCount')}
            </span>
          )}
          {completedCount > 0 && (
            <span className={styles.completedNumber}>
              <strong>{completedCount}</strong> {t('pages.history.monthCompletedCount')}
            </span>
          )}
          {droppedCount > 0 && (
            <span className={styles.droppedNumber}>
              <strong>{droppedCount}</strong> {t('pages.history.monthDroppedCount', { count: droppedCount })}
            </span>
          )}
        </div>
      </header>
      <div className={styles.monthPosters}>
        {posters.map((poster) => {
          // Namespace único por sección de mes: el mismo anime puede
          // aparecer en varios meses, y un id duplicado haría que
          // aria-describedby resuelva al tooltip equivocado.
          const tooltipId = `tooltip-${monthData.key}-${poster.id}`;
          const posterClassName = [
            styles.monthPosterButton,
            poster.completed ? styles.monthPosterCompleted : '',
            poster.dropped ? styles.monthPosterDropped : '',
            tooltip?.id === poster.id
              ? `${tooltip.placement === 'top' ? styles.tooltipTop : styles.tooltipBottom}${
                  tooltip.horizontal === 'left' ? ` ${styles.tooltipLeft}` : ''
                }`
              : styles.tooltipClosed,
          ].join(' ');
          return (
            <button
              key={poster.id}
              className={posterClassName}
              data-instant={instant || undefined}
              onClick={() => onOpen(poster.id)}
              onMouseEnter={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setTooltip({
                  id: poster.id,
                  placement: window.innerHeight - rect.bottom < 260 ? 'top' : 'bottom',
                  horizontal: rect.left + 288 > window.innerWidth ? 'left' : 'center',
                });
              }}
              onMouseLeave={() => setTooltip(null)}
              onFocus={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setTooltip({
                  id: poster.id,
                  placement: window.innerHeight - rect.bottom < 260 ? 'top' : 'bottom',
                  horizontal: rect.left + 288 > window.innerWidth ? 'left' : 'center',
                });
              }}
              onBlur={() => setTooltip(null)}
              type="button"
              aria-label={t('pages.history.openPosterAria', { title: poster.title })}
              aria-describedby={tooltipId}
            >
              <img
                src={poster.src}
                alt=""
                className={styles.monthPoster}
                loading="lazy"
                draggable={false}
              />
              {poster.completed ? (
                <span className={styles.monthCompleteBadge}>✓</span>
              ) : poster.dropped ? (
                <span className={styles.monthDroppedBadge} aria-hidden="true">×</span>
              ) : null}
              <span id={tooltipId} className={styles.monthTooltip} role="tooltip">
                <strong>{poster.title}</strong>
                {poster.completed ? (
                  <span className={styles.tooltipSummary}>
                    {formatCompletionRangeText(poster.startedAt, poster.completedAt)}
                  </span>
                ) : poster.dropped ? (
                  <span className={styles.tooltipSummary}>
                    {t('pages.history.tooltipDroppedRow')}
                  </span>
                ) : (
                  <span className={styles.tooltipSummary}>
                    {t('pages.history.tooltipWatchedEps', { count: poster.episodes.length })}
                  </span>
                )}

                <span className={styles.tooltipEpisodes}>
                  {poster.episodeGroups.map((group) => (
                    <span key={getLocalDayKey(group.date)} className={styles.tooltipEpisodeRow}>
                      <b>Ep. {formatEpisodeList(group.episodes)}</b>
                      <em>
                        {group.date.toLocaleDateString(dateLocale, { day: 'numeric', month: 'short' })}
                      </em>
                    </span>
                  ))}
                  {poster.droppedEvents.map((drop, idx) => (
                    <span
                      key={`drop-${drop.timestamp}-${idx}`}
                      className={`${styles.tooltipEpisodeRow} ${styles.tooltipDroppedRow}`}
                    >
                      <b>
                        {drop.episode != null
                          ? t('pages.history.tooltipDroppedRowEp', { ep: drop.episode })
                          : t('pages.history.droppedNoEpisodes')}
                      </b>
                      <em>
                        {drop.date.toLocaleDateString(dateLocale, { day: 'numeric', month: 'short' })}
                      </em>
                    </span>
                  ))}
                  {poster.episodeGroups.length === 0 && poster.droppedEvents.length === 0 && (
                    <span className={styles.tooltipEpisodeRow}>
                      <b>{t('pages.history.tooltipMarkedWatched')}</b>
                      <em>{poster.totalEpisodes > 0 ? t('pages.history.tooltipEpCountShort', { count: poster.totalEpisodes }) : '—'}</em>
                    </span>
                  )}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

function History() {
  const { t } = useTranslation();
  const titleLanguage = useTitleLanguage();
  const { data } = useStore();
  const groupHistoryEpisodes = data.settings?.groupHistoryEpisodes !== false;
  const navigate = useNavigate();
  const navType = useNavigationType();
  const isPop = navType === 'POP';
  const [view, setView] = useState('days');
  const [visibleEventCount, setVisibleEventCount] = useState(HISTORY_PAGE_SIZE);
  const [visibleMonthCount, setVisibleMonthCount] = useState(HISTORY_MONTH_PAGE_SIZE);
  const [searchParams, setSearchParams] = useSearchParams();
  const query = searchParams.get('q') || '';
  const searchInputRef = useRef(null);

  const historyTabs = useMemo(
    () => HISTORY_TAB_META.map((tab) => ({ ...tab, label: t(tab.labelKey) })),
    [t],
  );
  const historyTitle = t('pages.history.title');

  const historyData = useMemo(() => {
    const events = [];

    Object.values(data.myAnimes || {}).forEach((anime) => {
      const total = Number(anime.totalEpisodes || anime.episodes || 0);
      const watchedCount = Array.isArray(anime.watchedEpisodes) ? anime.watchedEpisodes.length : 0;
      // Misma regla que el resto de la app: cobertura real 1..N (o 0..N-1), no el último episodio.
      const isCompleted = calculateUserStatus(anime) === 'COMPLETED';

      const history = Array.isArray(anime.watchHistory) ? anime.watchHistory : [];
      // Se normaliza una sola vez por serie: el filtro solo compara cadenas ya
      // normalizadas en cada pulsacion del buscador.
      const displayTitle = getPreferredAnimeTitle(anime, titleLanguage, '');
      const searchText = normalizeSearchText(
        [anime.title, anime.title_english, anime.title_romaji].filter(Boolean).join(' '),
      );

      if (isCompleted) {
        // Bulk real: TODOS los episodios marcados con el EXACTO mismo timestamp
        // (markAllAnimeEpisodesWatched). Si los timestamps difieren aunque sea 1ms,
        // es porque el usuario clickeó manualmente (maratón, episodio suelto, etc.)
        // y deben mostrarse como eventos individuales.
        const allSameTimestamp =
          history.length > 1 && history.every((entry) => entry.watchedAt === history[0].watchedAt);

        // Deduplicar history por episodio (mismo episodio puede aparecer
        // múltiples veces si el usuario toggled visto/no visto)
        const seenEpisodes = new Set();
        const dedupedHistory = history.filter((entry) => {
          if (seenEpisodes.has(entry.episode)) return false;
          seenEpisodes.add(entry.episode);
          return true;
        });

        const latestEntry =
          dedupedHistory.length > 0
            ? dedupedHistory.reduce(
                (latest, current) =>
                  new Date(current.watchedAt) > new Date(latest.watchedAt) ? current : latest,
                dedupedHistory[0],
              )
            : null;

        let completionIso =
          anime.completedAt ||
          latestEntry?.watchedAt ||
          anime.lastUpdated ||
          new Date().toISOString();
        if (
          latestEntry?.watchedAt &&
          new Date(completionIso).getTime() < new Date(latestEntry.watchedAt).getTime()
        ) {
          completionIso = latestEntry.watchedAt;
        }

        if (allSameTimestamp) {
          events.push({
            type: 'completed',
            animeId: anime.malId,
            animeTitle: displayTitle,
            searchText,
            coverImage: anime.coverImage,
            startedAt: anime.startedAt || null,
            completedAt: completionIso,
            totalEpisodes: total || watchedCount,
            seriesScore: getEffectiveSeriesScore(anime),
            date: new Date(completionIso),
            timestamp: new Date(completionIso).getTime(),
          });
        } else {
          dedupedHistory.forEach((entry) => {
            events.push({
              type: 'episode',
              animeId: anime.malId,
              animeTitle: displayTitle,
              searchText,
              coverImage: anime.coverImage,
              episode: entry.episode,
              rating: getEpisodeRating(anime, entry.episode),
              date: new Date(entry.watchedAt),
              timestamp: new Date(entry.watchedAt).getTime(),
            });
          });

          events.push({
            type: 'completed',
            animeId: anime.malId,
            animeTitle: displayTitle,
            searchText,
            coverImage: anime.coverImage,
            startedAt: anime.startedAt || null,
            completedAt: completionIso,
            totalEpisodes: total || watchedCount,
            seriesScore: getEffectiveSeriesScore(anime),
            date: new Date(completionIso),
            timestamp: new Date(completionIso).getTime(),
          });
        }
      } else {
        const seenEpisodes = new Set();
        history.forEach((entry) => {
          if (seenEpisodes.has(entry.episode)) return;
          seenEpisodes.add(entry.episode);
          events.push({
            type: 'episode',
            animeId: anime.malId,
            animeTitle: displayTitle,
            searchText,
            coverImage: anime.coverImage,
            episode: entry.episode,
            rating: getEpisodeRating(anime, entry.episode),
            date: new Date(entry.watchedAt),
            timestamp: new Date(entry.watchedAt).getTime(),
          });
        });
      }

      const dropHistory = Array.isArray(anime.dropHistory) ? anime.dropHistory : [];
      dropHistory.forEach((entry) => {
        if (!entry?.droppedAt) return;
        const dropDate = new Date(entry.droppedAt);
        const dropTs = dropDate.getTime();
        if (!Number.isFinite(dropTs)) return;
        const epNum =
          entry.episode === null || entry.episode === undefined ? null : Number(entry.episode);
        events.push({
          type: 'dropped',
          animeId: anime.malId,
          animeTitle: displayTitle,
          searchText,
          coverImage: anime.coverImage,
          episode: Number.isFinite(epNum) && epNum >= 0 ? epNum : null,
          totalEpisodes: total,
          droppedAt: entry.droppedAt,
          seriesScore: getEffectiveSeriesScore(anime),
          date: dropDate,
          timestamp: dropTs,
        });
      });
    });

    return events.sort((first, second) => {
      if (second.timestamp !== first.timestamp) return second.timestamp - first.timestamp;
      if (first.type === 'dropped' && second.type !== 'dropped') return -1;
      if (second.type === 'dropped' && first.type !== 'dropped') return 1;
      return 0;
    });
  }, [data.myAnimes, titleLanguage]);

  // El filtro por título se aplica al historial completo, antes de paginar.
  const filteredHistoryData = useMemo(() => {
    const needle = normalizeSearchText(query);
    if (!needle) return historyData;
    return historyData.filter((event) => event.searchText.includes(needle));
  }, [historyData, query]);

  // Al cambiar el filtro se reinicia la paginación para no quedar en una
  // página vacía dentro del nuevo conjunto.
  useEffect(() => {
    setVisibleEventCount(HISTORY_PAGE_SIZE);
    setVisibleMonthCount(HISTORY_MONTH_PAGE_SIZE);
  }, [query]);

  const updateQuery = useCallback((next) => {
    const params = new URLSearchParams(searchParams);
    const value = String(next ?? '');
    if (value.trim()) params.set('q', value);
    else params.delete('q');
    setSearchParams(params, { replace: true });
  }, [searchParams, setSearchParams]);

  // Desde el estado vacio el boton desaparece: el foco vuelve al buscador.
  const clearQueryAndFocus = useCallback(() => {
    updateQuery('');
    searchInputRef.current?.focus();
  }, [updateQuery]);

  const visibleHistoryData = useMemo(
    () => filteredHistoryData.slice(0, visibleEventCount),
    [filteredHistoryData, visibleEventCount],
  );

  const groupedByDay = useMemo(() => {
    const groups = {};
    visibleHistoryData.forEach((event) => {
      const key = getLocalDayKey(event.date);
      if (!groups[key]) groups[key] = { date: event.date, events: [] };
      groups[key].events.push(event);
    });
    return Object.entries(groups)
      .sort(([first], [second]) => second.localeCompare(first))
      .map(([key, value]) => ({ key, ...value }));
  }, [visibleHistoryData]);

  const groupedByMonth = useMemo(() => {
    if (view !== 'months') return [];

    const groups = {};
    filteredHistoryData.forEach((event) => {
      const key = `${event.date.getFullYear()}-${String(event.date.getMonth() + 1).padStart(2, '0')}`;
      if (!groups[key]) {
        groups[key] = {
          year: event.date.getFullYear(),
          month: event.date.getMonth(),
          events: [],
          episodeCount: 0,
          completedCount: 0,
          droppedCount: 0,
        };
      }
      groups[key].events.push(event);
      if (event.type === 'episode') groups[key].episodeCount += 1;
      if (event.type === 'completed') groups[key].completedCount += 1;
      if (event.type === 'dropped') groups[key].droppedCount += 1;
    });
    return Object.entries(groups)
      .sort(([first], [second]) => second.localeCompare(first))
      .map(([key, value]) => ({ key, ...value }));
  }, [view, filteredHistoryData]);

  const visibleGroupedByMonth = useMemo(
    () => groupedByMonth.slice(0, visibleMonthCount),
    [groupedByMonth, visibleMonthCount],
  );

  const historyStats = useMemo(() => {
    const activeDays = new Set(filteredHistoryData.map((event) => getLocalDayKey(event.date))).size;

    return {
      totalEntries: filteredHistoryData.length,
      activeDays,
    };
  }, [filteredHistoryData]);

  const openAnime = (animeId) => navigate(`/anime/${animeId}`);
  const hasMoreDays = visibleEventCount < filteredHistoryData.length;
  const hasMoreMonths = visibleMonthCount < groupedByMonth.length;
  const loadMoreHistory = () => {
    if (view === 'months') {
      setVisibleMonthCount((currentCount) =>
        Math.min(currentCount + HISTORY_MONTH_PAGE_SIZE, groupedByMonth.length),
      );
      return;
    }

    setVisibleEventCount((currentCount) =>
      Math.min(currentCount + HISTORY_PAGE_SIZE, filteredHistoryData.length),
    );
  };

  return (
    <div className={styles.page}>
      <header className={styles.pageHeader}>
        <div className={styles.titleUnit}>
          <span className={styles.titleKicker}>{t('pages.history.kicker')}</span>
          <div className={styles.titleRow}>
            <span className={styles.titleWing} aria-hidden="true">
              [
            </span>
            <h1 className={styles.pageTitle}>
              {historyTitle.split('').map((letter, i) => (
                <span key={i} className={styles.titleLetter}>
                  {letter}
                </span>
              ))}
              <span className={styles.titleGhost} aria-hidden="true">
                {historyTitle}
              </span>
            </h1>
            <span className={styles.titleWing} aria-hidden="true">
              ]
            </span>
          </div>
          {filteredHistoryData.length > 0 && (
            <div className={styles.archiveMeta} aria-label={t('pages.history.metaAria')}>
              <span>
                <strong>{historyStats.totalEntries}</strong> {t('pages.history.records')}
              </span>
              <span className={styles.archiveMetaDivider} aria-hidden="true">
                ·
              </span>
              <span>
                <strong>{historyStats.activeDays}</strong> {t('pages.history.activeDays')}
              </span>
            </div>
          )}
          {historyData.length > 0 && (
            <div className={styles.searchWrapper}>
              <SearchLocal
                onSearch={updateQuery}
                placeholder={t('pages.history.searchPlaceholder')}
                ariaLabel={t('pages.history.searchAria')}
                initialValue={query}
                inputRef={searchInputRef}
              />
            </div>
          )}
        </div>

        {filteredHistoryData.length > 0 && (
          <TacticalTabs
            tabs={historyTabs}
            activeTab={view}
            onChange={setView}
            ariaLabel={t('pages.history.tabsAria')}
          />
        )}
      </header>

      {/* Anuncio para lectores de pantalla: el filtro no mueve el foco. */}
      <p className={styles.srOnly} role="status" aria-live="polite">
        {query.trim()
          ? t('pages.history.srResults', { count: filteredHistoryData.length, query: query.trim() })
          : ''}
      </p>

      {filteredHistoryData.length === 0 ? (
        query.trim() ? (
          <section className={styles.emptyState}>
            <span className={styles.emptyGlyph}>›</span>
            <h2>{t('pages.history.noResultsFor', { query })}</h2>
            <p>{t('pages.history.noResultsHint')}</p>
            <button type="button" className={styles.loadMoreButton} onClick={clearQueryAndFocus}>
              {t('pages.history.clearFilter')}
            </button>
          </section>
        ) : (
          <section className={styles.emptyState}>
            <span className={styles.emptyGlyph}>›</span>
            <h2>{t('pages.history.emptyTitle')}</h2>
            <p>{t('pages.history.emptyDesc')}</p>
          </section>
        )
      ) : view === 'days' ? (
        <>
          <div
            className={styles.dayTimeline}
            id="panel-dias"
            role="tabpanel"
            aria-labelledby="tactical-tab-days"
          >
            {groupedByDay.map(({ key, date, events }) => (
              <DaySection
                key={key}
                date={date}
                events={events}
                onOpen={openAnime}
                navigate={navigate}
                instant={isPop}
                groupConsecutive={groupHistoryEpisodes}
              />
            ))}
          </div>
          {hasMoreDays && (
            <div className={styles.pagination}>
              <span className={styles.paginationStatus}>
                {t('pages.history.showingEvents', { visible: visibleEventCount, total: filteredHistoryData.length })}
              </span>
              <button className={styles.loadMoreButton} onClick={loadMoreHistory} type="button">
                {t('pages.history.loadMore')}
              </button>
            </div>
          )}
        </>
      ) : (
        <>
          <div
            className={styles.monthList}
            id="panel-meses"
            role="tabpanel"
            aria-labelledby="tactical-tab-months"
          >
            {visibleGroupedByMonth.map((monthData) => (
              <MonthSection
                key={monthData.key}
                monthData={monthData}
                onOpen={openAnime}
                instant={isPop}
              />
            ))}
          </div>
          {hasMoreMonths && (
            <div className={styles.pagination}>
              <span className={styles.paginationStatus}>
                {t('pages.history.showingMonths', { visible: visibleMonthCount, total: groupedByMonth.length })}
              </span>
              <button className={styles.loadMoreButton} onClick={loadMoreHistory} type="button">
                {t('pages.history.loadMore')}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default History;
