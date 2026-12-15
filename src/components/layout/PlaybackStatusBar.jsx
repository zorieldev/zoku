import { useEpisodeRating } from '../../hooks/useEpisodeRating';
import { useRatingAnimePreview } from '../../hooks/useRatingAnimePreview';
import { getFolderKind } from "../../utils/folderIdentity";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import i18n from "../../i18n";
import { usePlayback } from "../../hooks/usePlayback";
import { useStore } from "../../hooks/useStore";
import { useTitleLanguage } from "../../hooks/useTitleLanguage";
import { getPreferredAnimeTitle } from "../../utils/animeEntry";
import { useRatings } from "../../context/RatingContext";
import ConfirmModal from "../ui/ConfirmModal";
import EpisodeRatingEditor from "../ratings/EpisodeRatingEditor";
import RatingScore from '../ratings/RatingScore';
import RatingDraftActions from '../ratings/RatingDraftActions';
import { useRatingDraft } from '../../hooks/useRatingDraft';
import { ratingDraftValue, ratingDraftKey } from '../../services/ratingDrafts';
import { useOptionalEditGuard } from '../core/SettingsExitGuard';
import { normalizeRatingScore, getRatingCategoryId } from "../../utils/ratings";
import { formatTime24h, getDateLocale } from "../../utils/dateFormat";
import { normalizeComparablePath } from "../../services/fileSystem";
import { ORPHAN_ANIME_ID } from "../../constants";
import { CheckIcon, CloseIcon, ChevronDownIcon, StarIcon } from "../icons";
import Tooltip from "../ui/Tooltip";
import styles from "./PlaybackStatusBar.module.css";
import PlaybackTelemetry from "./PlaybackTelemetry";
import NoteIndicator from "../ui/NoteIndicator";

function formatEpisode(episodeNumber) {
  const num = Number(episodeNumber);
  return Number.isFinite(num) ? String(num).padStart(2, "0") : "—";
}

function formatAiringDate(airingAt, locale) {
  if (!airingAt) return null;
  const ms = Number(airingAt) * 1000;
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  return date.toLocaleDateString(getDateLocale(locale), { day: "numeric", month: "short" });
}

function SkipBackIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <polygon points="19 20 9 12 19 4 19 20" fill="currentColor" />
      <line x1="5" y1="19" x2="5" y2="5" strokeWidth="2" />
    </svg>
  );
}

function SkipForwardIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <polygon points="5 4 15 12 5 20 5 4" fill="currentColor" />
      <line x1="19" y1="5" x2="19" y2="19" strokeWidth="2" />
    </svg>
  );
}

function NoteIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  );
}

function HistoryIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M3 3v5h5" />
      <path d="M3.05 13A9 9 0 1 0 6 5.3L3 8" />
      <path d="M12 7v5l4 2" />
    </svg>
  );
}

function SettingsIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
      <rect x="6" y="6" width="12" height="12" rx="1.5" />
    </svg>
  );
}

function EyeSlashIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path>
      <line x1="1" y1="1" x2="23" y2="23"></line>
    </svg>
  );
}

/* Paneles no modales: listeners estables, foco inicial y salida natural con Tab. */
function usePopoverClose(ref, onClose) {
  const closeRef = useRef(onClose);
  useLayoutEffect(() => { closeRef.current = onClose; }, [onClose]);
  useLayoutEffect(() => {
    const panel = ref.current;
    const isPanelTrigger = (target) => {
      const trigger = target.closest?.('[data-popover-trigger]');
      return Boolean(trigger && panel?.closest('aside')?.contains(trigger));
    };
    const initial = panel?.querySelector('[data-panel-initial]') || panel?.querySelector('textarea:not(:disabled):not([readonly]), [role="slider"]:not([aria-disabled="true"])') || panel?.querySelector('button:not(:disabled)');
    (initial || panel)?.focus({ preventScroll: true });
    const handleClick = (event) => {
      if (isPanelTrigger(event.target)) return;
      if (!panel?.contains(event.target)) closeRef.current('outside');
    };
    const handleKey = (event) => {
      if (event.key === 'Escape') {
        const nestedMenu = event.target.closest?.('[role="menu"]');
        if (nestedMenu && nestedMenu !== panel) return;
        event.preventDefault();
        event.stopPropagation();
        closeRef.current('escape');
      }
      if (panel?.getAttribute('role') !== 'menu' || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const items = [...panel.querySelectorAll('[role="menuitem"]:not(:disabled)')];
      if (!items.length) return;
      event.preventDefault();
      const current = items.indexOf(document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next].focus();
    };
    const handleFocus = (event) => {
      // El clic del disparador controla el cierre; el foco llega antes que ese clic.
      if (isPanelTrigger(event.target)) return;
      if (!panel?.contains(event.target)) closeRef.current('outside');
    };
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleKey);
    document.addEventListener('focusin', handleFocus);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleKey);
      document.removeEventListener('focusin', handleFocus);
    };
  }, [ref]);
}

function PlaybackPanel({ panelRef, children, ...props }) {
  return (
    <div ref={panelRef} {...props}>
      <div className={styles.panelContent}>{children}</div>
    </div>
  );
}

function SettingsDropdown({ onHidePlayback, onFullConfig, onClose }) {
  const { t } = useTranslation();
  const popoverRef = useRef(null);
  usePopoverClose(popoverRef, onClose);

  return (
    <PlaybackPanel
      panelRef={popoverRef}
      className={styles.dropdownMenu}
      role="menu"
      aria-label={t('pages.playback.bar.quickConfig')}
      id="playback-panel-settings"
      tabIndex={-1}
    >
      <button type="button" role="menuitem" aria-label={t('pages.playback.bar.hideActive')} className={styles.dropdownItem} onClick={() => { onHidePlayback(); onClose(); }}>
        <EyeSlashIcon />
        <span>{t('pages.playback.bar.hideActive')}</span>
      </button>
      <button type="button" role="menuitem" aria-label={t('pages.playback.bar.goToConfig')} className={styles.dropdownItem} onClick={() => { onFullConfig(); onClose(); }}>
        <SettingsIcon />
        <span>{t('pages.playback.bar.goToConfig')}</span>
      </button>
    </PlaybackPanel>
  );
}

function NotePopover({ animeId, anime, titleLanguage, currentEpNumber, onClose, pinned }) {
  const { t } = useTranslation();
  const popoverRef = useRef(null);
  const session = useRatingDraft(animeId, 'episode', currentEpNumber, ratingDraftValue(anime, 'episode', currentEpNumber, 'comment'), 'comment');
  const counterId = useId();
  const textRef = useRef(null);
  useLayoutEffect(() => {
    const text = textRef.current;
    if (!text) return undefined;
    const resize = () => {
      text.style.height = 'auto';
      text.style.height = `${Math.min(Math.max(text.scrollHeight, 72), 180)}px`;
      text.style.overflowY = text.scrollHeight > 180 ? 'auto' : 'hidden';
    };
    resize();
    if (typeof ResizeObserver === 'undefined') return undefined;
    let width;
    const observer = new ResizeObserver(([entry]) => { if (width !== entry.contentRect.width) { width = entry.contentRect.width; resize(); } });
    observer.observe(text.parentElement);
    return () => observer.disconnect();
  }, [session.value.comment]);
  usePopoverClose(popoverRef, (reason) => { if (!session.busy) onClose(reason); });
  return <PlaybackPanel panelRef={popoverRef} className={styles.popover} role="dialog" aria-label={t('pages.playback.bar.notesTitle')} aria-busy={session.busy} id="playback-panel-notes" tabIndex={-1}>
    <div className={styles.popoverHeader}>
      <span className={styles.popoverTitle}>{t('pages.playback.bar.notesHeader', { ep: formatEpisode(currentEpNumber) })}</span>
      <div className={styles.popoverActions}>
        <RatingDraftActions session={session} presentation="icons" editing onSaved={() => onClose('close')} onCancelled={() => onClose('close')} />
        <button type="button" className={styles.popoverCloseBtn} disabled={session.busy} onClick={() => onClose('close')} aria-label={t('pages.playback.bar.closeNotesAria')}><CloseIcon /></button>
      </div>
    </div>
    {pinned && <p className={styles.pinnedContext}>{t('pages.playback.bar.pinnedNotes', { title: getPreferredAnimeTitle(anime, titleLanguage, anime?.title) || t('pages.playback.bar.prevSeriesFallback'), ep: formatEpisode(currentEpNumber) })}</p>}
    <label className={styles.noteField}>
      <span className={styles.liveRegion}>{t('pages.playback.bar.epCommentLabel')}</span>
      <textarea ref={textRef} className={styles.noteTextarea} aria-label={t('pages.playback.bar.epCommentLabel')} aria-describedby={counterId} value={session.value.comment} maxLength={1500} rows={3} readOnly={!session.editable}
        onChange={(event) => { if (session.editable) session.update({ comment: event.target.value }); }} placeholder={t('pages.playback.bar.epCommentPlaceholder')} />
      <span id={counterId} className={styles.noteCounter}>{session.value.comment.length}/1500</span>
    </label>
    <RatingDraftActions session={session} presentation="feedback" onCancelled={() => onClose('close')} />
  </PlaybackPanel>;
}

function getWatchDate(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

const HISTORY_MONTHS_FALLBACK = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

function formatHistoryTimestamp(date, now) {
  if (!date) return i18n.t('pages.playback.bar.dateUnavailable');
  const months = i18n.t('pages.playback.bar.historyMonths', { returnObjects: true });
  const monthList = Array.isArray(months) && months.length === 12 ? months : HISTORY_MONTHS_FALLBACK;
  const key = date.toDateString();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const yearSuffix = date.getFullYear() !== now.getFullYear() ? ` ${date.getFullYear()}` : '';
  const dayLabel = key === now.toDateString()
    ? i18n.t('pages.playback.bar.today')
    : key === yesterday.toDateString()
      ? i18n.t('pages.playback.bar.yesterday')
      : `${date.getDate()} ${monthList[date.getMonth()]}${yearSuffix}`;
  return `${dayLabel} · ${formatTime24h(date)}`;
}

function HistoryPopover({ watchHistory, episodeRatings, onRateEpisode, onClose }) {
  const { t } = useTranslation();
  const popoverRef = useRef(null);
  usePopoverClose(popoverRef, onClose);

  const [currentPage, setCurrentPage] = useState(1);
  const [now, setNow] = useState(() => new Date());
  const itemsPerPage = 4;

  useEffect(() => {
    const refreshDay = () => setNow(new Date());
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const timer = setTimeout(refreshDay, Math.max(1, nextMidnight.getTime() - Date.now()));
    const onVisibility = () => { if (!document.hidden) refreshDay(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [now]);

  const history = useMemo(() => {
    if (!Array.isArray(watchHistory) || watchHistory.length === 0) return [];
    return watchHistory.filter((entry) => entry && typeof entry === 'object')
      .map((entry) => ({ entry, date: getWatchDate(entry.watchedAt) }))
      .sort((a, b) => {
        const first = a.date?.getTime() ?? -Infinity;
        const second = b.date?.getTime() ?? -Infinity;
        return first === second ? 0 : second - first;
      });
  }, [watchHistory]);

  const ratings = episodeRatings || {};
  const totalPages = Math.ceil(history.length / itemsPerPage);
  const page = Math.min(currentPage, Math.max(1, totalPages));
  const start = (page - 1) * itemsPerPage;
  const currentItems = history.slice(start, start + itemsPerPage);

  return (
    <PlaybackPanel
      panelRef={popoverRef}
      className={`${styles.popover} ${styles.historyPopover}`}
      role="dialog"
      aria-label={t('pages.playback.bar.historyAria')}
      id="playback-panel-history"
      tabIndex={-1}
    >
      <div className={styles.popoverHeader}>
        <span className={styles.popoverTitle}>{t('pages.playback.bar.historyTitle')}</span>
        <button type="button" className={styles.popoverCloseBtn} onClick={() => onClose("close")} aria-label={t('pages.playback.bar.closeHistoryAria')}>
          <CloseIcon width="100%" height="100%" focusable="false" />
        </button>
      </div>

      {history.length === 0 ? (
        <div className={styles.historyEmpty}>{t('pages.playback.bar.historyEmpty')}</div>
      ) : (
        <div className={styles.historyList}>
          {currentItems.map(({ entry, date }, index) => {
            const epNum = entry.episode;
            const rating = ratings[epNum];
            const score = normalizeRatingScore(rating?.score);
            const timestamp = formatHistoryTimestamp(date, now);
            const action = score === null ? t('pages.playback.bar.rateAction') : t('pages.playback.bar.editRatingAction');
            return (
              <div key={`${epNum}:${entry.watchedAt}:${index}`} className={styles.historyRow}>
                <div className={styles.historyMeta}>
                  <span className={styles.historyEpisode}>
                    <span className={styles.historyEpisodePrefix} aria-hidden="true">EP</span>
                    <span className={styles.liveRegion}>{t('pages.playback.bar.epWord')} </span>
                    <span className={styles.historyEpisodeNumber}>{formatEpisode(epNum)}</span>
                  </span>
                  <time className={styles.historyTimestamp} dateTime={date?.toISOString()}>{timestamp}</time>
                </div>
                <div className={styles.historyRatingCol}>
                  <span className={styles.historyNoteSlot}><NoteIndicator comment={rating?.comment} /></span>
                  <Tooltip content={t('pages.playback.bar.rateAction')} position="top" className={styles.historyRatingTooltip}>
                    <button
                      type="button"
                      className={styles.historyRateBtn}
                      data-rated={score !== null}
                      onClick={() => {
                        onClose();
                        onRateEpisode(epNum);
                      }}
                      aria-label={t('pages.playback.bar.epAriaAction', { action, ep: formatEpisode(epNum) })}
                    >
                      <span className={styles.historyRateContent} data-rating={getRatingCategoryId(score)}>
                        <StarIcon size="1em" className={styles.historyScoreStar} fill={score === null ? 'none' : 'currentColor'} focusable="false" />
                        {score !== null && <span>{score.toFixed(1).replace('.', ',')}</span>}
                      </span>
                    </button>
                  </Tooltip>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {history.length > 0 && (
        <nav className={styles.historyPagination} aria-label={t('pages.playback.bar.historyPagesAria')}>
          <button 
            className={styles.paginationBtn} 
            type="button" aria-label={t('pages.playback.bar.historyPrevAria')} onClick={() => setCurrentPage(Math.max(1, page - 1))}
            disabled={page === 1}
          >
            <ChevronDownIcon className={styles.historyPreviousIcon} focusable="false" />
          </button>
          <span className={styles.paginationIndicator} aria-live="polite">{t('pages.playback.bar.historyPageCount', { start: start + 1, end: start + currentItems.length, total: history.length })}</span>
          <button 
            className={styles.paginationBtn} 
            type="button" aria-label={t('pages.playback.bar.historyNextAria')} onClick={() => setCurrentPage(Math.min(totalPages, page + 1))}
            disabled={page === totalPages}
          >
            <ChevronDownIcon className={styles.historyForwardIcon} focusable="false" />
          </button>
        </nav>
      )}
    </PlaybackPanel>
  );
}

function QuickRatingPopover({ animeId, anime, titleLanguage, currentEpNumber, onClose, onOpenFull, pinned }) {
  const { t } = useTranslation();
  const popoverRef = useRef(null);
  const session = useEpisodeRating({ animeId, episode: currentEpNumber, value: ratingDraftValue(anime, 'episode', currentEpNumber), quick: true });
  const focusedInput = useRef(false);
  useEffect(() => {
    if (!session.editable || focusedInput.current) return;
    focusedInput.current = true;
    if (popoverRef.current?.contains(document.activeElement)) popoverRef.current.querySelector('[role="slider"]')?.focus({ preventScroll: true });
  }, [session.editable]);
  const episode = currentEpNumber == null || String(currentEpNumber).trim() === '' ? null : Number(currentEpNumber);
  const validTarget = animeId != null && String(animeId).trim() !== '' && episode !== null && Number.isFinite(episode) && episode >= 0;
  usePopoverClose(popoverRef, (reason) => { if (session.mode === 'automatic' || !session.busy) onClose(reason); });
  return <PlaybackPanel panelRef={popoverRef} className={styles.ratingPopover} role="dialog"
    aria-label={t('pages.playback.bar.rateEpAria', { ep: formatEpisode(currentEpNumber) })} aria-busy={session.mode === 'manual' && session.busy} id="playback-panel-rating" tabIndex={-1}>
    <div className={styles.popoverHeader}>
      <div className={styles.ratingHeading}><span className={styles.popoverTitle}>{t('pages.playback.bar.rateEpTitle')}</span><RatingScore variant="summary" score={session.value.score} preview={Boolean(session.record && !session.record.recovered)} /></div>
      <div className={styles.popoverActions}>
        <RatingDraftActions session={session} presentation="entry" editingMode={session.mode} onEdit={session.beginEdit} onSaved={() => onClose('close')}/>
        <button type="button" className={styles.popoverCloseBtn} disabled={session.mode === 'manual' && session.busy} onClick={() => onClose('close')} aria-label={t('pages.playback.bar.closeRatingAria')}><CloseIcon /></button>
      </div>
    </div>
    {pinned && <p className={styles.pinnedContext}>{t('pages.playback.bar.pinnedRating', { title: getPreferredAnimeTitle(anime, titleLanguage, anime?.title) || t('pages.playback.bar.prevSeriesFallback'), ep: formatEpisode(currentEpNumber) })}</p>}
    <EpisodeRatingEditor episode={currentEpNumber} value={session.value} confirmedValue={ratingDraftValue(anime, 'episode', currentEpNumber)} disabled={!session.editable}
      presentation="quick" compact showComment={false} showRadarAverage={false}
      onInteractionStart={session.onInteractionStart} onInteractionEnd={session.onInteractionEnd}
      onDraftChange={(_snapshot, patch) => session.update(patch)} />
    <RatingDraftActions session={{...session,save:session.mode==='automatic'?session.retryAutomatic:session.save}} presentation={session.mode==='automatic'?'autosave':'feedback'}/>
    <button type="button" className={styles.fullRatingLink} disabled={session.mode === 'manual' && session.busy || session.resetting || !session.ready || !session.available || !validTarget} onClick={() => onOpenFull(animeId, episode)}>{t('pages.playback.bar.goToRatings')}<ChevronDownIcon size={12} className={styles.fullRatingArrow} /></button>
  </PlaybackPanel>;
}

function PlaybackStatusBar({ presentationEpisode, exiting = false, focusTargetRef } = {}) {
  const { t, i18n: uiI18n } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const { playingEp: livePlayingEp, playEpisode, showToast, closePlayback, toggleEpisodeWatched, getPlaybackIdentity } = usePlayback();
  const playingEp = presentationEpisode === undefined ? livePlayingEp : presentationEpisode;
  const { data, setSettings } = useStore();
  const titleLanguage = useTitleLanguage();
  useRatings();
  const guard = useOptionalEditGuard();
  const isLocal = Boolean(playingEp?.isLocal);

  const [isSwitching, setIsSwitching] = useState(false);
  const [isUpdatingWatched, setIsUpdatingWatched] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [activeTab, setActiveTab] = useState(null);
  const [editorTarget, setEditorTarget] = useState(null);
  const editorKey = editorTarget ? ratingDraftKey(editorTarget.animeId, 'episode', editorTarget.episode, activeTab === 'notes' ? 'comment' : 'rating') : null;
  const dockRef = useRef(null);
  const pendingFocusRef = useRef(null);
  const lastOwnFocusRef = useRef(null);
  const ownsFocusRef = useRef(false);
  const previousLocationKey = useRef(location.key);
  useLayoutEffect(() => {
    if (previousLocationKey.current === location.key) return;
    previousLocationKey.current = location.key;
    pendingFocusRef.current = null;
    setActiveTab((tab) => tab === 'rating' ? null : tab);
  }, [location.key]);

  const playbackKey = livePlayingEp?.isLocal
    ? `local:${normalizeComparablePath(livePlayingEp.filePath)}`
    : livePlayingEp ? `${livePlayingEp.animeId}:${livePlayingEp.epNumber}` : null;
  const playbackKeyRef = useRef(playbackKey);
  playbackKeyRef.current = playbackKey;
  const isCardHiddenByPreference = Boolean(data.settings?.playbackStatusBarHidden);

  useEffect(() => {
    setActiveTab((tab) => ['notes', 'rating'].includes(tab) ? tab : null);
  }, [playbackKey]);

  const confirmedAnime = playingEp && !isLocal ? data.myAnimes?.[String(playingEp.animeId)] : null;
  const anime = useRatingAnimePreview(confirmedAnime);
  const animeId = anime?.malId ?? anime?.mal_id ?? playingEp?.animeId ?? null;
  const localFileName = playingEp?.fileName || playingEp?.filePath?.split(/[\\/]/).pop() || t('pages.playback.bar.localFile');
  const title = isLocal ? localFileName : getPreferredAnimeTitle(anime, titleLanguage, t('pages.playback.bar.playingSeriesFallback'));
  const epNumber = playingEp?.epNumber;
  const previousEpisode = playingEp?.previousEpisode ?? null;
  const nextEpisode = playingEp?.nextEpisode ?? null;
  const localFolderAssociations = isLocal && playingEp?.folderName
    ? Object.entries(data.myAnimes || {}).filter(([, entry]) => entry?.folderName === playingEp.folderName && !entry.autoLinkDisabled &&
      (!playingEp.groupId || (data.localFiles?.[playingEp.groupId]?.isLinked && String(data.localFiles[playingEp.groupId].malId) === String(entry.malId ?? entry.mal_id))) &&
      (!entry.linkedFolderKind || !playingEp.groupId || entry.linkedFolderKind === getFolderKind(data.localFiles?.[playingEp.groupId])) )
    : [];
  const animePath = isLocal && playingEp?.folderName
    ? localFolderAssociations.length === 1
      ? `/anime/${localFolderAssociations[0][1]?.malId ?? localFolderAssociations[0][1]?.mal_id ?? localFolderAssociations[0][0]}`
      : `/anime/${ORPHAN_ANIME_ID}?folder=${encodeURIComponent(playingEp.folderName)}${playingEp.groupId ? `&groupId=${encodeURIComponent(playingEp.groupId)}` : ''}`
    : animeId ? `/anime/${animeId}` : "";

  const isEpisodeWatched = useMemo(() => {
    if (!playingEp || isLocal || !anime) return false;
    const inWatchedArray = Array.isArray(anime.watchedEpisodes) && anime.watchedEpisodes.includes(epNumber);
    const inHistory = Array.isArray(anime.watchHistory) && anime.watchHistory.some((entry) => entry.episode === epNumber);
    const inSessionViewed = Array.isArray(playingEp.viewedEpisodes) && playingEp.viewedEpisodes.includes(epNumber);
    return inWatchedArray || inHistory || inSessionViewed;
  }, [anime, epNumber, isLocal, playingEp]);

  const nextAiring = anime?.nextAiringEpisode;
  const nextAiringEp = nextAiring?.episode ? Number(nextAiring.episode) : null;
  const nextAiringDate = formatAiringDate(nextAiring?.airingAt, uiI18n.language);

  const currentEpRating = anime?.episodeRatings?.[epNumber];
  const currentScore = currentEpRating?.score != null ? Number(currentEpRating.score) : null;
  const currentComment = currentEpRating?.comment || "";

  const handleNavigate = useCallback(() => {
    if (animePath) navigate(animePath);
  }, [animePath, navigate]);

  const handlePlayPrevious = useCallback(async () => {
    if (!previousEpisode || isSwitching || isStopping || !playingEp) return;
    setIsSwitching(true);
    try {
      const started = await playEpisode({
        animeId: playingEp.animeId,
        episodeNumber: previousEpisode.episodeNumber,
        filePath: previousEpisode.path,
        candidateFiles: playingEp.candidateFiles,
      });
      if (!started) showToast(t('pages.playback.bar.prevEpErrorToast'), "error");
    } finally {
      setIsSwitching(false);
    }
  }, [previousEpisode, isSwitching, isStopping, playEpisode, playingEp, showToast, t]);

  const handlePlayNext = useCallback(async () => {
    if (!nextEpisode || isSwitching || isStopping || !playingEp) return;
    setIsSwitching(true);
    try {
      const started = await playEpisode({
        animeId: playingEp.animeId,
        episodeNumber: nextEpisode.episodeNumber,
        filePath: nextEpisode.path,
        candidateFiles: playingEp.candidateFiles,
      });
      if (!started) showToast(t('pages.playback.bar.nextEpErrorToast'), "error");
    } finally {
      setIsSwitching(false);
    }
  }, [nextEpisode, isSwitching, isStopping, playEpisode, playingEp, showToast, t]);

  const handleToggleWatched = useCallback(async () => {
    if (!playingEp || isLocal || !toggleEpisodeWatched || isUpdatingWatched) return;
    setIsUpdatingWatched(true);
    const wasWatched = isEpisodeWatched;
    try {
      await toggleEpisodeWatched(playingEp.animeId, epNumber, wasWatched);
      const poster = anime?.coverImage || anime?.images?.jpg?.large_image_url || "";
      showToast(
        wasWatched
          ? t('pages.playback.bar.epUnmarkedToast', { ep: formatEpisode(epNumber) })
          : t('pages.playback.bar.epMarkedToast', { ep: formatEpisode(epNumber) }),
        "info",
        {
          passive: true,
          duration: 4000,
          title,
          poster,
          subtitle: wasWatched
            ? t('pages.playback.bar.progressUpdatedSubtitle')
            : t('pages.playback.bar.progressSavedLocalSubtitle'),
          action: {
            label: t('common.undo'),
            onClick: () => toggleEpisodeWatched(playingEp.animeId, epNumber, !wasWatched),
          },
        }
      );
    } catch {
      showToast(t('pages.playback.bar.watchStatusErrorToast'), "error");
    } finally {
      setIsUpdatingWatched(false);
    }
  }, [playingEp, isLocal, toggleEpisodeWatched, epNumber, isEpisodeWatched, isUpdatingWatched, showToast, anime, title, t]);

  const handleStopPlayback = useCallback(async () => {
    if (!closePlayback || isStopping || isSwitching) return;
    setIsStopping(true);
    try {
      await closePlayback();
    } catch {
      showToast(t('pages.playback.bar.stopPlaybackErrorToast'), "error");
    } finally {
      setIsStopping(false);
    }
  }, [closePlayback, isStopping, isSwitching, showToast, t]);

  const [showHideBarModal, setShowHideBarModal] = useState(false);

  const handleRequestHideBar = useCallback(() => {
    setActiveTab(null);
    setShowHideBarModal(true);
  }, []);

  const handleConfirmHideBar = useCallback(async () => {
    setShowHideBarModal(false);
    try {
      await setSettings((latest) => ({
        ...latest,
        playbackStatusBarHidden: true,
      }));
      showToast(t('pages.playback.bar.barDisabledToast'), "info");
    } catch (err) {
      console.error("Error al ocultar barra de reproducción:", err);
      showToast(t('pages.playback.bar.savePreferenceErrorToast'), "error");
    }
  }, [setSettings, showToast, t]);

  // Notas y puntuaciones conservan borradores independientes para el episodio fijado.
  const handleTabClick = useCallback((tabId) => {
    const next = activeTab === tabId ? null : tabId;
    const action = () => {
      if (['notes', 'rating'].includes(next) && !['notes', 'rating'].includes(activeTab)) {
        setEditorTarget({ animeId: String(playingEp.animeId), episode: playingEp.epNumber });
      }
      setActiveTab(next);
    };
    const leaving = ['notes', 'rating'].includes(activeTab) && next !== activeTab;
    if (leaving && guard && editorKey) void guard.requestTransition(action, { keys: [editorKey] });
    else action();
  }, [activeTab, playingEp, guard, editorKey]);

  useEffect(() => {
    const handleFocus = (event) => {
      ownsFocusRef.current = event.target === lastOwnFocusRef.current || Boolean(dockRef.current?.contains(event.target));
    };
    document.addEventListener("focusin", handleFocus);
    return () => document.removeEventListener("focusin", handleFocus);
  }, []);

  useLayoutEffect(() => {
    if (!exiting) return;
    if (ownsFocusRef.current) focusTargetRef?.current?.focus({ preventScroll: true });
    ownsFocusRef.current = false;
    pendingFocusRef.current = null;
    setActiveTab(null);
    setShowHideBarModal(false);
  }, [exiting, focusTargetRef]);

  useLayoutEffect(() => {
    if (exiting || activeTab !== null || !pendingFocusRef.current) return;
    const trigger = pendingFocusRef.current;
    pendingFocusRef.current = null;
    if (trigger.isConnected) trigger.focus();
  }, [activeTab, exiting]);

  const closeActiveTab = useCallback((reason) => {
    pendingFocusRef.current = reason === "escape" || reason === "close"
      ? dockRef.current?.querySelector(`[data-popover-trigger="${activeTab}"]`)
      : null;
    const close = () => setActiveTab(null);
    if (guard && editorKey && ['notes', 'rating'].includes(activeTab)) void guard.requestTransition(close, { keys: [editorKey] });
    else close();
  }, [activeTab, editorKey, guard]);

  const requestPlaybackAction = (action) => {
    const identity = getPlaybackIdentity || (() => playbackKeyRef.current);
    const requestedIdentity = identity();
    const proceed = async () => {
      setActiveTab(null);
      if (requestedIdentity === null || identity() !== requestedIdentity) {
        showToast(t('pages.playback.bar.playbackChangedToast'), 'info');
        return;
      }
      await action();
    };
    if (guard && editorKey) void guard.requestTransition(proceed, { keys: [editorKey] });
    else void proceed();
  };

  if (!playingEp || (presentationEpisode === undefined && isCardHiddenByPreference)) return null;

  const coverImage = anime?.coverImage || anime?.images?.jpg?.small_image_url;
  
  const pbConfig = data.settings?.playbackBarConfig || {};
  const showNotes = pbConfig.showNotes !== false && !pbConfig.hideNotes;
  const showHistory = pbConfig.showHistory !== false && !pbConfig.hideHistory;
  const showProgressBar = !isLocal && pbConfig.showProgressBar !== false && !pbConfig.hideTopProgressBar;
  const showTimer = !isLocal && pbConfig.showTimer !== false && !pbConfig.hideTimer;

  return (
    <aside ref={dockRef} className={styles.dock} data-local={isLocal} aria-label={t('pages.playback.bar.playingDockAria', { title })}
      aria-hidden={exiting || undefined} inert={exiting || undefined}
      onFocusCapture={(event) => { lastOwnFocusRef.current = event.target; ownsFocusRef.current = true; }}
    >
      <div className={styles.body}>
        <div className={styles.zoneIdentity}>
          <Tooltip content={t('pages.playback.bar.viewDetailsTitle', { title })}>
            <button
              type="button"
              className={styles.coverButton}
              onClick={handleNavigate}
              aria-label={t('pages.playback.bar.goDetailsAria', { title })}
            >
              {coverImage ? (
                <img src={coverImage} alt="" className={styles.cover} draggable={false} />
              ) : (
                <span className={styles.coverFallback} aria-hidden="true">▶</span>
              )}
            </button>
          </Tooltip>

          <div className={styles.identityMeta}>
            <Tooltip content={title} onlyWhenTruncated className={styles.titleTooltip}>
              <strong className={styles.title}>
                {title}
              </strong>
            </Tooltip>

            {isLocal ? (
              <span className={styles.epSubtitle} aria-label={`${t('pages.playback.bar.localFile')}${epNumber == null ? '' : `, ${t('pages.playback.bar.episodeLower')} ${formatEpisode(epNumber)}`}`}>
                {t('pages.playback.bar.localFile')}{epNumber == null ? '' : <> · {t('pages.playback.bar.episodeLower')} <span className={styles.epNum}>{formatEpisode(epNumber)}</span></>}
              </span>
            ) : (
              <span className={styles.epSubtitle} aria-label={t('pages.playback.bar.epAria', { ep: formatEpisode(epNumber) })}>
                {t('pages.playback.bar.episodeLower')} <span className={styles.epNum}>{formatEpisode(epNumber)}</span>
              </span>
            )}
          </div>
        </div>

        <PlaybackTelemetry episode={playingEp} showTimer={showTimer} showProgressBar={showProgressBar}
          thresholdPercent={data.settings?.watchProgressPercent ?? playingEp?.thresholdPercent ?? 80}
          automaticMarking={data.settings?.watchMarkingMode !== 'manual'}
          active={!exiting && !isCardHiddenByPreference}
          announcementIdentity={isLocal ? `${title}, ${t('pages.playback.bar.localFile').toLowerCase()}${epNumber == null ? '' : `, ${t('pages.playback.bar.episodeLower')} ${formatEpisode(epNumber)}`}` : `${title}, ${t('pages.playback.bar.episodeLower')} ${formatEpisode(epNumber)}`} />

        <div className={styles.zoneTools}>
          {!isLocal && <div className={styles.navGroup} role="group" aria-label={t('pages.playback.bar.epNavAria')}>
            <Tooltip content={previousEpisode ? t('pages.playback.bar.prevEpTitle', { ep: formatEpisode(previousEpisode.episodeNumber) }) : t('pages.playback.bar.noPrevEpTitle')}>
              <button
                type="button"
                className={styles.iconButton}
                onClick={() => requestPlaybackAction(handlePlayPrevious)}
                disabled={!previousEpisode || isSwitching || isStopping}
                aria-label={previousEpisode ? t('pages.playback.bar.playPrevAria') : t('pages.playback.bar.noPrevEpTitle')}
              >
                <SkipBackIcon />
              </button>
            </Tooltip>

            {nextEpisode ? (
              <Tooltip content={t('pages.playback.bar.nextEpTitle', { ep: formatEpisode(nextEpisode.episodeNumber) })}>
                <button
                  type="button"
                  className={styles.nextBtn}
                  onClick={() => requestPlaybackAction(handlePlayNext)}
                  disabled={isSwitching || isStopping}
                  aria-label={t('pages.playback.bar.playNextAria')}
                >
                  <SkipForwardIcon />
                  <span>{t('pages.playback.bar.nextBtn')}</span>
                </button>
              </Tooltip>
            ) : (
              <Tooltip content={t('pages.playback.bar.noNextEpTitle')}>
                <button
                  type="button"
                  className={styles.nextBtn}
                  disabled
                  aria-label={t('pages.playback.bar.noNextEpTitle')}
                >
                  <SkipForwardIcon />
                  <span>{t('pages.playback.bar.nextBtn')}</span>
                </button>
              </Tooltip>
            )}

            {nextAiringEp != null && nextAiringDate && !nextEpisode && (
              <Tooltip content={t('pages.playback.bar.nextAiringTitle', { date: nextAiringDate })} className={styles.airingPillTooltip}>
                <span className={styles.airingPill}>
                  Ep {formatEpisode(nextAiringEp)} • {nextAiringDate}
                </span>
              </Tooltip>
            )}
          </div>}

          <div className={styles.exitGroup} role="group" aria-label={t('pages.playback.bar.exitControlsAria')}>
            <Tooltip content={t('pages.playback.bar.stopTitle')}>
              <button
                type="button"
                className={[styles.iconButton, styles.stopBtn].join(" ")}
                onClick={() => requestPlaybackAction(handleStopPlayback)}
                aria-label={t('pages.playback.bar.stopAria')}
                aria-busy={isStopping}
                disabled={isStopping || isSwitching}
              >
                <StopIcon />
              </button>
            </Tooltip>
          </div>
          {!isLocal && <>
            <Tooltip content={isEpisodeWatched ? t('pages.playback.bar.unmarkWatchedTitle') : t('pages.playback.bar.markWatchedTitle')}>
              <button
                type="button"
                className={[styles.toggleWatchedBtn, isEpisodeWatched && styles.toggleWatchedBtnActive].filter(Boolean).join(" ")}
                onClick={handleToggleWatched}
                disabled={isUpdatingWatched}
                aria-pressed={isEpisodeWatched}
                aria-busy={isUpdatingWatched}
                aria-label={isEpisodeWatched ? t('pages.playback.bar.unmarkEpWatchedAria') : t('pages.playback.bar.markEpWatchedAria')}
              >
                <CheckIcon focusable="false" />
              </button>
            </Tooltip>
          </>}

          <div className={styles.toolsGroup} role="group" aria-label={t('pages.playback.bar.toolsAria')}>
            {!isLocal && (
              <div className={styles.quickRatingContainer}>
                <Tooltip content={currentScore != null ? t('pages.playback.bar.currentScoreTitle', { score: currentScore }) : t('pages.playback.bar.rateThisEpTitle')}>
                  <button
                    type="button"
                    data-popover-trigger="rating"
                    aria-haspopup="dialog"
                    aria-controls={activeTab === "rating" ? "playback-panel-rating" : undefined}
                    className={[styles.quickRatingTrigger, activeTab === "rating" && styles.tabActive].filter(Boolean).join(" ")} data-empty={currentScore == null}
                    data-rating={getRatingCategoryId(currentScore)}
                    onClick={() => handleTabClick("rating")}
                    aria-label={t('pages.playback.bar.rateEpBtnAria')}
                    aria-expanded={activeTab === "rating"}
                  >
                    <span className={styles.quickRatingStar} aria-hidden="true">{currentScore == null ? <StarIcon size="1em" /> : '★'}</span>{currentScore != null && <>{" "}<span className={styles.quickRatingValue}>{currentScore}</span></>}
                  </button>
                </Tooltip>

                {!exiting && activeTab === "rating" && (
                  <QuickRatingPopover
                    key={editorKey}
                    animeId={editorTarget?.animeId}
                    anime={data.myAnimes?.[editorTarget?.animeId]}
                    titleLanguage={titleLanguage}
                    currentEpNumber={editorTarget?.episode}
                    pinned={String(editorTarget?.animeId) !== String(animeId) || editorTarget?.episode !== epNumber}
                    onClose={closeActiveTab}
                    onOpenFull={(id, episode) => navigate(`/anime/${encodeURIComponent(id)}/ratings?episode=${episode}`)}
                  />
                )}
              </div>
            )}
            {!isLocal && showNotes && (
              <Tooltip content={t('pages.playback.bar.notesTitle')}>
                <button
                  type="button"
                  data-popover-trigger="notes"
                  aria-haspopup="dialog"
                  aria-controls={activeTab === "notes" ? "playback-panel-notes" : undefined}
                  className={[styles.iconButton, activeTab === "notes" && styles.tabActive].filter(Boolean).join(" ")}
                  onClick={() => handleTabClick("notes")}
                  aria-label={t('pages.playback.bar.notesTitle')}
                  aria-expanded={activeTab === "notes"}
                >
                  <NoteIcon />
                  <NoteIndicator comment={currentComment} />
                </button>
              </Tooltip>
            )}

            {!isLocal && showHistory && (
              <Tooltip content={t('pages.playback.bar.historyWatchedAria')}>
                <button
                  type="button"
                  data-popover-trigger="history"
                  aria-haspopup="dialog"
                  aria-controls={activeTab === "history" ? "playback-panel-history" : undefined}
                  className={[styles.iconButton, activeTab === "history" && styles.tabActive].filter(Boolean).join(" ")}
                  onClick={() => handleTabClick("history")}
                  aria-label={t('pages.playback.bar.historyWatchedAria')}
                  aria-expanded={activeTab === "history"}
                >
                  <HistoryIcon />
                </button>
              </Tooltip>
            )}

            <Tooltip content={t('pages.playback.bar.quickConfig')}>
              <button
                type="button"
                data-popover-trigger="settings"
                  aria-haspopup="menu"
                  aria-controls={activeTab === "settings" ? "playback-panel-settings" : undefined}
                className={[styles.iconButton, activeTab === "settings" && styles.tabActive].filter(Boolean).join(" ")}
                onClick={() => handleTabClick("settings")}
                aria-label={t('pages.playback.bar.configureCardAria')}
                aria-expanded={activeTab === "settings"}
              >
                <SettingsIcon />
              </button>
            </Tooltip>
          </div>

        </div>
      </div>

      {!exiting && !isLocal && activeTab === "notes" && showNotes && (
        <NotePopover
          key={editorKey}
          animeId={editorTarget?.animeId}
          anime={data.myAnimes?.[editorTarget?.animeId]}
          titleLanguage={titleLanguage}
          currentEpNumber={editorTarget?.episode}
          pinned={String(editorTarget?.animeId) !== String(animeId) || editorTarget?.episode !== epNumber}
          onClose={closeActiveTab}
        />
      )}
      {!exiting && !isLocal && activeTab === "history" && showHistory && (
        <HistoryPopover
          watchHistory={anime?.watchHistory}
          episodeRatings={anime?.episodeRatings}
          onRateEpisode={(episode) => {
            const number = Number(episode);
            if (animeId != null && Number.isFinite(number) && number >= 0) {
              navigate(`/anime/${encodeURIComponent(animeId)}/ratings?episode=${number}`);
            }
          }}
          onClose={closeActiveTab}
        />
      )}
      {!exiting && activeTab === "settings" && (
        <SettingsDropdown
          onHidePlayback={handleRequestHideBar}
          onFullConfig={() => navigate("/configuration#playback")}
          onClose={closeActiveTab}
        />
      )}

      {!exiting && showHideBarModal && (
        <ConfirmModal
          title={t('pages.playback.bar.hideBarTitle')}
          message={t('pages.playback.bar.hideBarMsg')}
          confirmLabel={t('pages.playback.bar.hideBarConfirm')}
          variant="primary"
          onConfirm={handleConfirmHideBar}
          onCancel={() => setShowHideBarModal(false)}
        />
      )}

    </aside>
  );
}

export default PlaybackStatusBar;

