/**
* Motor puro de cálculo de estadísticas.
* Integra telemetría de reproductor (MPC-HC, VLC, MPV) vs marcado manual,
* tope anti-pausa (1.15x) y análisis de valoraciones/diario.
*/

import { createEmptyStatusCounts } from "../constants";
import { getPreferredAnimeTitle, normalizeTitleLanguage, resolveEpisodeDuration } from "./animeEntry";
import { calculateUserStatus } from "./animeStatus";
import { getEffectiveSeriesScore, normalizeEpisodeRatings } from "./ratings";
import i18n from "../i18n";

function resolveUserStatus(anime, fallback = "PLAN_TO_WATCH") {
  if (!anime) return fallback;
  if (Array.isArray(anime.watchedEpisodes)) {
    return calculateUserStatus(anime);
  }
  return anime.userStatus || fallback;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION_GAP_MS = 60 * 60 * 1000; // 60 min = umbral para separar sesiones

function toDate(value) {
  if (value == null) return null;
  if (value instanceof Date) return value;
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d : null;
}

function startOfDay(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

function dayKey(date) {
  const d = startOfDay(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function daysBetween(a, b) {
  const msA = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
  const msB = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((msB - msA) / DAY_MS);
}

function getRangeStart(range, now = new Date()) {
  const nowMs = now.getTime();
  switch (range) {
    case "day":
      return new Date(nowMs - DAY_MS); // últimas 24 horas exactas, rodante
    case "week":
      return new Date(nowMs - 7 * DAY_MS);
    case "month":
      return new Date(nowMs - 30 * DAY_MS);
    case "year":
      return new Date(nowMs - 365 * DAY_MS);
    default:
      return new Date(nowMs - DAY_MS);
  }
}

function isInRange(date, range, now = new Date()) {
  const start = getRangeStart(range, now);
  return date.getTime() >= start.getTime();
}

function collectWatchEvents(myAnimes, titleLanguage = "romaji") {
  const events = [];
  const animes = myAnimes && typeof myAnimes === "object" ? Object.values(myAnimes) : [];

  animes.forEach((anime) => {
    if (!anime) return;
    const animeId = anime.malId || anime.mal_id || anime.id;
    if (animeId == null) return;

    const nominalDuration = resolveEpisodeDuration(anime);
    const history = Array.isArray(anime.watchHistory) ? anime.watchHistory : [];

    history.forEach((entry) => {
      const date = toDate(entry?.watchedAt);
      if (!date) return;

      const source = entry?.source === "player" ? "player" : "manual";
      const isExact = Boolean(entry?.isExact);
      let duration = nominalDuration;

      if (typeof entry?.durationMinutes === "number" && Number.isFinite(entry.durationMinutes) && entry.durationMinutes > 0) {
        if (isExact) {
          duration = entry.durationMinutes;
        } else {
          // Guarda anti-AFK: topar a 1.15x duración nominal para sesiones sin telemetría continua
          duration = Math.min(entry.durationMinutes, Math.round(nominalDuration * 1.15 * 10) / 10);
        }
      }

      events.push({
        animeId,
        title: getPreferredAnimeTitle(anime, titleLanguage, i18n.t("pages.stats.untitled")),
        coverImage: anime.coverImage || anime.images?.jpg?.large_image_url || anime.images?.jpg?.image_url || "",
        episode: entry.episode,
        date,
        timestamp: date.getTime(),
        duration,
        nominalDuration,
        source,
        isExact,
        genres: anime.genres || [],
        type: anime.type || "TV",
        studios: anime.studios || [],
        year: anime.year,
        userStatus: resolveUserStatus(anime, "WATCHING"),
      });
    });
  });

  events.sort((a, b) => a.timestamp - b.timestamp);
  return events;
}

function computeOriginBreakdown(events) {
  const totalEpisodes = events.length;
  const totalMinutes = events.reduce((sum, e) => sum + e.duration, 0);

  const playerEvents = events.filter((e) => e.source === "player");
  const playerMinutes = playerEvents.reduce((sum, e) => sum + e.duration, 0);
  const exactEvents = playerEvents.filter((e) => e.isExact);
  const exactMinutes = exactEvents.reduce((sum, e) => sum + e.duration, 0);

  const manualEvents = events.filter((e) => e.source === "manual");
  const manualMinutes = manualEvents.reduce((sum, e) => sum + e.duration, 0);

  const playerPercentage = totalMinutes > 0 ? (playerMinutes / totalMinutes) * 100 : 0;
  const manualPercentage = totalMinutes > 0 ? (manualMinutes / totalMinutes) * 100 : 0;
  const exactPercentage = playerMinutes > 0 ? (exactMinutes / playerMinutes) * 100 : 0;

  return {
    all: {
      episodes: totalEpisodes,
      totalMinutes,
      hours: Math.floor(totalMinutes / 60),
      minutes: Math.round(totalMinutes % 60),
    },
    player: {
      episodes: playerEvents.length,
      totalMinutes: playerMinutes,
      hours: Math.floor(playerMinutes / 60),
      minutes: Math.round(playerMinutes % 60),
      percentage: Math.round(playerPercentage),
      exactCount: exactEvents.length,
      exactMinutes,
      exactPercentage: Math.round(exactPercentage),
    },
    manual: {
      episodes: manualEvents.length,
      totalMinutes: manualMinutes,
      hours: Math.floor(manualMinutes / 60),
      minutes: Math.round(manualMinutes % 60),
      percentage: Math.round(manualPercentage),
    },
  };
}

export function buildDrillDownByAnime(filtered) {
  const totalMinutes = filtered.reduce((sum, e) => sum + e.duration, 0);
  const byAnime = {};

  filtered.forEach((e) => {
    const key = String(e.animeId);
    if (!byAnime[key]) {
      byAnime[key] = {
        animeId: e.animeId,
        title: e.title,
        coverImage: e.coverImage,
        userStatus: e.userStatus || "WATCHING",
        minutes: 0,
        episodes: 0,
        sources: { player: 0, manual: 0 },
        lastWatched: 0,
        lastWatchedDate: null,
      };
    }
    byAnime[key].minutes += e.duration;
    byAnime[key].episodes += 1;
    if (e.source === "player") byAnime[key].sources.player += 1;
    else byAnime[key].sources.manual += 1;

    if (e.timestamp && e.timestamp > (byAnime[key].lastWatched || 0)) {
      byAnime[key].lastWatched = e.timestamp;
      byAnime[key].lastWatchedDate = e.date;
    }
  });

  return Object.values(byAnime)
    .map((item) => ({
      ...item,
      percentage: totalMinutes > 0 ? (item.minutes / totalMinutes) * 100 : 0,
      hours: Math.floor(item.minutes / 60),
      remainingMinutes: Math.round(item.minutes % 60),
    }))
    .sort((a, b) => b.minutes - a.minutes);
}

function filterByRange(events, range, now = new Date()) {
  return events.filter((e) => isInRange(e.date, range, now));
}

function computeRangeStats(events, range, now = new Date()) {
  const filtered = filterByRange(events, range, now);
  const totalMinutes = filtered.reduce((sum, e) => sum + e.duration, 0);
  const totalEpisodes = filtered.length;
  const seriesIds = new Set(filtered.map((e) => e.animeId));

  return {
    hours: Math.floor(totalMinutes / 60),
    minutes: Math.round(totalMinutes % 60),
    totalMinutes,
    episodes: totalEpisodes,
    series: seriesIds.size,
  };
}

function computeDrillDown(events, range, now = new Date()) {
  return buildDrillDownByAnime(filterByRange(events, range, now));
}

function computeCompletedCount(myAnimes) {
  return Object.values(myAnimes || {}).filter(
    (a) => a && resolveUserStatus(a) === "COMPLETED",
  ).length;
}

function computeLifetimeStats(events) {
  const totalMinutes = events.reduce((s, e) => s + e.duration, 0);
  const totalDays = Math.floor(totalMinutes / (60 * 24));
  const remainingHoursAfterDays = Math.floor((totalMinutes % (60 * 24)) / 60);
  const remainingMinutes = Math.round(totalMinutes % 60);

  return {
    totalMinutes,
    totalDays,
    totalHours: Math.floor(totalMinutes / 60),
    display:
      totalDays > 0
        ? `${totalDays}d ${remainingHoursAfterDays}h ${remainingMinutes}m`
        : `${remainingHoursAfterDays}h ${remainingMinutes}m`,
  };
}

function computeFavoriteGenre(myAnimes, filter = "all") {
  const counts = {};

  Object.values(myAnimes || {}).forEach((anime) => {
    if (!anime) return;
    const status = resolveUserStatus(anime);
    if (filter === "watching" && status !== "WATCHING") return;
    if (filter === "general" && status !== "WATCHING" && status !== "COMPLETED") return;

    (anime.genres || []).forEach((g) => {
      const name = typeof g === "string" ? g : g?.name;
      if (name) {
        counts[name] = (counts[name] || 0) + 1;
      }
    });
  });

  const sorted = Object.entries(counts)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count);

  return {
    top: sorted[0] || null,
    all: sorted,
    total: sorted.reduce((s, g) => s + g.count, 0),
  };
}

function computeStreaks(events, now = new Date()) {
  if (events.length === 0) {
    return { current: 0, longest: 0, lastWatchedDate: null, currentStreakDays: [], longestStreakDays: [] };
  }

  const uniqueTimestamps = [...new Set(events.map((e) => startOfDay(e.date).getTime()))].sort((a, b) => a - b);
  const uniqueDays = uniqueTimestamps.map((t) => dayKey(new Date(t)));

  const lastWatched = new Date(uniqueTimestamps[uniqueTimestamps.length - 1]);
  const today = startOfDay(now);
  const daysSinceLastWatch = daysBetween(lastWatched, today);

  let longestRun = [uniqueDays[0]];
  let runInProgress = [uniqueDays[0]];

  for (let i = 1; i < uniqueDays.length; i++) {
    const gap = Math.round((uniqueTimestamps[i] - uniqueTimestamps[i - 1]) / DAY_MS);

    if (gap === 1) {
      runInProgress = [...runInProgress, uniqueDays[i]];
    } else {
      runInProgress = [uniqueDays[i]];
    }
    if (runInProgress.length > longestRun.length) {
      longestRun = runInProgress;
    }
  }

  let currentStreakDays = [];
  if (daysSinceLastWatch <= 1) {
    currentStreakDays = [uniqueDays[uniqueDays.length - 1]];
    for (let i = uniqueDays.length - 2; i >= 0; i--) {
      const gap = Math.round((uniqueTimestamps[i + 1] - uniqueTimestamps[i]) / DAY_MS);
      if (gap === 1) {
        currentStreakDays = [uniqueDays[i], ...currentStreakDays];
      } else {
        break;
      }
    }
  }

  return {
    current: currentStreakDays.length,
    longest: longestRun.length,
    lastWatchedDate: lastWatched,
    currentStreakDays,
    longestStreakDays: longestRun,
  };
}

function computeHeatmap(events, streaks = {}, now = new Date()) {
  const today = startOfDay(now);
  const rangeEnd = today;
  const rangeStart = new Date(today);
  rangeStart.setDate(rangeStart.getDate() - 364);

  const dayMap = {};
  const dayDetailsMap = {};
  events.forEach((e) => {
    const key = dayKey(e.date);
    dayMap[key] = (dayMap[key] || 0) + 1;
    if (!dayDetailsMap[key]) {
      dayDetailsMap[key] = {
        totalMinutes: 0,
        episodes: 0,
        seriesMap: {},
      };
    }
    dayDetailsMap[key].totalMinutes += e.duration || 0;
    dayDetailsMap[key].episodes += 1;
    const sKey = String(e.animeId);
    if (!dayDetailsMap[key].seriesMap[sKey]) {
      dayDetailsMap[key].seriesMap[sKey] = {
        animeId: e.animeId,
        title: e.title,
        coverImage: e.coverImage,
        userStatus: e.userStatus || "WATCHING",
        episodes: 0,
        minutes: 0,
      };
    }
    dayDetailsMap[key].seriesMap[sKey].episodes += 1;
    dayDetailsMap[key].seriesMap[sKey].minutes += e.duration || 0;
  });

  const currentStreakSet = new Set(streaks.current > 2 ? streaks.currentStreakDays || [] : []);
  const longestStreakSet = new Set(streaks.longest > 1 ? streaks.longestStreakDays || [] : []);

  const months = [];
  const cursor = new Date(rangeStart.getFullYear(), rangeStart.getMonth(), 1);
  const lastMonthCursor = new Date(rangeEnd.getFullYear(), rangeEnd.getMonth(), 1);
  while (cursor <= lastMonthCursor) {
    months.push({ year: cursor.getFullYear(), month: cursor.getMonth() });
    cursor.setMonth(cursor.getMonth() + 1);
  }

  const locale = i18n.language === "en" ? "en-US" : "es-ES";
  const monthBlocks = months.map(({ year, month }) => {
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const firstDay = new Date(year, month, 1);
    const leadingBlanks = (firstDay.getDay() + 6) % 7;

    const cells = [];
    for (let i = 0; i < leadingBlanks; i++) {
      cells.push({ key: `blank-lead-${year}-${month}-${i}`, blank: true, level: -1 });
    }

    for (let d = 1; d <= daysInMonth; d++) {
      const date = new Date(year, month, d);
      const inRange = date >= rangeStart && date <= rangeEnd;
      const key = dayKey(date);

      let streakType = null;
      if (inRange) {
        const inCurrent = currentStreakSet.has(key);
        const inLongest = longestStreakSet.has(key);
        if (inCurrent && inLongest) streakType = "both";
        else if (inCurrent) streakType = "current";
        else if (inLongest) streakType = "longest";
      }

      const rawDayDetails = inRange ? dayDetailsMap[key] : null;
      const details = rawDayDetails
        ? {
            totalMinutes: rawDayDetails.totalMinutes,
            episodes: rawDayDetails.episodes,
            series: Object.values(rawDayDetails.seriesMap).sort((a, b) => b.minutes - a.minutes),
          }
        : null;

      cells.push({
        key,
        date,
        blank: false,
        inRange,
        count: inRange ? dayMap[key] || 0 : -1,
        minutes: inRange ? (details?.totalMinutes || 0) : 0,
        details,
        streakType,
      });
    }

    const trailingBlanks = (7 - (cells.length % 7)) % 7;
    for (let i = 0; i < trailingBlanks; i++) {
      cells.push({ key: `blank-trail-${year}-${month}-${i}`, blank: true, level: -1 });
    }

    const weeks = [];
    for (let i = 0; i < cells.length; i += 7) {
      weeks.push(cells.slice(i, i + 7));
    }

    const label = new Date(year, month, 1)
      .toLocaleDateString(locale, { month: "short" })
      .replace(".", "")
      .toUpperCase();

    return { key: `${year}-${month}`, label, weeks };
  });

  const allInRangeCounts = [];
  monthBlocks.forEach((block) =>
    block.weeks.forEach((week) =>
      week.forEach((cell) => {
        if (!cell.blank && cell.inRange) allInRangeCounts.push(cell.count);
      })
    )
  );
  const maxCount = Math.max(1, ...allInRangeCounts);
  const totalDays = allInRangeCounts.filter((c) => c > 0).length;

  monthBlocks.forEach((block) =>
    block.weeks.forEach((week) =>
      week.forEach((cell) => {
        if (cell.blank || !cell.inRange) {
          cell.level = -1;
        } else if (cell.count === 0) {
          cell.level = 0;
        } else if (cell.count <= maxCount * 0.25) cell.level = 1;
        else if (cell.count <= maxCount * 0.5) cell.level = 2;
        else if (cell.count <= maxCount * 0.75) cell.level = 3;
        else cell.level = 4;
      })
    )
  );

  return { months: monthBlocks, maxCount, totalDays };
}

function computeTimeOfDay(events) {
  const slots = [
    { label: i18n.t("pages.stats.timeSlots.dawn"), range: "00:00 - 06:00", count: 0 },
    { label: i18n.t("pages.stats.timeSlots.morning"), range: "06:00 - 12:00", count: 0 },
    { label: i18n.t("pages.stats.timeSlots.afternoon"), range: "12:00 - 19:00", count: 0 },
    { label: i18n.t("pages.stats.timeSlots.night"), range: "19:00 - 00:00", count: 0 },
  ];

  events.forEach((e) => {
    const hour = e.date.getHours();
    if (hour < 6) slots[0].count += 1;
    else if (hour < 12) slots[1].count += 1;
    else if (hour < 19) slots[2].count += 1;
    else slots[3].count += 1;
  });

  const total = events.length || 1;
  return slots.map((s) => ({ ...s, percentage: (s.count / total) * 100 }));
}

function computeDayOfWeek(events) {
  const translatedDayNames = i18n.t("pages.stats.daysShort", { returnObjects: true });
  const dayNames = Array.isArray(translatedDayNames)
    ? translatedDayNames
    : ["DOM", "LUN", "MAR", "MIÉ", "JUE", "VIE", "SÁB"];
  const counts = new Array(7).fill(0);

  events.forEach((e) => {
    counts[e.date.getDay()] += 1;
  });

  const total = events.length || 1;
  return dayNames.map((name, i) => ({
    name,
    count: counts[i],
    percentage: (counts[i] / total) * 100,
  }));
}

function computeSessionStats(events) {
  if (events.length === 0) {
    return { avgEpisodes: 0, avgDurationMinutes: 0, totalSessions: 0 };
  }

  const sorted = [...events].sort((a, b) => a.timestamp - b.timestamp);
  const sessions = [];
  let currentSession = [sorted[0]];

  for (let i = 1; i < sorted.length; i++) {
    const gap = sorted[i].timestamp - sorted[i - 1].timestamp;
    if (gap > SESSION_GAP_MS) {
      sessions.push(currentSession);
      currentSession = [sorted[i]];
    } else {
      currentSession.push(sorted[i]);
    }
  }
  sessions.push(currentSession);

  const totalSessions = sessions.length;
  const totalEpisodes = sessions.reduce((s, ses) => s + ses.length, 0);
  const totalMinutes = sessions.reduce((s, ses) => s + ses.reduce((ss, e) => ss + e.duration, 0), 0);

  return {
    avgEpisodes: totalEpisodes / totalSessions,
    avgDurationMinutes: totalMinutes / totalSessions,
    totalSessions,
  };
}

function computeBestBingeDay(events) {
  const byDay = {};

  events.forEach((e) => {
    const key = dayKey(e.date);
    if (!byDay[key]) {
      byDay[key] = { date: new Date(e.date), episodes: 0, minutes: 0, seriesMap: {} };
    }
    byDay[key].episodes += 1;
    byDay[key].minutes += e.duration;
    if (!byDay[key].seriesMap[e.animeId]) {
      byDay[key].seriesMap[e.animeId] = {
        animeId: e.animeId,
        title: e.title,
        coverImage: e.coverImage,
        userStatus: e.userStatus || "WATCHING",
        episodes: 0,
        minutes: 0,
      };
    }
    byDay[key].seriesMap[e.animeId].episodes += 1;
    byDay[key].seriesMap[e.animeId].minutes += e.duration || 0;
  });

  const days = Object.values(byDay).map((d) => {
    const { seriesMap, ...rest } = d;
    return {
      ...rest,
      series: Object.values(seriesMap).sort((a, b) => b.episodes - a.episodes || b.minutes - a.minutes),
    };
  });

  days.sort((a, b) => b.episodes - a.episodes);
  return days[0] || null;
}

function sumRange(events, start, end) {
  const filtered = events.filter((e) => e.date.getTime() >= start.getTime() && e.date.getTime() <= end.getTime());
  const totalMinutes = filtered.reduce((sum, e) => sum + e.duration, 0);
  return {
    hours: Math.floor(totalMinutes / 60),
    minutes: Math.round(totalMinutes % 60),
    totalMinutes,
    episodes: filtered.length,
    series: new Set(filtered.map((e) => e.animeId)).size,
  };
}

function calcChangePercent(current, previous) {
  if (previous.totalMinutes === 0) {
    return current.totalMinutes > 0 ? Infinity : 0;
  }
  return ((current.totalMinutes - previous.totalMinutes) / previous.totalMinutes) * 100;
}

function computeCalendarComparison(events, now = new Date()) {
  const today = startOfDay(now);
  const locale = i18n.language === "en" ? "en-US" : "es-ES";

  const dayCurrentEnd = new Date(today);
  dayCurrentEnd.setHours(23, 59, 59, 999);
  const dayPrevStart = new Date(today);
  dayPrevStart.setDate(dayPrevStart.getDate() - 1);
  const dayPrevEnd = new Date(dayPrevStart);
  dayPrevEnd.setHours(23, 59, 59, 999);

  const dayCurrent = sumRange(events, today, dayCurrentEnd);
  const dayPrevious = sumRange(events, dayPrevStart, dayPrevEnd);

  const weekOffset = (today.getDay() + 6) % 7;
  const weekCurrentStart = new Date(today);
  weekCurrentStart.setDate(weekCurrentStart.getDate() - weekOffset);
  const weekCurrentEnd = new Date(weekCurrentStart);
  weekCurrentEnd.setDate(weekCurrentEnd.getDate() + 6);
  weekCurrentEnd.setHours(23, 59, 59, 999);
  const weekPrevStart = new Date(weekCurrentStart);
  weekPrevStart.setDate(weekPrevStart.getDate() - 7);
  const weekPrevEnd = new Date(weekCurrentStart);
  weekPrevEnd.setDate(weekPrevEnd.getDate() - 1);
  weekPrevEnd.setHours(23, 59, 59, 999);

  const weekCurrent = sumRange(events, weekCurrentStart, weekCurrentEnd);
  const weekPrevious = sumRange(events, weekPrevStart, weekPrevEnd);

  const monthCurrentStart = new Date(today.getFullYear(), today.getMonth(), 1);
  const monthCurrentEnd = new Date(today.getFullYear(), today.getMonth() + 1, 0);
  monthCurrentEnd.setHours(23, 59, 59, 999);
  const monthPrevStart = new Date(today.getFullYear(), today.getMonth() - 1, 1);
  const monthPrevEnd = new Date(today.getFullYear(), today.getMonth(), 0);
  monthPrevEnd.setHours(23, 59, 59, 999);

  const monthCurrent = sumRange(events, monthCurrentStart, monthCurrentEnd);
  const monthPrevious = sumRange(events, monthPrevStart, monthPrevEnd);

  const yearCurrentStart = new Date(today.getFullYear(), 0, 1);
  const yearCurrentEnd = new Date(today.getFullYear(), 11, 31);
  yearCurrentEnd.setHours(23, 59, 59, 999);
  const yearPrevStart = new Date(today.getFullYear() - 1, 0, 1);
  const yearPrevEnd = new Date(today.getFullYear() - 1, 11, 31);
  yearPrevEnd.setHours(23, 59, 59, 999);

  const yearCurrent = sumRange(events, yearCurrentStart, yearCurrentEnd);
  const yearPrevious = sumRange(events, yearPrevStart, yearPrevEnd);

  const monthCurrentLabel = monthCurrentStart.toLocaleDateString(locale, { month: "long" });
  const monthPrevLabel = monthPrevStart.toLocaleDateString(locale, { month: "long" });

  return {
    day: {
      scopeLabel: i18n.t("pages.stats.comparison.scopeDay"),
      current: dayCurrent,
      previous: dayPrevious,
      changePercent: calcChangePercent(dayCurrent, dayPrevious),
      currentLabel: i18n.t("pages.stats.comparison.today"),
      previousLabel: i18n.t("pages.stats.comparison.yesterday"),
      comparisonPhrase: i18n.t("pages.stats.comparison.thanYesterday"),
    },
    week: {
      scopeLabel: i18n.t("pages.stats.comparison.scopeWeek"),
      current: weekCurrent,
      previous: weekPrevious,
      changePercent: calcChangePercent(weekCurrent, weekPrevious),
      currentLabel: i18n.t("pages.stats.comparison.thisWeek"),
      previousLabel: i18n.t("pages.stats.comparison.lastWeek"),
      comparisonPhrase: i18n.t("pages.stats.comparison.thanLastWeek"),
    },
    month: {
      scopeLabel: i18n.t("pages.stats.comparison.scopeMonth"),
      current: monthCurrent,
      previous: monthPrevious,
      changePercent: calcChangePercent(monthCurrent, monthPrevious),
      currentLabel: monthCurrentLabel.toUpperCase(),
      previousLabel: monthPrevLabel.toUpperCase(),
      comparisonPhrase: i18n.t("pages.stats.comparison.thanMonth", { label: monthPrevLabel }),
    },
    year: {
      scopeLabel: i18n.t("pages.stats.comparison.scopeYear"),
      current: yearCurrent,
      previous: yearPrevious,
      changePercent: calcChangePercent(yearCurrent, yearPrevious),
      currentLabel: String(today.getFullYear()),
      previousLabel: String(today.getFullYear() - 1),
      comparisonPhrase: i18n.t("pages.stats.comparison.thanYear", {
        year: today.getFullYear() - 1,
      }),
    },
  };
}

function computeTypeDistribution(events) {
  const byType = {};

  events.forEach((e) => {
    const type = e.type || "TV";
    if (!byType[type]) {
      byType[type] = { type, series: new Set(), minutes: 0, episodes: 0 };
    }
    byType[type].series.add(e.animeId);
    byType[type].minutes += e.duration;
    byType[type].episodes += 1;
  });

  const types = Object.values(byType);
  const totalSeries = types.reduce((s, t) => s + t.series.size, 0);
  const totalMinutes = types.reduce((s, t) => s + t.minutes, 0);

  return types
    .map((t) => ({
      type: t.type,
      count: t.series.size,
      episodes: t.episodes,
      hours: Math.floor(t.minutes / 60),
      percentage: totalSeries > 0 ? (t.series.size / totalSeries) * 100 : 0,
      percentageHours: totalMinutes > 0 ? (t.minutes / totalMinutes) * 100 : 0,
    }))
    .sort((a, b) => b.episodes - a.episodes);
}

function computeDecadeDistribution(myAnimes) {
  const counts = {};

  Object.values(myAnimes || {}).forEach((anime) => {
    if (!anime) return;
    const year = Number.parseInt(anime.year, 10);
    if (!Number.isFinite(year) || year < 1960) return;
    const decade = `${Math.floor(year / 10) * 10}s`;
    counts[decade] = (counts[decade] || 0) + 1;
  });

  const total = Object.values(counts).reduce((s, c) => s + c, 0);

  return Object.entries(counts)
    .map(([decade, count]) => ({
      decade,
      count,
      percentage: total > 0 ? (count / total) * 100 : 0,
    }))
    .sort((a, b) => a.decade.localeCompare(b.decade));
}

function computeDropRate(myAnimes) {
  const all = Object.values(myAnimes || {}).filter(Boolean);
  const total = all.length;
  const dropped = all.filter((a) => resolveUserStatus(a) === "DROPPED").length;

  return {
    total,
    dropped,
    rate: total > 0 ? (dropped / total) * 100 : 0,
  };
}

function computeTopStudios(events) {
  const counts = {};

  events.forEach((e) => {
    (e.studios || []).forEach((s) => {
      const name = typeof s === "string" ? s : s?.name;
      if (name) {
        counts[name] = (counts[name] || 0) + 1;
      }
    });
  });

  return Object.entries(counts)
    .map(([name, episodes]) => ({ name, episodes }))
    .sort((a, b) => b.episodes - a.episodes)
    .slice(0, 10);
}

function computeStatusBreakdown(myAnimes) {
  const counts = createEmptyStatusCounts();

  Object.values(myAnimes || {}).forEach((anime) => {
    if (!anime) return;
    const status = resolveUserStatus(anime);
    if (status in counts) {
      counts[status] += 1;
    }
  });

  return counts;
}

function computeActivityDays(events) {
  if (events.length === 0) return 0;
  const uniqueDays = new Set(events.map((e) => dayKey(e.date)));
  return uniqueDays.size;
}

function computeMarathonSpeed(myAnimes, originFilter = "all", titleLanguage = "romaji") {
  const results = [];

  Object.entries(myAnimes || {}).forEach(([id, anime]) => {
    if (!anime) return;
    const rawHistory = (anime.watchHistory || [])
      .filter((h) => {
        if (originFilter === "player") return h?.source === "player";
        if (originFilter === "manual") return h?.source !== "player";
        return true;
      })
      .map((h) => ({
        date: toDate(h.watchedAt),
        source: h?.source === "player" ? "player" : "manual",
      }))
      .filter((h) => Boolean(h.date))
      .sort((a, b) => a.date - b.date);

    if (rawHistory.length < 2) return;

    const first = rawHistory[0].date;
    const last = rawHistory[rawHistory.length - 1].date;
    const calendarDays = daysBetween(first, last);
    const allManual = rawHistory.every((h) => h.source === "manual");
    const elapsedMs = last.getTime() - first.getTime();
    // Excluir cargas manuales en lote hechas en minutos consecutivos para no inflar falsos maratones
    if (calendarDays === 0 && allManual && elapsedMs < 5 * 60 * 1000) return;

    const daysSpan = Math.max(1, calendarDays);
    const episodes = rawHistory.length;
    const episodesPerDay = episodes / daysSpan;

    results.push({
      animeId: anime.malId || anime.mal_id || id,
      title: getPreferredAnimeTitle(anime, titleLanguage, i18n.t("pages.stats.untitled")),
      coverImage: anime.coverImage || anime.images?.jpg?.large_image_url || "",
      userStatus: resolveUserStatus(anime, "WATCHING"),
      episodes,
      daysSpan,
      episodesPerDay,
      firstWatched: first,
      lastWatched: last,
    });
  });

  const sorted = [...results].sort((a, b) => b.episodesPerDay - a.episodesPerDay);
  const fastest = sorted.slice(0, 5);
  const fastestIds = new Set(fastest.map((item) => String(item.animeId)));
  const slowest = sorted
    .filter((item) => !fastestIds.has(String(item.animeId)))
    .slice(-5)
    .reverse();

  return {
    fastest,
    slowest,
    all: sorted,
  };
}

function computeSilentlyStalled(myAnimes, thresholdDays = 21, now = new Date(), titleLanguage = "romaji") {
  const today = startOfDay(now);
  const results = [];

  Object.entries(myAnimes || {}).forEach(([id, anime]) => {
    if (!anime || resolveUserStatus(anime) !== "WATCHING") return;

    const history = (anime.watchHistory || [])
      .map((h) => toDate(h.watchedAt))
      .filter(Boolean);

    if (history.length === 0) return;

    const lastWatched = new Date(Math.max(...history.map((d) => d.getTime())));
    const daysSinceLastWatch = daysBetween(lastWatched, today);

    if (daysSinceLastWatch >= thresholdDays) {
      results.push({
        animeId: anime.malId || anime.mal_id || id,
        title: getPreferredAnimeTitle(anime, titleLanguage, i18n.t("pages.stats.untitled")),
        coverImage: anime.coverImage || anime.images?.jpg?.large_image_url || "",
        userStatus: resolveUserStatus(anime, "WATCHING"),
        lastWatched,
        daysSinceLastWatch,
        episodesWatched: history.length,
      });
    }
  });

  return results.sort((a, b) => b.daysSinceLastWatch - a.daysSinceLastWatch);
}

function computeSeasonalFollowRate(myAnimes, seasonalCatalog, titleLanguage = "romaji") {
  const emptyStatusCounts = createEmptyStatusCounts();
  if (!Array.isArray(seasonalCatalog) || seasonalCatalog.length === 0) {
    return { following: 0, total: 0, percentage: 0, followingList: [], statusCounts: emptyStatusCounts };
  }

  const followingList = [];
  const statusCounts = createEmptyStatusCounts();

  seasonalCatalog.forEach((seasonAnime) => {
    const localEntry = myAnimes[seasonAnime.id] || myAnimes[seasonAnime.malId] || myAnimes[seasonAnime.mal_id];
    if (!localEntry) return;
    const status = resolveUserStatus(localEntry);
    if (status in statusCounts) {
      statusCounts[status] += 1;
    }
    if (status === "WATCHING" || status === "COMPLETED" || status === "PAUSED") {
      followingList.push({
        animeId: seasonAnime.id || localEntry.malId || localEntry.id,
        title: getPreferredAnimeTitle(seasonAnime, titleLanguage, getPreferredAnimeTitle(localEntry, titleLanguage, "")),
        coverImage: seasonAnime.coverImage || localEntry.coverImage || "",
        userStatus: status,
        episodesWatched: Array.isArray(localEntry.watchHistory)
          ? localEntry.watchHistory.length
          : localEntry.episodesWatched || 0,
      });
    }
  });

  return {
    following: followingList.length,
    total: seasonalCatalog.length,
    percentage: seasonalCatalog.length > 0 ? (followingList.length / seasonalCatalog.length) * 100 : 0,
    followingList,
    statusCounts,
  };
}

function computeRatingStats(myAnimes, titleLanguage = "romaji") {
  const animes = myAnimes && typeof myAnimes === "object" ? Object.values(myAnimes) : [];
  const histogramMap = new Array(11).fill(0);
  const seriesByScore = Object.fromEntries(Array.from({ length: 10 }, (_, idx) => [idx + 1, []]));
  let totalScoreSum = 0;
  let totalRatedCount = 0;
  const masterpieces = [];
  const genreScores = {};
  const studioScores = {};

  let totalRatedEpisodes = 0;
  let totalNotesCount = 0;
  const ratedStatusCounts = createEmptyStatusCounts();

  animes.forEach((anime) => {
    if (!anime) return;
    const epRatings = normalizeEpisodeRatings(anime?.episodeRatings);
    totalRatedEpisodes += Object.keys(epRatings).length;

    if (
      (typeof anime.seriesReview === "string" && anime.seriesReview.trim()) ||
      (typeof anime.notes === "string" && anime.notes.trim())
    ) {
      totalNotesCount += 1;
    }

    Object.values(epRatings).forEach((epRating) => {
      if (!epRating) return;
      const hasComment = typeof epRating.comment === "string" && epRating.comment.trim();
      const hasCriteriaNotes = Object.values(epRating.criteria || {}).some(
        (c) => Array.isArray(c?.notes) && c.notes.some((n) => (
          typeof n === "string"
            ? n.trim().length > 0
            : typeof n?.text === "string" && n.text.trim().length > 0
        )),
      );
      if (hasComment || hasCriteriaNotes) totalNotesCount += 1;
    });

    const score = getEffectiveSeriesScore(anime);
    if (typeof score !== "number" || !Number.isFinite(score) || score <= 0) return;

    const roundedScore = Math.max(1, Math.min(10, Math.round(score)));
    histogramMap[roundedScore] += 1;
    totalScoreSum += score;
    totalRatedCount += 1;
    const resolvedStatus = resolveUserStatus(anime, "COMPLETED");
    if (resolvedStatus in ratedStatusCounts) {
      ratedStatusCounts[resolvedStatus] += 1;
    }

    const seriesItem = {
      animeId: anime.malId || anime.mal_id || anime.id,
      title: getPreferredAnimeTitle(anime, titleLanguage, i18n.t("pages.stats.untitled")),
      coverImage: anime.coverImage || anime.images?.jpg?.large_image_url || "",
      score,
      year: anime.year,
      type: anime.type || "TV",
      userStatus: resolvedStatus,
    };

    seriesByScore[roundedScore].push(seriesItem);

    if (score >= 9) {
      masterpieces.push(seriesItem);
    }

    (anime.genres || []).forEach((g) => {
      const name = typeof g === "string" ? g : g?.name;
      if (!name) return;
      if (!genreScores[name]) genreScores[name] = { total: 0, count: 0 };
      genreScores[name].total += score;
      genreScores[name].count += 1;
    });

    (anime.studios || []).forEach((s) => {
      const name = typeof s === "string" ? s : s?.name;
      if (!name) return;
      if (!studioScores[name]) studioScores[name] = { total: 0, count: 0 };
      studioScores[name].total += score;
      studioScores[name].count += 1;
    });
  });

  const averageScore = totalRatedCount > 0 ? Math.round((totalScoreSum / totalRatedCount) * 10) / 10 : null;

  const histogram = [];
  for (let s = 10; s >= 1; s--) {
    const count = histogramMap[s];
    seriesByScore[s].sort((a, b) => b.score - a.score);
    histogram.push({
      score: s,
      count,
      percentage: totalRatedCount > 0 ? (count / totalRatedCount) * 100 : 0,
    });
  }

  const formatScoreGroup = (entries, minCount) =>
    Object.entries(entries)
      .filter(([_, data]) => data.count >= minCount)
      .map(([name, data]) => ({
        name,
        avgScore: Math.round((data.total / data.count) * 10) / 10,
        count: data.count,
      }))
      .sort((a, b) => b.avgScore - a.avgScore || b.count - a.count)
      .slice(0, 8);

  const topRatedGenres = formatScoreGroup(genreScores, 1);
  const topRatedGenresReliable = formatScoreGroup(genreScores, 2);
  const topRatedStudios = formatScoreGroup(studioScores, 1);
  const topRatedStudiosReliable = formatScoreGroup(studioScores, 2);

  return {
    averageScore,
    totalRatedSeries: totalRatedCount,
    totalRatedEpisodes,
    totalNotesCount,
    ratedStatusCounts,
    histogram,
    seriesByScore,
    masterpieces: masterpieces.sort((a, b) => b.score - a.score),
    topRatedGenres,
    topRatedGenresReliable,
    topRatedStudios,
    topRatedStudiosReliable,
  };
}

export function computeBaseStats(myAnimes, options = {}) {
  const normalizedAnimes = Array.isArray(myAnimes)
    ? Object.fromEntries(myAnimes.map((a, i) => [a.id || a.malId || i, a]))
    : myAnimes || {};

  const now = new Date();
  const titleLanguage = normalizeTitleLanguage(options.titleLanguage);
  const allEvents = collectWatchEvents(normalizedAnimes, titleLanguage);
  const originBreakdown = computeOriginBreakdown(allEvents);

  const originFilter = options.origin || "all";
  const events =
    originFilter === "player"
      ? allEvents.filter((e) => e.source === "player")
      : originFilter === "manual"
      ? allEvents.filter((e) => e.source === "manual")
      : allEvents;

  const streaks = computeStreaks(events, now);

  return {
    normalizedAnimes,
    now,
    titleLanguage,
    activeOrigin: originFilter,
    allEvents,
    events,
    originBreakdown,
    streaks,
    totalSeries: Object.keys(normalizedAnimes).length,
  };
}

export function computeOverviewStatsSection(base) {
  const { normalizedAnimes, events, now } = base;
  return {
    range: {
      day: computeRangeStats(events, "day", now),
      week: computeRangeStats(events, "week", now),
      month: computeRangeStats(events, "month", now),
      year: computeRangeStats(events, "year", now),
    },
    drillDown: {
      day: computeDrillDown(events, "day", now),
      week: computeDrillDown(events, "week", now),
      month: computeDrillDown(events, "month", now),
      year: computeDrillDown(events, "year", now),
    },
    completed: computeCompletedCount(normalizedAnimes),
    lifetime: computeLifetimeStats(events),
    comparison: computeCalendarComparison(events, now),
    activeDays: computeActivityDays(events),
  };
}

export function computeHabitsStatsSection(base) {
  const { normalizedAnimes, events, streaks, now, activeOrigin, titleLanguage } = base;
  return {
    heatmap: computeHeatmap(events, streaks, now),
    timeOfDay: computeTimeOfDay(events),
    dayOfWeek: computeDayOfWeek(events),
    sessions: computeSessionStats(events),
    bestBingeDay: computeBestBingeDay(events),
    marathonSpeed: computeMarathonSpeed(normalizedAnimes, activeOrigin, titleLanguage),
  };
}

export function computeLibraryStatsSection(base, seasonalCatalog = []) {
  const { normalizedAnimes, events, now, titleLanguage } = base;
  return {
    favoriteGenre: {
      watching: computeFavoriteGenre(normalizedAnimes, "watching"),
      general: computeFavoriteGenre(normalizedAnimes, "general"),
    },
    typeDistribution: computeTypeDistribution(events),
    decadeDistribution: computeDecadeDistribution(normalizedAnimes),
    dropRate: computeDropRate(normalizedAnimes),
    topStudios: computeTopStudios(events),
    statusBreakdown: computeStatusBreakdown(normalizedAnimes),
    silentlyStalled: computeSilentlyStalled(normalizedAnimes, 21, now, titleLanguage),
    seasonalFollowRate: computeSeasonalFollowRate(normalizedAnimes, seasonalCatalog, titleLanguage),
  };
}

export function computeRatingsStatsSection(base) {
  const { normalizedAnimes, titleLanguage } = base;
  return {
    ratings: computeRatingStats(normalizedAnimes, titleLanguage),
  };
}

export function computeAllStats(myAnimes, seasonalCatalog = [], options = {}) {
  const base = computeBaseStats(myAnimes, options);

  return {
    events: base.events,
    allEvents: base.allEvents,
    originBreakdown: base.originBreakdown,
    activeOrigin: base.activeOrigin,
    streaks: base.streaks,
    totalSeries: base.totalSeries,
    ...computeOverviewStatsSection(base),
    ...computeHabitsStatsSection(base),
    ...computeLibraryStatsSection(base, seasonalCatalog),
    ...computeRatingsStatsSection(base),
  };
}

export function computeStatsForMonth(events, year, month) {
  const start = new Date(year, month, 1);
  const end = new Date(year, month + 1, 0, 23, 59, 59, 999);
  return sumRange(events, start, end);
}

export function computeStatsForYear(events, year) {
  const start = new Date(year, 0, 1);
  const end = new Date(year, 11, 31, 23, 59, 59, 999);
  return sumRange(events, start, end);
}

export function computeDrillDownForMonth(events, year, month) {
  const start = new Date(year, month, 1);
  const end = new Date(year, month + 1, 0, 23, 59, 59, 999);
  const filtered = events.filter((e) => e.date.getTime() >= start.getTime() && e.date.getTime() <= end.getTime());
  return {
    hours: buildDrillDownByAnime(filtered),
  };
}

export function computeDrillDownForYear(events, year) {
  const start = new Date(year, 0, 1);
  const end = new Date(year, 11, 31, 23, 59, 59, 999);
  const filtered = events.filter((e) => e.date.getTime() >= start.getTime() && e.date.getTime() <= end.getTime());
  return {
    hours: buildDrillDownByAnime(filtered),
  };
}

export function formatHoursMinutes(totalMinutes) {
  const h = Math.floor(totalMinutes / 60);
  const m = Math.round(totalMinutes % 60);
  if (h === 0) return `${m}m`;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

export function formatChangePercent(percent) {
  if (percent === Infinity) return i18n.t("pages.stats.comparison.new");
  if (!Number.isFinite(percent)) return "0%";
  const rounded = Math.round(percent);
  if (rounded === 0) return "0%";
  if (rounded > 0) return `+${rounded}%`;
  return `${rounded}%`;
}
