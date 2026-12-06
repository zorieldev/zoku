import { useMemo, useCallback } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useStore } from "../../hooks/useStore";
import { useOptionalAnime } from "../../context/AnimeContext";
import { useTitleLanguage } from "../../hooks/useTitleLanguage";
import {
  computeBaseStats,
  computeOverviewStatsSection,
  computeHabitsStatsSection,
  computeLibraryStatsSection,
  computeRatingsStatsSection,
  computeStatsForMonth,
  computeStatsForYear,
  computeDrillDownForMonth,
  computeDrillDownForYear,
} from "../../utils/stats";
import HudHeader from "../../components/ui/HudHeader";
import TacticalTabs from "../../components/ui/TacticalTabs";
import {
  BarChartIcon,
  CalendarIcon,
  LibraryIcon,
  StarIcon,
  GridIcon,
  PlayCircleIcon,
  EditNoteIcon,
} from "../../components/icons";
import StatsOverviewTab from "./StatsOverviewTab";
import StatsHabitsTab from "./StatsHabitsTab";
import StatsLibraryTab from "./StatsLibraryTab";
import StatsRatingsTab from "./StatsRatingsTab";
import { getOriginModes } from "./statsHelpers";
import styles from "./Stats.module.css";

const ORIGIN_ICONS = {
  all: GridIcon,
  player: PlayCircleIcon,
  manual: EditNoteIcon,
};

const STATS_TAB_META = [
  {
    id: "overview",
    labelKey: "pages.stats.tabOverview",
    icon: <BarChartIcon size={16} />,
    panelId: "stats-panel-overview",
  },
  {
    id: "habits",
    labelKey: "pages.stats.tabHabits",
    icon: <CalendarIcon size={16} />,
    panelId: "stats-panel-habits",
  },
  {
    id: "library",
    labelKey: "pages.stats.tabLibrary",
    icon: <LibraryIcon size={16} />,
    panelId: "stats-panel-library",
  },
  {
    id: "ratings",
    labelKey: "pages.stats.tabRatings",
    icon: <StarIcon size={16} />,
    panelId: "stats-panel-ratings",
  },
];

const VALID_TABS = new Set(["overview", "habits", "library", "ratings"]);
const VALID_ORIGINS = new Set(["all", "player", "manual"]);
const VALID_MODES = new Set(["rel", "cal"]);
const VALID_RANGES = new Set(["day", "week", "month", "year"]);
const VALID_CAL_VIEWS = new Set(["month", "year"]);
const EMPTY_SEASONAL_CATALOG = [];

function Stats() {
  const { t } = useTranslation();
  const titleLanguage = useTitleLanguage();
  const { data, loading, loadError, reloadStore } = useStore();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();

  const statsTabs = useMemo(
    () => STATS_TAB_META.map((tab) => ({ ...tab, label: t(tab.labelKey) })),
    [t],
  );
  const originModes = useMemo(() => getOriginModes(t), [t]);

  const rawTab = searchParams.get("tab");
  const activeTab = VALID_TABS.has(rawTab) ? rawTab : "overview";

  const rawOrigin = searchParams.get("origin");
  const activeOrigin = VALID_ORIGINS.has(rawOrigin) ? rawOrigin : "all";

  const rawMode = searchParams.get("mode");
  const rangeMode = VALID_MODES.has(rawMode) ? rawMode : "rel";

  const rawRange = searchParams.get("range");
  const activeRange = VALID_RANGES.has(rawRange) ? rawRange : "week";

  const rawCalView = searchParams.get("view");
  const calView = VALID_CAL_VIEWS.has(rawCalView) ? rawCalView : "month";

  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth();

  const parsedYear = Number.parseInt(searchParams.get("year") ?? "", 10);
  const calYear =
    Number.isFinite(parsedYear) && parsedYear >= 1970 && parsedYear <= currentYear
      ? parsedYear
      : currentYear;

  const parsedMonth = Number.parseInt(searchParams.get("month") ?? "", 10);
  const calMonth =
    Number.isFinite(parsedMonth) && parsedMonth >= 0 && parsedMonth <= 11
      ? parsedMonth
      : currentMonth;

  const updateParams = useCallback(
    (patch) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          Object.entries(patch).forEach(([key, value]) => {
            if (value === null || value === undefined || value === "") {
              next.delete(key);
            } else {
              next.set(key, String(value));
            }
          });
          return next;
        },
        { replace: true, state: location.state },
      );
    },
    [setSearchParams, location.state],
  );

  const handleTabChange = useCallback(
    (tabId) => {
      updateParams({ tab: tabId === "overview" ? null : tabId });
    },
    [updateParams],
  );

  const handleOriginChange = useCallback(
    (originId) => {
      updateParams({ origin: originId === "all" ? null : originId });
    },
    [updateParams],
  );

  const handleRangeChange = useCallback(
    (rangeId) => {
      updateParams({ range: rangeId === "week" ? null : rangeId });
    },
    [updateParams],
  );

  const handleCalViewChange = useCallback(
    (viewId) => {
      updateParams({
        view: viewId === "month" ? null : viewId,
        month: viewId === "year" ? null : calMonth,
      });
    },
    [updateParams, calMonth],
  );

  // Cómputo base + sección de la pestaña activa (evita calcular las 4 pestañas en el primer montaje)
  const baseStats = useMemo(
    () =>
      computeBaseStats(data?.myAnimes, {
        origin: activeOrigin,
        titleLanguage,
      }),
    [data?.myAnimes, activeOrigin, titleLanguage],
  );

  const animeContext = useOptionalAnime();
  const seasonalCatalog =
    (animeContext?.seasonalAnime?.length ? animeContext.seasonalAnime : null) ||
    data?.settings?.seasonalCache?.data ||
    data?.lastSeasonalCatalog ||
    EMPTY_SEASONAL_CATALOG;

  const activeTabStats = useMemo(() => {
    switch (activeTab) {
      case "habits":
        return computeHabitsStatsSection(baseStats);
      case "library":
        return computeLibraryStatsSection(baseStats, seasonalCatalog);
      case "ratings":
        return computeRatingsStatsSection(baseStats);
      case "overview":
      default:
        return computeOverviewStatsSection(baseStats);
    }
  }, [activeTab, baseStats, seasonalCatalog]);

  const stats = useMemo(
    () => ({ ...baseStats, ...activeTabStats }),
    [baseStats, activeTabStats],
  );

  const totalWatchEvents = stats.allEvents?.length || 0;
  const libraryAnimesCount = Object.keys(data?.myAnimes || {}).length;
  // Solo se considera completamente vacía si el usuario no tiene series en biblioteca y no tiene registros
  const isCompletelyEmpty = totalWatchEvents === 0 && libraryAnimesCount === 0;
  const isCalendar = rangeMode === "cal";

  const hasEvents = stats.events && stats.events.length > 0;
  const calStats = useMemo(() => {
    if (!isCalendar || !hasEvents) return null;
    if (calView === "month") return computeStatsForMonth(stats.events, calYear, calMonth);
    return computeStatsForYear(stats.events, calYear);
  }, [isCalendar, hasEvents, calView, calYear, calMonth, stats.events]);

  const calDrillDown = useMemo(() => {
    if (!isCalendar || !hasEvents) return null;
    if (calView === "month") return computeDrillDownForMonth(stats.events, calYear, calMonth);
    return computeDrillDownForYear(stats.events, calYear);
  }, [isCalendar, hasEvents, calView, calYear, calMonth, stats.events]);

  const rangeStats = isCalendar
    ? calStats || { hours: 0, minutes: 0, totalMinutes: 0, episodes: 0, series: 0 }
    : stats.range?.[activeRange] || { hours: 0, minutes: 0, totalMinutes: 0, episodes: 0, series: 0 };

  const handleCalNavigate = useCallback(
    (direction) => {
      const currentNow = new Date();
      if (calView === "month") {
        if (direction < 0) {
          if (calMonth === 0) {
            updateParams({ year: calYear - 1, month: 11 });
          } else {
            updateParams({ month: calMonth - 1 });
          }
        } else {
          const nextMonth = calMonth === 11 ? 0 : calMonth + 1;
          const nextYear = calMonth === 11 ? calYear + 1 : calYear;
          if (
            nextYear > currentNow.getFullYear() ||
            (nextYear === currentNow.getFullYear() && nextMonth > currentNow.getMonth())
          ) {
            return;
          }
          updateParams({ year: nextYear, month: nextMonth });
        }
      } else {
        if (direction < 0) {
          updateParams({ year: calYear - 1 });
        } else {
          const nextYear = calYear + 1;
          if (nextYear > currentNow.getFullYear()) return;
          updateParams({ year: nextYear });
        }
      }
    },
    [calView, calMonth, calYear, updateParams],
  );

  const switchRangeMode = useCallback(
    (mode) => {
      const currentNow = new Date();
      if (mode === "cal") {
        updateParams({
          mode: "cal",
          range: null,
          view: null,
          year: currentNow.getFullYear(),
          month: currentNow.getMonth(),
        });
      } else {
        updateParams({
          mode: null,
          range: null,
          view: null,
          year: null,
          month: null,
        });
      }
    },
    [updateParams],
  );

  const headerMeta = useMemo(() => {
    if (loading) return t("pages.stats.metaLoading");
    if (loadError) return t("pages.stats.metaUnavailable");
    const count = activeTab === "library"
      ? libraryAnimesCount
      : activeTab === "ratings"
      ? stats.ratings?.totalRatedSeries || 0
      : stats.events?.length || 0;
    const label = activeTab === "library"
      ? t("pages.stats.metaLibrary")
      : activeTab === "ratings"
      ? t("pages.stats.metaRatings")
      : t("pages.stats.metaViews");
    return (
      <div className={styles.headerMeta}>
        <span><strong>{count}</strong> {label}</span>
      </div>
    );
  }, [loading, loadError, activeTab, libraryAnimesCount, stats.ratings?.totalRatedSeries, stats.events?.length, t]);

  return (
    <div className={styles.page}>
      <HudHeader
        className={styles.statsHeader}
        title={t("pages.stats.title")}
        kicker={t("pages.stats.kicker")}
        meta={headerMeta}
        rightSlot={
          <TacticalTabs
            tabs={statsTabs}
            activeTab={activeTab}
            onChange={handleTabChange}
            ariaLabel={t("pages.stats.tabsAria")}
          />
        }
      />

      {loading ? (
        <div className={styles.loadingState} role="status" aria-busy="true">
          <p>{t("pages.stats.loading")}</p>
          <div className={styles.loadingMetrics} aria-hidden="true">
            <span /><span /><span /><span />
          </div>
        </div>
      ) : loadError ? (
        <div className={styles.emptyState} role="alert">
          <h2 className={styles.emptyTitle}>{t("pages.stats.loadErrorTitle")}</h2>
          <p className={styles.emptyDesc}>{t("pages.stats.loadErrorDesc")}</p>
          <button type="button" className={styles.emptyExploreBtn} onClick={reloadStore}>{t("pages.stats.retryLoad")}</button>
        </div>
      ) : isCompletelyEmpty ? (
        <div className={styles.emptyState} role="status">
          <BarChartIcon size={32} aria-hidden="true" />
          <h2 className={styles.emptyTitle}>{t("pages.stats.emptyTitle")}</h2>
          <p className={styles.emptyDesc}>
            {t("pages.stats.emptyDesc")}
          </p>
          <button
            type="button"
            className={styles.emptyExploreBtn}
            onClick={() => navigate("/discover")}
          >
            {t("pages.stats.exploreCatalog")}
          </button>
        </div>
      ) : (
        <>
          {activeTab !== "ratings" && (
            <div className={styles.filterToolbar}>
              <span className={styles.filterLabel}>{t("pages.stats.originLabel")}</span>
              <div className={styles.originModes} role="group" aria-label={t("pages.stats.originGroupAria")}>
                {originModes.map((mode) => {
                  const OriginIcon = ORIGIN_ICONS[mode.icon];
                  return (
                    <button
                      key={mode.id}
                      type="button"
                      aria-pressed={activeOrigin === mode.id}
                      className={`${styles.originMode} ${activeOrigin === mode.id ? styles.originModeActive : ""}`}
                      onClick={() => handleOriginChange(mode.id)}
                    >
                      {OriginIcon && <OriginIcon size={13} aria-hidden="true" />}
                      <span>{mode.label}</span>
                    </button>
                  );
                })}
              </div>
              {activeTab === "library" && (
                <span className={styles.filterNote}>{t("pages.stats.library.originNote")}</span>
              )}
            </div>
          )}
          {activeTab === "overview" && (
            <div
              id="stats-panel-overview"
              role="tabpanel"
              aria-labelledby="tactical-tab-overview"
              className={styles.tabPanel}
            >
              <StatsOverviewTab
                stats={stats}
                activeOrigin={activeOrigin}
                onOriginChange={handleOriginChange}
                rangeMode={rangeMode}
                activeRange={activeRange}
                calView={calView}
                calYear={calYear}
                calMonth={calMonth}
                onRangeModeChange={switchRangeMode}
                onRangeChange={handleRangeChange}
                onCalViewChange={handleCalViewChange}
                onCalNavigate={handleCalNavigate}
                rangeStats={rangeStats}
                calDrillDown={calDrillDown}
              />
            </div>
          )}

          {activeTab === "habits" && (
            <div
              id="stats-panel-habits"
              role="tabpanel"
              aria-labelledby="tactical-tab-habits"
              className={styles.tabPanel}
            >
              <StatsHabitsTab
                stats={stats}
                activeOrigin={activeOrigin}
                onOriginChange={handleOriginChange}
              />
            </div>
          )}

          {activeTab === "library" && (
            <div
              id="stats-panel-library"
              role="tabpanel"
              aria-labelledby="tactical-tab-library"
              className={styles.tabPanel}
            >
              <StatsLibraryTab stats={stats} />
            </div>
          )}

          {activeTab === "ratings" && (
            <div
              id="stats-panel-ratings"
              role="tabpanel"
              aria-labelledby="tactical-tab-ratings"
              className={styles.tabPanel}
            >
              <StatsRatingsTab stats={stats} />
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default Stats;
