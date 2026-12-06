import { findFolderByIdentity } from "../utils/folderIdentity";
import { useState, useMemo, useCallback, useEffect, useRef, useLayoutEffect, memo } from "react";
import { useNavigate, useNavigationType } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useStore } from "../hooks/useStore";
import { useAnime } from "../context/AnimeContext";
import { useLibrary } from "../context/LibraryContext";
import { useRecentAnimeContext } from "../context/RecentAnimeContext";
import { useTorrent } from "../context/TorrentContext";
import { usePlayback } from "../hooks/usePlayback";
import {
  buildDashboardPlaybackDeck,
  getAnimeIdentity,
  getLibraryShelfItems,
  getTodayScheduleAndMissing,
  getWeeklyHeaderTelemetry,
} from "../utils/dashboard";
import { getBatchEpisodeTorrentAvailability } from "../utils/torrentAvailability";
import { formatRelativeDate, formatUpcomingTimestamp } from "../utils/dateFormat";
import { findAnimeFolderCandidates } from "../services/fileSystem";
import { buildStoredAnimeEntry, getPreferredAnimeTitle } from "../utils/animeEntry";
import { useTitleLanguage } from "../hooks/useTitleLanguage";
import { normalizeLibraryRoot } from "../utils/folderIdentity";
import { acceptSuggestedFolder, rejectSuggestedFolder, isAvailableLinkFolder } from "../utils/linkingState";
import HudHeader from "../components/ui/HudHeader";
import TacticalTabs from "../components/ui/TacticalTabs";
import RecentActivity from "../components/dashboard/RecentActivity";
import TacticalCarousel from "../components/ui/TacticalCarousel";
import DiscoverAnimeCard from "../components/anime/DiscoverAnimeCard";
import TorrentDownloadModal from "../components/ui/TorrentDownloadModal";
import TorrentSearchModal from "../components/ui/TorrentSearchModal";
import ConfirmModal from "../components/ui/ConfirmModal";
import FolderLinkModal from "../components/ui/FolderLinkModal";
import LoadingSpinner from "../components/ui/LoadingSpinner";
import RetryPanel from "../components/ui/RetryPanel";
import Tooltip from "../components/ui/Tooltip";
import {
  PlayIcon,
  CheckIcon,
  CalendarIcon,
  DownloadIcon,
  SearchIcon,
  FolderIcon,
  CompassIcon,
  BookmarkIcon,
  ClockIcon,
  FileTextIcon,
} from "../components/icons";
import styles from "./Dashboard.module.css";

const MAX_READY_CAROUSEL_ITEMS = 20;

function getCandidateFolders(anime, localFiles) {
  const rejectedFolderName = String(anime?.rejectedSuggestion?.folderName || "").toLowerCase();

  return findAnimeFolderCandidates(anime, localFiles || {}, { onlyWithFiles: true })
    .filter(([, folder]) => anime?.rejectedSuggestion?.groupId ? anime.rejectedSuggestion.groupId !== folder.groupId : !rejectedFolderName || rejectedFolderName !== folder.folderName.toLowerCase())
    .map(([key, folder]) => ({ key, ...folder }));
}

function HeroBackdropImage({ src, className }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) return null;
  return (
    <img
      className={className}
      src={src}
      alt=""
      aria-hidden="true"
      decoding="async"
      draggable={false}
      onError={() => setFailed(true)}
    />
  );
}

function SectionTitle({ title }) {
  return (
    <div className={styles.sectionTitleUnit}>
      <div className={styles.sectionTitleRow}>
        <span className={styles.sectionWing} aria-hidden="true">
          [
        </span>
        <h2 className={styles.sectionTitle}>{title}</h2>
        <span className={styles.sectionWing} aria-hidden="true">
          ]
        </span>
      </div>
    </div>
  );
}

function ProgressFill({ className, progress }) {
  const fillRef = useRef(null);
  const pct = Math.min(100, Math.max(4, progress || 0));

  useLayoutEffect(() => {
    fillRef.current?.style.setProperty("--progress-width", `${pct}%`);
  }, [pct]);

  return <div ref={fillRef} className={className} />;
}

const LibraryShelfCard = memo(function LibraryShelfCard({ item, onNavigate }) {
  const { t } = useTranslation();
  const titleLanguage = useTitleLanguage();
  const animeId = getAnimeIdentity(item);
  const image =
    item.images?.jpg?.large_image_url || item.images?.jpg?.image_url || item.coverImage || "";
  const title = getPreferredAnimeTitle(item, titleLanguage, t("common.untitled"));
  const statusLabel = item.computedStatus
    ? t(`pages.dashboard.statusLabels.${item.computedStatus}`, { defaultValue: t("pages.dashboard.inListStatus") })
    : t("pages.dashboard.inListStatus");
  const totalLabel = item.progressTotalEpisodes > 0 ? item.progressTotalEpisodes : "?";

  let badgeText = null;
  if (item.isFolderMissing) {
    badgeText = t("pages.dashboard.missingFolderBadge");
  }

  return (
    <article className={styles.tacticalPosterCard}>
      <button
        type="button"
        className={styles.cardHitArea}
        onClick={() => onNavigate(animeId)}
        aria-label={t("pages.dashboard.openDetailsAria", { title })}
      />
      <div className={styles.posterWrap}>
        {image ? (
          <img src={image} alt="" className={styles.posterImage} loading="lazy" decoding="async" draggable={false} />
        ) : (
          <div className={styles.posterFallback}>{t("common.noCover")}</div>
        )}
        <div className={styles.posterScrim} />
        {badgeText && (
          <div className={styles.posterTopRow}>
            <span className={styles.posterBadgeDim} data-state="missing">
              {badgeText}
            </span>
          </div>
        )}
        {item.progress > 0 && (
          <div className={styles.posterProgressTrack}>
            <ProgressFill className={styles.posterProgressFill} progress={item.progress} />
          </div>
        )}
      </div>
      <div className={styles.posterCardBody}>
        <h3 className={styles.posterCardTitle}>{title}</h3>
        <div className={styles.posterCardFooter}>
          <span className={styles.posterCardStatus} data-status={item.computedStatus}>
            {statusLabel}
          </span>
          <span className={styles.posterCardCount}>
            {item.progressWatchedCount}/{totalLabel} EPS
          </span>
        </div>
      </div>
    </article>
  );
});

const ReadyToWatchCard = memo(function ReadyToWatchCard({
  item,
  launchingKey,
  onNavigate,
  onPlayEpisode,
}) {
  const { t } = useTranslation();
  const titleLanguage = useTitleLanguage();
  const animeId = getAnimeIdentity(item);
  const title = getPreferredAnimeTitle(item, titleLanguage, t("common.untitled"));
  const image =
    item.images?.jpg?.large_image_url || item.images?.jpg?.image_url || item.coverImage || "";
  const epNum = item.nextEpisode || 1;
  const playKey = `${animeId}-${epNum}`;
  const isLaunching = launchingKey === playKey;
  const totalLabel = item.progressTotalEpisodes > 0 ? item.progressTotalEpisodes : "?";

  return (
    <article className={styles.tacticalPosterCard}>
      <button
        type="button"
        className={styles.cardHitArea}
        onClick={() => onNavigate(animeId)}
        aria-label={t("pages.dashboard.viewDetailsAria", { title })}
      />
      <div className={styles.posterWrap}>
        {image ? (
          <img
            src={image}
            alt=""
            className={styles.posterImage}
            loading="lazy"
            decoding="async"
            draggable={false}
          />
        ) : (
          <div className={styles.posterFallback}>{t("common.noCover")}</div>
        )}

        <div className={styles.posterScrim} />

        <div className={styles.posterTopRow}>
          <span className={styles.posterBadgeCyan}>EP. {epNum}</span>
        </div>

        <div className={styles.posterActionCorner}>
          <Tooltip
            text={isLaunching ? t("pages.dashboard.openingPlayerTooltip") : t("pages.dashboard.playEpisodeTooltip", { ep: epNum })}
            position="top"
            align="end"
          >
            <button
              type="button"
              className={styles.playEpBtn}
              disabled={isLaunching}
              onClick={(event) => {
                event.stopPropagation();
                onPlayEpisode(item);
              }}
              aria-label={t("pages.dashboard.playEpisodeOfAria", { ep: epNum, title })}
            >
              <PlayIcon size={14} />
            </button>
          </Tooltip>
        </div>

        {item.progress > 0 && (
          <div className={styles.posterProgressTrack}>
            <ProgressFill className={styles.posterProgressFill} progress={item.progress} />
          </div>
        )}
      </div>

      <div className={styles.posterCardBody}>
        <h3 className={styles.posterCardTitle}>{title}</h3>
        <div className={styles.posterCardFooter}>
          <span className={styles.posterCardCount}>
            {item.progressWatchedCount}/{totalLabel} EPS
          </span>
          <span className={styles.posterCardStatus}>
            {item.progress || 0}%
          </span>
        </div>
      </div>
    </article>
  );
});

const NewAiredCard = memo(function NewAiredCard({
  item,
  availability,
  torrentsLoading,
  principalFansub,
  onNavigate,
  onOpenTorrent,
}) {
  const { t } = useTranslation();
  const titleLanguage = useTitleLanguage();
  const animeId = item.animeId;
  const image =
    item.anime?.coverImage ||
    item.anime?.images?.jpg?.large_image_url ||
    item.stored?.coverImage ||
    "";
  const animeTitle = getPreferredAnimeTitle(item.anime, titleLanguage, t("common.seriesFallback"));
  const matches = availability?.matches || [];
  const hasPrincipalMatch = Boolean(availability?.hasPrincipalMatch);
  const hasDirectMatch = matches.length > 0;
  const relativeAired = formatRelativeDate(new Date(item.airedAt), { compact: true });

  return (
    <article className={styles.tacticalPosterCard} data-kind="torrent">
      <button
        type="button"
        className={styles.cardHitArea}
        onClick={() => onNavigate(animeId)}
        aria-label={t("pages.dashboard.viewDetailsAria", { title: animeTitle })}
      />
      <div className={styles.posterWrap}>
        {image ? (
          <img
            src={image}
            alt=""
            className={styles.posterImage}
            loading="lazy"
            decoding="async"
            draggable={false}
          />
        ) : (
          <div className={styles.posterFallback}>{t("common.noCover")}</div>
        )}

        <div className={styles.posterScrim} />

        <div className={styles.posterTopRow}>
          <span className={styles.posterBadgeCyan}>EP. {item.ep}</span>
          <span className={styles.posterBadgeDim}>{relativeAired}</span>
        </div>

        <div className={styles.posterActionCorner}>
          {torrentsLoading && !hasDirectMatch ? (
            <span className={styles.scheduleStatusBadge} data-state="upcoming">
              ...
            </span>
          ) : (
            <Tooltip
              text={
                hasPrincipalMatch
                  ? t("pages.dashboard.downloadEpTooltip", { ep: item.ep, fansub: item.assignedFansub || principalFansub || t("pages.dashboard.principalFansubFallback") })
                  : hasDirectMatch
                    ? t("pages.dashboard.torrentsAvailableTooltip", { ep: item.ep })
                    : t("pages.dashboard.searchTorrentTooltip", { ep: item.ep })
              }
              position="top"
              align="end"
            >
              <button
                type="button"
                className={styles.torrentEpBtn}
                data-ready={
                  hasPrincipalMatch
                    ? "principal"
                    : hasDirectMatch
                      ? "available"
                      : undefined
                }
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenTorrent(item, availability);
                }}
                aria-label={
                  hasDirectMatch
                    ? t("pages.dashboard.downloadEpAria", { ep: item.ep, title: animeTitle })
                    : t("pages.dashboard.searchEpAria", { ep: item.ep, title: animeTitle })
                }
              >
                {hasDirectMatch ? (
                  <DownloadIcon size={15} />
                ) : (
                  <SearchIcon size={15} />
                )}
              </button>
            </Tooltip>
          )}
        </div>
      </div>

      <div className={styles.posterCardBody}>
        <h3 className={styles.posterCardTitle}>{animeTitle}</h3>
        <div className={styles.posterCardFooter}>
          <span className={styles.posterCardCount}>
            {item.totalMissingRecent > 1 ? t("pages.dashboard.pendingCount", { count: item.totalMissingRecent }) : t("pages.dashboard.newBadge")}
          </span>
          {item.assignedFansub && (
            <span className={styles.posterCardFansub}>{item.assignedFansub}</span>
          )}
        </div>
      </div>
    </article>
  );
});

function Dashboard() {
  const { t } = useTranslation();
  const titleLanguage = useTitleLanguage();
  const navigate = useNavigate();
  const navType = useNavigationType();
  const isPop = navType === "POP";

  const { data, loadError, reloadStore, setMyAnimes } = useStore();
  const { seasonalAnime, loading, error, retryFetch } = useAnime();
  const { localFilesIndex, performSync, libraryAvailability } = useLibrary();
  const availableLocalFiles = useMemo(() => libraryAvailability === 'available' ? data.localFiles : {}, [libraryAvailability, data.localFiles]);
  const availabilityRef = useRef(null);
  availabilityRef.current = { availability: libraryAvailability, root: normalizeLibraryRoot(data.folderPath) };
  const { allAiringAnime } = useRecentAnimeContext();
  const {
    data: torrentData,
    principalFansub,
    getItemsForFansub,
    ensureFresh: ensureTorrentsFresh,
    isLoading: torrentsLoading,
  } = useTorrent();

  useEffect(() => {
    ensureTorrentsFresh?.();
  }, [ensureTorrentsFresh]);
  const { playingEp, playEpisode, toggleEpisodeWatched, showToast } = usePlayback();

  const [activeShelfTab, setActiveShelfTab] = useState(null);
  const [launchingKey, setLaunchingKey] = useState(null);

  const [torrentModal, setTorrentModal] = useState(null);
  const [searchModal, setSearchModal] = useState(null);
  const [confirmModal, setConfirmModal] = useState(null);
  const [linkModal, setLinkModal] = useState(null);
  const [folderSearch, setFolderSearch] = useState("");

  const isEmptyLibrary = Object.keys(data.myAnimes || {}).length === 0;

  const unlinkedFoldersCount = useMemo(() => {
    return Object.values(availableLocalFiles || {}).filter(
      (folder) =>
        folder &&
        !folder.isTracking &&
        !folder.isLinked &&
        Array.isArray(folder.files) &&
        folder.files.length > 0,
    ).length;
  }, [availableLocalFiles]);

  const headerTelemetry = useMemo(
    () => getWeeklyHeaderTelemetry(data.myAnimes, unlinkedFoldersCount),
    [data.myAnimes, unlinkedFoldersCount],
  );

  // 1. Cola de reproducción local con exclusión mutua (Hero !== UpNextQueue)
  const playbackDeck = useMemo(
    () =>
      buildDashboardPlaybackDeck({
        myAnimes: data.myAnimes,
        localFiles: availableLocalFiles,
        localFilesIndex,
        playingEp,
      }),
    [data.myAnimes, availableLocalFiles, localFilesIndex, playingEp],
  );

  const { todaySchedule, missingAiredEpisodes } = useMemo(
    () =>
      getTodayScheduleAndMissing({
        allAiringAnime,
        myAnimes: data.myAnimes,
        localFiles: availableLocalFiles,
        localFilesIndex,
        principalFansub,
      }),
    [allAiringAnime, data.myAnimes, availableLocalFiles, localFilesIndex, principalFansub],
  );

  const torrentMatchesMap = useMemo(() => {
    if (!torrentData || torrentData.length === 0 || missingAiredEpisodes.length === 0) {
      return {};
    }
    return getBatchEpisodeTorrentAvailability(
      missingAiredEpisodes,
      torrentData,
      principalFansub,
      getItemsForFansub,
    );
  }, [missingAiredEpisodes, torrentData, principalFansub, getItemsForFansub]);

  const heroId = playbackDeck.heroItem ? getAnimeIdentity(playbackDeck.heroItem) : null;
  const { recentlyAdded, nearFinish, resumeOldest, planToWatch } = useMemo(
    () =>
      getLibraryShelfItems(data.myAnimes, availableLocalFiles, localFilesIndex, 20, {
        heroId,
      }),
    [data.myAnimes, availableLocalFiles, localFilesIndex, heroId],
  );

  const defaultShelfTab =
    nearFinish.length > 0 ? "finishing" : resumeOldest.length > 0 ? "resume" : "planning";
  const currentShelfTab = activeShelfTab ?? defaultShelfTab;

  const untrackedSeasonal = useMemo(() => {
    const myAnimesMap = data.myAnimes || {};
    return (seasonalAnime || [])
      .filter((anime) => {
        const id = getAnimeIdentity(anime);
        return id && !myAnimesMap[id] && !myAnimesMap[Number(id)];
      })
      .slice(0, 12);
  }, [seasonalAnime, data.myAnimes]);

  const shelfTabs = useMemo(
    () => [
      {
        id: "finishing",
        label: t("pages.dashboard.tabFinishing"),
        icon: <CheckIcon size={15} />,
        panelId: "dash-shelf-finishing",
      },
      {
        id: "resume",
        label: t("pages.dashboard.tabResume"),
        icon: <ClockIcon size={15} />,
        panelId: "dash-shelf-resume",
      },
      {
        id: "planning",
        label: t("pages.dashboard.tabPlanning"),
        icon: <BookmarkIcon size={15} />,
        panelId: "dash-shelf-planning",
      },
    ],
    [t],
  );

  const shelfPanels = {
    finishing: {
      panelId: "dash-shelf-finishing",
      items: nearFinish,
      emptyTitle: t("pages.dashboard.emptyFinishingTitle"),
      emptyDesc: t("pages.dashboard.emptyFinishingDesc"),
      carouselAria: t("pages.dashboard.finishingCarouselAria"),
    },
    resume: {
      panelId: "dash-shelf-resume",
      items: resumeOldest,
      emptyTitle: t("pages.dashboard.emptyResumeTitle"),
      emptyDesc: t("pages.dashboard.emptyResumeDesc"),
      carouselAria: t("pages.dashboard.resumeCarouselAria"),
    },
    planning: {
      panelId: "dash-shelf-planning",
      items: planToWatch,
      emptyTitle: t("pages.dashboard.emptyPlanningTitle"),
      emptyDesc: t("pages.dashboard.emptyPlanningDesc"),
      carouselAria: t("pages.dashboard.planningCarouselAria"),
    },
  };
  const activeShelfPanel = shelfPanels[currentShelfTab] || shelfPanels.planning;

  const handleNavigateToAnime = useCallback(
    (animeId) => {
      if (!animeId) return;
      navigate(`/anime/${animeId}`);
    },
    [navigate],
  );

  const handlePlayItem = useCallback(
    async (item) => {
      if (!item?.nextEpisodeFile?.path) return;
      const animeId = getAnimeIdentity(item);
      const epNum = item.nextEpisode;
      const key = `${animeId}-${epNum}`;
      setLaunchingKey(key);
      try {
        await playEpisode({
          animeId,
          episodeNumber: epNum,
          filePath: item.nextEpisodeFile.path,
          candidateFiles: item.candidateFiles || [],
        });
      } finally {
        setLaunchingKey(null);
      }
    },
    [playEpisode],
  );

  const handleMarkHeroWatched = useCallback(
    async (heroItem) => {
      if (!heroItem) return;
      const animeId = getAnimeIdentity(heroItem);
      const epNum = heroItem.nextEpisode;
      if (!animeId || !Number.isFinite(epNum)) return;

      await toggleEpisodeWatched(animeId, epNum, false);
      const heroTitle = getPreferredAnimeTitle(heroItem, titleLanguage, t("common.seriesFallback"));
      showToast?.(
        t("pages.dashboard.toastEpWatched", { ep: epNum }),
        "success",
        6000,
        {
          title: heroTitle,
          poster: heroItem.coverImage || heroItem.images?.jpg?.large_image_url || heroItem.bannerImage || "",
          action: {
            label: t("common.undo").toUpperCase(),
            onClick: async () => {
              await toggleEpisodeWatched(animeId, epNum, true);
            },
          },
        },
      );
    },
    [toggleEpisodeWatched, showToast, t, titleLanguage],
  );

  const handleOpenMissingTorrent = useCallback((missingItem, availability) => {
    const animeTitle = getPreferredAnimeTitle(
      missingItem.anime,
      titleLanguage,
      t("common.seriesFallback"),
    );
    const malId = missingItem.animeId;
    const matches = availability?.matches || [];

    if (matches.length > 0) {
      setTorrentModal({ items: matches, animeTitle, malId, episodeNumber: missingItem.ep });
      return;
    }

    setSearchModal({ title: animeTitle, malId });
  }, [t, titleLanguage]);

  const handleAcceptFolder = async (animeId, folderName, fallbackEntry) => {
    try {
      let accepted = false;
    const nextMyAnimes = await setMyAnimes((prev, state) => {
      const current = prev[animeId];
      if (!current || current.folderName !== fallbackEntry.folderName || current.linkedFolderKind !== fallbackEntry.linkedFolderKind ||
          availabilityRef.current.availability !== 'available' ||
          availabilityRef.current.root !== normalizeLibraryRoot(state.folderPath) ||
          !isAvailableLinkFolder(folderName, animeId, state.localFiles, prev)) return prev;
      accepted = true;
      return { ...prev, [animeId]: acceptSuggestedFolder(current, findFolderByIdentity(state.localFiles, folderName)?.[1], { myAnimes: prev }) };
    }, { awaitSave: true });
    if (!accepted) { showToast?.(t("pages.dashboard.toastFolderUnavailable"), 'warn'); return; }
    setConfirmModal(null);
    setLinkModal(null);
    performSync(nextMyAnimes);
    } catch {
      showToast?.(t("pages.dashboard.toastFolderLinkError"), "warn");
    }
  };

  const handleRejectFolder = async (animeId, folderName, fallbackEntry) => {
    setConfirmModal(null);
    const nextMyAnimes = await setMyAnimes((prev, state) => ({
      ...prev,
      [animeId]: rejectSuggestedFolder(prev[animeId] || fallbackEntry, findFolderByIdentity(state.localFiles, folderName)?.[1] || folderName),
    }));
    performSync(nextMyAnimes);
  };

  const handleToggleSeasonalLibrary = useCallback(
    async (anime, rawAnimeId) => {
      const animeId = rawAnimeId || getAnimeIdentity(anime);
      if (!animeId) return;

      const entry = buildStoredAnimeEntry(anime, { malId: animeId });
      await setMyAnimes((prev) => ({
        ...prev,
        [animeId]: entry,
      }));
      showToast?.(t("pages.dashboard.toastAddedToLibrary", { title: getPreferredAnimeTitle(entry, titleLanguage, entry.title) }), "success");

      const candidates = getCandidateFolders(entry, availableLocalFiles);
      if (candidates.length === 0) return;

      if (candidates.length === 1) {
        const folder = candidates[0];
        setConfirmModal({
          variant: "primary",
          badge: t("pages.dashboard.linkModalBadge"),
          title: t("pages.dashboard.linkModalTitle"),
          message: t("pages.dashboard.linkModalMessage", {
            folder: folder.folderName || folder.key,
            count: folder.files?.length || 0,
          }),
          confirmLabel: t("pages.dashboard.linkModalConfirm"),
          onConfirm: () => handleAcceptFolder(animeId, folder.groupId || folder.key || folder.folderName, entry),
          onCancel: () => handleRejectFolder(animeId, folder.groupId || folder.key || folder.folderName, entry),
        });
        return;
      }

      setLinkModal({ animeId, entry, folders: candidates });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [availableLocalFiles, setMyAnimes, showToast, t, titleLanguage],
  );

  const filteredModalFolders = useMemo(() => {
    const folders = linkModal?.folders || [];
    if (!folderSearch.trim()) return folders;
    const query = folderSearch.toLowerCase();
    return folders.filter((folder) => (folder.folderName || folder.key).toLowerCase().includes(query));
  }, [folderSearch, linkModal]);

  const { heroItem, upNextQueue } = playbackDeck;
  const fallbackLibraryHero = !heroItem
    ? recentlyAdded[0] || nearFinish[0] || resumeOldest[0] || planToWatch[0] || null
    : null;

  if (loadError) {
    return (
      <div className={styles.page}>
        <HudHeader title={t("pages.dashboard.title")} kicker={t("pages.dashboard.kicker")} />
        <RetryPanel message={t("pages.dashboard.loadError")} onRetry={reloadStore} />
      </div>
    );
  }

  if (loading && isEmptyLibrary) {
    return (
      <div className={styles.page}>
        <HudHeader title={t("pages.dashboard.title")} kicker={t("pages.dashboard.kicker")} />
        <div className={styles.onboardingPanel} aria-busy="true">
          <LoadingSpinner size={48} />
          <p className={styles.onboardingDesc}>{t("pages.dashboard.loadingLibrary")}</p>
        </div>
      </div>
    );
  }

  if (error && isEmptyLibrary) {
    return (
      <div className={styles.page}>
        <HudHeader title={t("pages.dashboard.title")} kicker={t("pages.dashboard.kicker")} />
        <RetryPanel message={t("pages.dashboard.catalogError")} onRetry={retryFetch} />
      </div>
    );
  }

  return (
    <>
      <div className={styles.page} data-instant={isPop ? "true" : undefined}>
        <HudHeader
          title={t("pages.dashboard.title")}
          kicker={t("pages.dashboard.kicker")}
          meta={
            <div className={styles.headerTelemetry} aria-label={t("pages.dashboard.weeklySummaryAria")}>
              <span className={styles.telemetryMetric}>
                <strong>{headerTelemetry.activeWatchingCount}</strong> {t("pages.dashboard.watchingCount")}
              </span>
              <span className={styles.metaDot} aria-hidden="true">
                ·
              </span>
              <span className={`${styles.telemetryMetric} ${styles.telemetrySuccess}`}>
                <strong>{t("pages.dashboard.weeklyEps", { count: headerTelemetry.weeklyEpisodesCount })}</strong> {t("pages.dashboard.thisWeek")}
              </span>
            </div>
          }
        />

        {isEmptyLibrary ? (
          <>
            <section className={styles.onboardingPanel}>
              <h2 className={styles.onboardingTitle}>{t("pages.dashboard.welcomeTitle")}</h2>
              <p className={styles.onboardingDesc}>
                {data.folderPath
                  ? t("pages.dashboard.welcomeHasFolder")
                  : t("pages.dashboard.welcomeNoFolder")}
              </p>
              <div className={styles.heroActions}>
                <button
                  type="button"
                  className={styles.btnPrimaryPlay}
                  onClick={() => navigate("/discover")}
                >
                  <CompassIcon size={15} />
                  <span>{t("pages.dashboard.exploreSeason")}</span>
                </button>
                <button
                  type="button"
                  className={styles.btnSecondaryHud}
                  onClick={() => navigate("/library")}
                >
                  <FolderIcon size={15} />
                  <span>{data.folderPath ? t("pages.dashboard.openLibrary") : t("pages.dashboard.linkFolder")}</span>
                </button>
              </div>
            </section>

            <RecentActivity key={normalizeLibraryRoot(data.folderPath)} />

            {untrackedSeasonal.length > 0 && (
              <section className={styles.sectionBlock}>
                <header className={styles.sectionHeader} data-tone="cyan">
                  <SectionTitle title={t("pages.dashboard.airingSection")} />
                  <div className={styles.sectionRightMeta}>
                    <span className={styles.sectionCountBadge}>
                      <strong>{untrackedSeasonal.length}</strong> {t("pages.dashboard.seriesWord", { count: untrackedSeasonal.length })}
                    </span>
                    <button
                      type="button"
                      className={styles.sectionActionLink}
                      onClick={() => navigate("/discover")}
                    >
                      {t("pages.dashboard.viewAll")}
                    </button>
                  </div>
                </header>
                <TacticalCarousel
                  id="dash-empty-seasonal"
                  ariaLabel={t("pages.dashboard.airingSection")}
                >
                  {untrackedSeasonal.map((anime) => (
                    <DiscoverAnimeCard
                      key={getAnimeIdentity(anime)}
                      anime={anime}
                      inLibraryData={null}
                      onToggleLibrary={handleToggleSeasonalLibrary}
                      instant={isPop}
                    />
                  ))}
                </TacticalCarousel>
              </section>
            )}
          </>
        ) : (
          <>
            <section className={styles.topBentoGrid} aria-label={t("pages.dashboard.featuredAria")}>
              {heroItem ? (
                <article
                  className={styles.heroSpotlight}
                  data-mode={heroItem.heroMode}
                  data-clickable="true"
                >
                  <HeroBackdropImage
                    key={heroItem.bannerImage || heroItem.images?.jpg?.large_image_url || heroItem.coverImage || ""}
                    src={heroItem.bannerImage || heroItem.images?.jpg?.large_image_url || heroItem.coverImage}
                    className={styles.heroBackdrop}
                  />
                  <div className={styles.heroVignette} />

                  <div className={styles.heroContent}>
                    <div className={styles.heroKickerRow}>
                      <span
                        className={styles.heroKickerBadge}
                        data-mode={heroItem.heroMode}
                      >
                        <span className={styles.livePulseDot} />
                        <span>
                          {heroItem.heroMode === "PLAYING"
                            ? t("pages.dashboard.playingEp", { ep: heroItem.activePlayingEp })
                            : heroItem.heroMode === "PREMIERE"
                              ? t("pages.dashboard.readyToStart")
                              : t("pages.dashboard.continueWatching")}
                        </span>
                      </span>

                      {heroItem.unwatchedLocalCount > 1 && (
                        <span className={styles.heroDiskBadge}>
                          {t("pages.dashboard.availableCount", { count: heroItem.unwatchedLocalCount })}
                        </span>
                      )}
                    </div>

                    <h2 className={styles.heroTitle}>
                      <button
                        type="button"
                        className={styles.heroTitleLink}
                        onClick={() => handleNavigateToAnime(getAnimeIdentity(heroItem))}
                        aria-label={t("pages.dashboard.openDetailsAria", {
                          title: getPreferredAnimeTitle(heroItem, titleLanguage, heroItem.title || ""),
                        })}
                      >
                        {getPreferredAnimeTitle(heroItem, titleLanguage, heroItem.title || "")}
                      </button>
                    </h2>

                    <div className={styles.heroMetaStrip}>
                      <span className={styles.heroStatusTag}>
                        {heroItem.computedStatus
                          ? t(`pages.dashboard.statusLabels.${heroItem.computedStatus}`, { defaultValue: t("pages.dashboard.statusLabels.WATCHING") })
                          : t("pages.dashboard.statusLabels.WATCHING")}
                      </span>
                      <div className={styles.heroProgressGroup}>
                        <span>
                          {heroItem.progressWatchedCount} /{" "}
                          {heroItem.progressTotalEpisodes || "?"} EPS
                        </span>
                        <div className={styles.heroProgressTrack}>
                          <ProgressFill className={styles.heroProgressFill} progress={heroItem.progress} />
                        </div>
                        <span className={styles.heroProgressPct}>{heroItem.progress || 0}%</span>
                      </div>
                    </div>

                    <div className={styles.heroActions}>
                      <button
                        type="button"
                        className={styles.btnPrimaryPlay}
                        disabled={
                          launchingKey === `${getAnimeIdentity(heroItem)}-${heroItem.nextEpisode}`
                        }
                        onClick={() => handlePlayItem(heroItem)}
                      >
                        <PlayIcon size={13} />
                        <span>
                          {launchingKey === `${getAnimeIdentity(heroItem)}-${heroItem.nextEpisode}`
                            ? t("pages.dashboard.openingPlayer")
                            : t("pages.dashboard.playEp", { ep: heroItem.nextEpisode })}
                        </span>
                      </button>

                      <Tooltip
                        text={t("pages.dashboard.markEpWatched", { ep: heroItem.nextEpisode })}
                        position="top"
                      >
                        <button
                          type="button"
                          className={styles.btnIconHud}
                          onClick={() => handleMarkHeroWatched(heroItem)}
                          aria-label={t("pages.dashboard.markEpWatched", { ep: heroItem.nextEpisode })}
                        >
                          <CheckIcon size={16} />
                        </button>
                      </Tooltip>
                    </div>
                  </div>
                </article>
              ) : (
                <article className={styles.heroSpotlight}>
                  {fallbackLibraryHero && (
                    <HeroBackdropImage
                      key={fallbackLibraryHero.bannerImage || fallbackLibraryHero.images?.jpg?.large_image_url || fallbackLibraryHero.coverImage || ""}
                      src={fallbackLibraryHero.bannerImage || fallbackLibraryHero.images?.jpg?.large_image_url || fallbackLibraryHero.coverImage}
                      className={styles.heroBackdrop}
                    />
                  )}
                  <div className={styles.heroVignette} />
                  <div className={styles.heroContent}>
                    <div className={styles.heroKickerRow}>
                      <span className={styles.heroKickerBadge}>{t("pages.dashboard.upToDateOnDisk")}</span>
                    </div>
                    <h2 className={styles.heroTitle}>
                      {fallbackLibraryHero
                        ? getPreferredAnimeTitle(fallbackLibraryHero, titleLanguage, fallbackLibraryHero.title || "")
                        : t("pages.dashboard.noPendingEpisodesTitle")}
                    </h2>
                    <p className={styles.onboardingDesc}>
                      {missingAiredEpisodes.length > 0
                        ? t("pages.dashboard.missingAiredDesc", { count: missingAiredEpisodes.length })
                        : t("pages.dashboard.noPendingLocalDesc")}
                    </p>
                    <div className={styles.heroActions}>
                      {fallbackLibraryHero && (
                        <button
                          type="button"
                          className={styles.btnPrimaryPlay}
                          onClick={() =>
                            handleNavigateToAnime(getAnimeIdentity(fallbackLibraryHero))
                          }
                        >
                          <FileTextIcon size={14} />
                          <span>{t("pages.dashboard.viewDetails")}</span>
                        </button>
                      )}
                      <Tooltip text={t("pages.dashboard.goToTorrents")} position="top">
                        <button
                          type="button"
                          className={styles.btnIconHud}
                          onClick={() => navigate("/torrents")}
                          aria-label={t("pages.dashboard.goToTorrents")}
                        >
                          <DownloadIcon size={16} />
                        </button>
                      </Tooltip>
                      <Tooltip text={t("pages.dashboard.goToLibrary")} position="top">
                        <button
                          type="button"
                          className={styles.btnIconHud}
                          onClick={() => navigate("/library")}
                          aria-label={t("pages.dashboard.goToLibrary")}
                        >
                          <FolderIcon size={16} />
                        </button>
                      </Tooltip>
                    </div>
                  </div>
                </article>
              )}

              <aside className={styles.schedulePanel} aria-label={t("pages.dashboard.upcomingAria")}>
                <header className={styles.scheduleHeader}>
                  <div className={styles.scheduleTitleGroup}>
                    <CalendarIcon size={14} />
                    <span>{t("pages.dashboard.upcomingTitle")}</span>
                  </div>
                  {todaySchedule.length > 0 && (
                    <span className={styles.scheduleDayPill}>
                      {t("pages.dashboard.airingCountPill", { count: todaySchedule.length })}
                    </span>
                  )}
                </header>

                {todaySchedule.length === 0 ? (
                  <div className={styles.scheduleEmpty}>
                    <span className={styles.scheduleEmptyTitle}>{t("pages.dashboard.noUpcomingTitle")}</span>
                    <p className={styles.scheduleEmptyDesc}>
                      {t("pages.dashboard.noUpcomingDesc")}
                    </p>
                  </div>
                ) : (
                  <div className={styles.scheduleList}>
                    {todaySchedule.slice(0, 4).map((item) => {
                      const animeTitle = getPreferredAnimeTitle(
                        item.anime,
                        titleLanguage,
                        t("common.seriesFallback"),
                      );
                      const thumb =
                        item.anime?.coverImage ||
                        item.anime?.images?.jpg?.large_image_url ||
                        "";
                      const countdownLabel = formatUpcomingTimestamp(item.airingAt);
                      const key = `${item.animeId}-${item.nextEp}`;

                      return (
                        <button
                          key={key}
                          type="button"
                          className={styles.scheduleRow}
                          onClick={() => handleNavigateToAnime(item.animeId)}
                        >
                          {thumb ? (
                            <img
                              src={thumb}
                              alt=""
                              className={styles.scheduleThumb}
                              loading="lazy"
                              decoding="async"
                              draggable={false}
                            />
                          ) : (
                            <div className={styles.scheduleThumb} />
                          )}
                          <div className={styles.scheduleInfo}>
                            <span className={styles.scheduleAnimeTitle}>{animeTitle}</span>
                            <span className={styles.scheduleSubmeta}>
                              {t("pages.dashboard.episodeN", { ep: item.nextEp })}
                            </span>
                          </div>
                          <span
                            className={styles.scheduleStatusBadge}
                            data-state="upcoming"
                          >
                            {countdownLabel}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}

                <footer className={styles.scheduleFooter}>
                  <button
                    type="button"
                    className={styles.scheduleLinkBtn}
                    onClick={() => navigate("/recent?tab=horario")}
                  >
                    {t("pages.dashboard.viewSchedule")}
                  </button>
                  {unlinkedFoldersCount > 0 && (
                    <button
                      type="button"
                      className={styles.scheduleLinkBtn}
                      onClick={() => navigate("/library?view=local")}
                    >
                      {t("pages.dashboard.unlinkedCount", { count: unlinkedFoldersCount })}
                    </button>
                  )}
                </footer>
              </aside>
            </section>

            <RecentActivity key={normalizeLibraryRoot(data.folderPath)} />

            {upNextQueue.length > 0 && (
              <section className={styles.sectionBlock} aria-label={t("pages.dashboard.readyOnDiskAria")}>
                <header className={styles.sectionHeader} data-tone="cyan">
                  <SectionTitle title={t("pages.dashboard.readyToWatchTitle")} />
                  <div className={styles.sectionRightMeta}>
                    <span className={styles.sectionCountBadge}>
                      <strong>{upNextQueue.length}</strong>{" "}
                      {t("pages.dashboard.seriesWord", { count: upNextQueue.length })}
                    </span>
                    <button
                      type="button"
                      className={styles.sectionActionLink}
                      onClick={() => navigate("/library?lib=LINKED")}
                    >
                      {t("pages.dashboard.viewLibrary")}
                    </button>
                  </div>
                </header>

                <TacticalCarousel
                  id="dash-ready-to-watch"
                  ariaLabel={t("pages.dashboard.readyCarouselAria")}
                >
                  {upNextQueue.slice(0, MAX_READY_CAROUSEL_ITEMS).map((item) => (
                    <ReadyToWatchCard
                      key={getAnimeIdentity(item)}
                      item={item}
                      launchingKey={launchingKey}
                      onNavigate={handleNavigateToAnime}
                      onPlayEpisode={handlePlayItem}
                    />
                  ))}
                </TacticalCarousel>
              </section>
            )}

            {missingAiredEpisodes.length > 0 && (
              <section
                className={styles.sectionBlock}
                aria-label={t("pages.dashboard.newAiredAria")}
              >
                <header className={styles.sectionHeader}>
                  <SectionTitle title={t("pages.dashboard.newEpisodesTitle")} />
                  <div className={styles.sectionRightMeta}>
                    <span className={styles.sectionCountBadge}>
                      <strong>{missingAiredEpisodes.length}</strong>{" "}
                      {t("pages.dashboard.episodeWord", { count: missingAiredEpisodes.length })}
                    </span>
                    <button
                      type="button"
                      className={styles.sectionActionLink}
                      onClick={() => navigate("/recent")}
                    >
                      {t("pages.dashboard.viewRecent")}
                    </button>
                  </div>
                </header>

                <TacticalCarousel
                  id="dash-new-episodes"
                  ariaLabel={t("pages.dashboard.newAiredAria")}
                >
                  {missingAiredEpisodes.map((missingItem) => (
                    <NewAiredCard
                      key={missingItem.key}
                      item={missingItem}
                      availability={torrentMatchesMap[missingItem.key] || null}
                      torrentsLoading={torrentsLoading}
                      principalFansub={principalFansub}
                      onNavigate={handleNavigateToAnime}
                      onOpenTorrent={handleOpenMissingTorrent}
                    />
                  ))}
                </TacticalCarousel>
              </section>
            )}

            <section className={styles.sectionBlock} aria-label={t("pages.dashboard.myCollectionAria")}>
              <header className={styles.sectionHeader} data-tone="green">
                <SectionTitle title={t("pages.dashboard.myCollectionTitle")} />

                <TacticalTabs
                  tabs={shelfTabs}
                  activeTab={currentShelfTab}
                  onChange={setActiveShelfTab}
                  ariaLabel={t("pages.dashboard.shelfTabsAria")}
                />
              </header>

              <div
                id={activeShelfPanel.panelId}
                role="tabpanel"
                aria-labelledby={`tactical-tab-${currentShelfTab}`}
              >
                {activeShelfPanel.items.length === 0 ? (
                  <div className={styles.emptyDeckBox}>
                    <div className={styles.emptyDeckCopy}>
                      <h3 className={styles.emptyDeckTitle}>{activeShelfPanel.emptyTitle}</h3>
                      <p className={styles.emptyDeckDesc}>{activeShelfPanel.emptyDesc}</p>
                    </div>
                  </div>
                ) : (
                  <TacticalCarousel
                    key={activeShelfPanel.panelId}
                    id={activeShelfPanel.panelId}
                    ariaLabel={activeShelfPanel.carouselAria}
                  >
                    {activeShelfPanel.items.map((item) => (
                      <LibraryShelfCard
                        key={getAnimeIdentity(item)}
                        item={item}
                        onNavigate={handleNavigateToAnime}
                      />
                    ))}
                  </TacticalCarousel>
                )}
              </div>
            </section>
          </>
        )}
      </div>

      {/* Fuera de .page para que transform en el contenedor de scroll no rompa position: fixed */}
      <TorrentDownloadModal
        isOpen={Boolean(torrentModal)}
        onClose={() => setTorrentModal(null)}
        animeTitle={torrentModal?.animeTitle || ""}
        items={torrentModal?.items || []}
        malId={torrentModal?.malId || null}
        episodeNumber={torrentModal?.episodeNumber ?? null}
      />

      <TorrentSearchModal
        isOpen={Boolean(searchModal)}
        onClose={() => setSearchModal(null)}
        animeTitle={searchModal?.title || ""}
        malId={searchModal?.malId || null}
      />

      {confirmModal && (
        <ConfirmModal
          isOpen={true}
          title={confirmModal.title}
          message={confirmModal.message}
          confirmLabel={confirmModal.confirmLabel}
          variant={confirmModal.variant}
          badge={confirmModal.badge}
          onConfirm={confirmModal.onConfirm}
          onCancel={confirmModal.onCancel || (() => setConfirmModal(null))}
        />
      )}

      {linkModal && (
        <FolderLinkModal
          isOpen={true}
          animeTitle={getPreferredAnimeTitle(linkModal.entry, titleLanguage, linkModal.entry?.title || "")}
          folders={filteredModalFolders}
          searchQuery={folderSearch}
          onSearchChange={setFolderSearch}
          onSelectFolder={(folderName) =>
            handleAcceptFolder(linkModal.animeId, folderName, linkModal.entry)
          }
          onClose={() => {
            setLinkModal(null);
            setFolderSearch("");
          }}
        />
      )}
    </>
  );
}

export default Dashboard;
