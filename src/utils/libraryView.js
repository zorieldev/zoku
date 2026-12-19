import { normalizeFolderIdentity, getFolderKind } from "./folderIdentity";
import { getPreferredAnimeTitle, resolveEpisodeDuration } from "./animeEntry";
import { calculateUserStatus } from "./animeStatus";
import { extractEpisodeNumber } from "./fileParsing";
import { findAnimeFolderCandidates } from "../services/fileSystem";
import {
  getEffectiveSeriesScore,
  getWatchedRatedEpisodes,
  getEpisodeRating,
  normalizeRatingScore,
} from "./ratings";
import { formatLastUpdated } from "./dateFormat";

function normalizeFileCount(folder) {
  return Array.isArray(folder?.files) ? folder.files.length : 0;
}

function isRejectedSuggestion(anime, folder) {
  const rejectedFolderName = normalizeFolderIdentity(anime?.rejectedSuggestion?.folderName);
  const folderName = normalizeFolderIdentity(folder?.folderName);
  return Boolean(rejectedFolderName) && rejectedFolderName === folderName;
}

export function getBestFolderMatch(anime, localFiles, localFilesIndex = null) {
  if (!anime || anime.autoLinkDisabled || !localFiles) return null;
  const resolvedAnimeId = anime?.malId ?? anime?.mal_id ?? anime?.resolvedMalId ?? null;
  if (resolvedAnimeId === null || resolvedAnimeId === undefined || resolvedAnimeId === "") return null;

  if (localFilesIndex) {
    const indexed = localFilesIndex[String(resolvedAnimeId)];
    if (indexed && !isRejectedSuggestion(anime, indexed)) {
      return indexed;
    }
  }

  const directMatch = Object.values(localFiles || {}).find(
    (folder) =>
      String(folder?.resolvedMalId || folder?.malId || "") === String(resolvedAnimeId) &&
      !isRejectedSuggestion(anime, folder),
  );

  if (directMatch) return directMatch;

  const candidates = findAnimeFolderCandidates(anime, localFiles, { onlyWithFiles: true });
  const candidate = candidates?.find(
    ([, folder]) => normalizeFolderIdentity(anime?.rejectedSuggestion?.folderName) !== normalizeFolderIdentity(folder.folderName),
  );

  return candidate?.[1] || null;
}

export function getLinkedFolderMatch(anime, localFiles, _localFilesIndex = null) {
  if (!anime || anime.autoLinkDisabled || !anime.folderName || !localFiles) return null;
  const id = anime.malId ?? anime.mal_id ?? anime.resolvedMalId;
  if (id == null || id === "") return null;
  const targetName = normalizeFolderIdentity(anime.folderName);
  if (!targetName) return null;
  const matches = (folder) => Boolean(folder && folder.isLinked && !folder.isTracking &&
    (!anime.linkedFolderKind || getFolderKind(folder) === anime.linkedFolderKind) && normalizeFolderIdentity(folder.folderName) === targetName && String(folder.malId ?? folder.resolvedMalId ?? "") === String(id) &&
    !isRejectedSuggestion(anime, folder));
  const exact = localFiles[anime.folderName];
  if (Object.hasOwn(localFiles, anime.folderName) && matches(exact)) return exact;
  let match = null;
  for (const folder of Object.values(localFiles)) {
    if (!matches(folder)) continue;
    if (match) return null;
    match = folder;
  }
  return match;
}

export function getAvailableLinkedFolderMatch(anime, localFiles, localFilesIndex = null, options = {}) {
  if (options.libraryAvailability && options.libraryAvailability !== "available") return null;
  const folder = getLinkedFolderMatch(anime, localFiles, localFilesIndex);
  return folder && !folder.isMissing && !folder.isAmbiguous ? folder : null;
}

function getLibraryStatus(anime, folderMatch, confirmedFolder) {
  const fileCount = normalizeFileCount(folderMatch);

  if (confirmedFolder && (fileCount > 0 || confirmedFolder.isMissing)) return "LINKED";
  if (folderMatch?.isSuggested) return "SUGGESTED";
  if (confirmedFolder || !folderMatch) return "NO_FILES";
  if (folderMatch) return "UNLINKED";
  return "NO_FILES";
}

export function buildLibraryViewModel(myAnimes = {}, localFiles = {}, localFilesIndex = null, options = {}) {
  const animeEntries = Object.values(myAnimes || {})
    .map((anime) => {
      const hasPersistedLink = Boolean(!anime?.autoLinkDisabled && normalizeFolderIdentity(anime?.folderName));
      const confirmedFolder = getLinkedFolderMatch(anime, localFiles, localFilesIndex);
      const folderMatch = hasPersistedLink ? confirmedFolder : getBestFolderMatch(anime, localFiles, localFilesIndex);
      const computedStatus = calculateUserStatus(anime);
      const libraryStatus = hasPersistedLink ? "LINKED" : getLibraryStatus(anime, folderMatch, confirmedFolder);
      const fileCount = options.libraryAvailability && options.libraryAvailability !== "available" ? 0 : normalizeFileCount(folderMatch);
      const hasFiles = (!options.libraryAvailability || options.libraryAvailability === "available") &&
        !confirmedFolder?.isMissing && !confirmedFolder?.isAmbiguous && normalizeFileCount(confirmedFolder) > 0;
      const watchedEpisodes = Array.isArray(anime?.watchedEpisodes)
        ? [...new Set(anime.watchedEpisodes.filter((ep) => Number.isSafeInteger(ep) && ep >= 0))]
        : [];
      const watchedCount = watchedEpisodes.length;
      const rawTotal = Number(anime?.totalEpisodes) || Number(anime?.episodes) || 0;
      const totalEpisodes = Number.isSafeInteger(rawTotal) && rawTotal > 0 ? rawTotal : 0;
      const progressPercent = totalEpisodes > 0
        ? Math.min(100, Math.round((watchedCount / totalEpisodes) * 100))
        : 0;
      const maxWatched = watchedEpisodes.length > 0 ? Math.max(...watchedEpisodes) : 0;
      const nextEpisode = maxWatched + 1;
      const playableFiles = hasFiles
        ? confirmedFolder.files.filter((file) => file && !file.isDownloading && file.path)
        : [];
      const nextEpisodeFile =
        hasFiles && computedStatus !== "COMPLETED" && computedStatus !== "DROPPED"
          ? playableFiles.find((file) => {
              const ep = Number.isFinite(file.episodeNumber)
                ? file.episodeNumber
                : extractEpisodeNumber(file.name, [
                    anime?.title || "",
                    anime?.title_english,
                    ...(anime?.synonyms || []),
                    anime?.folderName,
                  ]);
              return ep === nextEpisode;
            }) || null
          : null;
      const canOpenFolder = Boolean(
        hasPersistedLink &&
        confirmedFolder &&
        !confirmedFolder.isMissing &&
        !confirmedFolder.isAmbiguous &&
        !confirmedFolder.isRootFile &&
        confirmedFolder.physicalPath &&
        (!options.libraryAvailability || options.libraryAvailability === "available"),
      );

      return {
        malId: anime.malId,
        anime,
        computedStatus,
        libraryStatus,
        hasFiles,
        isLinked: hasPersistedLink,
        isSuggested: Boolean(folderMatch?.isSuggested),
        isTrackingOnly: libraryStatus === "NO_FILES",
        fileCount,
        watchedCount,
        totalEpisodes,
        progressPercent,
        nextEpisode,
        nextEpisodeFile,
        candidateFiles: playableFiles,
        canOpenFolder,
        resolvedFolderName: anime.autoLinkDisabled ? null : folderMatch?.folderName || anime.folderName || null,
        folderMatch,
        isMissing: options.libraryAvailability === "available" && hasPersistedLink && (!confirmedFolder || Boolean(confirmedFolder.isMissing)),
        sortTitle: String(getPreferredAnimeTitle(anime, options.titleLanguage, "")).toLowerCase(),
      };
    })
    .sort((first, second) => first.sortTitle.localeCompare(second.sortTitle));

  const localEntries = Object.entries(localFiles || {})
    .filter(([, folder]) => {
      if (options.libraryAvailability && options.libraryAvailability !== "available") return false;
      if (!folder || folder.isTracking || folder.isLinked) return false;
      if (normalizeFileCount(folder) === 0) return false;
      return true;
    })
    .map(([name, folder]) => ({
      ...folder,
      groupId: folder.groupId || name,
      name: folder.folderName || name,
      fileCount: normalizeFileCount(folder),
    }))
    .sort((first, second) => first.name.localeCompare(second.name));

  return {
    animeEntries,
    localEntries,
  };
}

export const LIBRARY_SORT_KEYS = Object.freeze({
  ADDED_AT: "ADDED_AT",
  TITLE: "TITLE",
  LAST_WATCHED: "LAST_WATCHED",
  AIRING_DATE: "AIRING_DATE",
});

export const DEFAULT_SORT_ORDER_BY_KEY = Object.freeze({
  [LIBRARY_SORT_KEYS.ADDED_AT]: "DESC",
  [LIBRARY_SORT_KEYS.TITLE]: "ASC",
  [LIBRARY_SORT_KEYS.LAST_WATCHED]: "DESC",
  [LIBRARY_SORT_KEYS.AIRING_DATE]: "DESC",
});

const SEASON_MONTH_MAP = Object.freeze({
  WINTER: 1,
  SPRING: 4,
  SUMMER: 7,
  FALL: 10,
});

function parseTimestampValue(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : null;
  }
  const ts = new Date(raw).getTime();
  return Number.isFinite(ts) ? ts : null;
}

function resolveSeasonMonth(season) {
  if (typeof season !== "string") return null;
  return SEASON_MONTH_MAP[season.trim().toUpperCase()] ?? null;
}

function parsePositiveInteger(value, min = 1, max = Number.MAX_SAFE_INTEGER) {
  if (value === null || value === undefined || value === "" || value === "null" || value === "?") {
    return null;
  }
  const num = Number(value);
  return Number.isInteger(num) && num >= min && num <= max ? num : null;
}

function toUtcDateTimestamp(year, month = 1, day = 1) {
  const safeYear = parsePositiveInteger(year, 1);
  if (safeYear === null) return null;
  const safeMonth = parsePositiveInteger(month, 1, 12) ?? 1;
  const safeDay = parsePositiveInteger(day, 1, 31) ?? 1;
  const ts = Date.UTC(safeYear, safeMonth - 1, safeDay);
  return Number.isFinite(ts) ? ts : null;
}

/**
 * Devuelve el timestamp en ms de incorporación del anime a la biblioteca, o null si falta.
 */
export function getAddedAtTimestamp(anime) {
  if (!anime || typeof anime !== "object") return null;
  return parseTimestampValue(anime.addedAt ?? anime.createdAt);
}

/**
 * Devuelve el timestamp en ms del último episodio visto del anime, o null si nunca fue visto.
 * Nunca usa `lastUpdated` como respaldo porque muta ante acciones sin reproducción.
 */
export function getLastWatchedTimestamp(anime) {
  if (!anime || typeof anime !== "object") return null;

  let maxHistoryTs = null;
  if (Array.isArray(anime.watchHistory)) {
    for (const entry of anime.watchHistory) {
      const ts = parseTimestampValue(entry?.watchedAt ?? entry?.date);
      if (ts !== null && (maxHistoryTs === null || ts > maxHistoryTs)) {
        maxHistoryTs = ts;
      }
    }
  }
  if (maxHistoryTs !== null) return maxHistoryTs;

  const legacyLastWatched = parseTimestampValue(anime.lastWatched);
  if (legacyLastWatched !== null) return legacyLastWatched;

  const hasWatchEvidence =
    (Array.isArray(anime.watchedEpisodes) && anime.watchedEpisodes.length > 0) ||
    anime.userStatus === "COMPLETED";
  if (hasWatchEvidence) {
    return parseTimestampValue(anime.completedAt);
  }

  return null;
}

/**
 * Resuelve la fecha de estreno/emisión en UTC ms a partir de startDate, aired.from, airedDate o year.
 */
export function getAiringTimestamp(anime) {
  if (!anime || typeof anime !== "object") return null;
  const seasonMonth = resolveSeasonMonth(anime.season);

  const startYear = parsePositiveInteger(anime.startDate?.year, 1);
  if (startYear !== null) {
    const startMonth = parsePositiveInteger(anime.startDate?.month, 1, 12) ?? seasonMonth ?? 1;
    const startDay = parsePositiveInteger(anime.startDate?.day, 1, 31) ?? 1;
    return toUtcDateTimestamp(startYear, startMonth, startDay);
  }

  const airedFrom = anime.aired?.from;
  if (typeof airedFrom === "string" && airedFrom.trim()) {
    const trimmed = airedFrom.trim();
    const isoLikeMatch = trimmed.match(/^(\d{4})(?:-(\d{1,2}|null))?(?:-(\d{1,2}|null))?(?:$|T|\s)/);
    if (isoLikeMatch) {
      const year = parsePositiveInteger(isoLikeMatch[1], 1);
      if (year !== null) {
        const month = parsePositiveInteger(isoLikeMatch[2], 1, 12) ?? seasonMonth ?? 1;
        const day = parsePositiveInteger(isoLikeMatch[3], 1, 31) ?? 1;
        return toUtcDateTimestamp(year, month, day);
      }
    }
    const parsedFrom = parseTimestampValue(trimmed);
    if (parsedFrom !== null) return parsedFrom;
  } else if (typeof airedFrom === "number") {
    const parsedFrom = parseTimestampValue(airedFrom);
    if (parsedFrom !== null) return parsedFrom;
  }

  if (typeof anime.airedDate === "string") {
    const trimmed = anime.airedDate.trim();
    if (trimmed && trimmed.toUpperCase() !== "N/A") {
      const dmyMatch = trimmed.match(/^(\d{1,2}|\?)\/(\d{1,2}|\?)\/(\d{4})$/);
      if (dmyMatch) {
        const year = parsePositiveInteger(dmyMatch[3], 1);
        if (year !== null) {
          const month = parsePositiveInteger(dmyMatch[2], 1, 12) ?? seasonMonth ?? 1;
          const day = parsePositiveInteger(dmyMatch[1], 1, 31) ?? 1;
          return toUtcDateTimestamp(year, month, day);
        }
      }
      const parsedAiredDate = parseTimestampValue(trimmed);
      if (parsedAiredDate !== null) return parsedAiredDate;
    }
  }

  const yearOnly = parsePositiveInteger(anime.year, 1);
  if (yearOnly !== null) {
    return toUtcDateTimestamp(yearOnly, seasonMonth ?? 1, 1);
  }

  return null;
}

function compareIdentifiers(a, b) {
  const idA = a.malId ?? a.anime?.malId ?? a.anime?.mal_id ?? "";
  const idB = b.malId ?? b.anime?.malId ?? b.anime?.mal_id ?? "";
  const numA = Number(idA);
  const numB = Number(idB);
  if (Number.isFinite(numA) && Number.isFinite(numB) && numA !== numB) {
    return numA - numB;
  }
  return String(idA).localeCompare(String(idB), undefined, { numeric: true, sensitivity: "base" });
}

function compareTitlesAsc(titleA, titleB) {
  return titleA.localeCompare(titleB, undefined, { numeric: true, sensitivity: "base" });
}

/**
 * Ordena entradas de biblioteca de forma pura y determinista.
 * Los elementos sin valor de fecha/reproducción quedan siempre al final, tanto en ASC como en DESC.
 */
export function sortLibraryAnimeEntries(
  entries,
  { sortKey = LIBRARY_SORT_KEYS.ADDED_AT, sortOrder = "DESC", titleLanguage = "romaji" } = {},
) {
  if (!Array.isArray(entries)) return [];
  const isDesc = sortOrder === "DESC";

  const decorated = entries.map((entry) => {
    const anime = entry?.anime;
    const title = getPreferredAnimeTitle(anime, titleLanguage, "").toLowerCase();
    let numericValue = null;

    if (sortKey === LIBRARY_SORT_KEYS.ADDED_AT) {
      numericValue = getAddedAtTimestamp(anime);
    } else if (sortKey === LIBRARY_SORT_KEYS.LAST_WATCHED) {
      numericValue = getLastWatchedTimestamp(anime);
    } else if (sortKey === LIBRARY_SORT_KEYS.AIRING_DATE) {
      numericValue = getAiringTimestamp(anime);
    }

    return { entry, title, numericValue };
  });

  decorated.sort((a, b) => {
    if (sortKey === LIBRARY_SORT_KEYS.TITLE) {
      const titleComparison = compareTitlesAsc(a.title, b.title);
      if (titleComparison !== 0) {
        return isDesc ? -titleComparison : titleComparison;
      }
      return compareIdentifiers(a.entry, b.entry);
    }

    if (
      sortKey === LIBRARY_SORT_KEYS.ADDED_AT ||
      sortKey === LIBRARY_SORT_KEYS.LAST_WATCHED ||
      sortKey === LIBRARY_SORT_KEYS.AIRING_DATE
    ) {
      const aMissing = a.numericValue === null;
      const bMissing = b.numericValue === null;
      if (aMissing !== bMissing) {
        return aMissing ? 1 : -1;
      }
      if (!aMissing && a.numericValue !== b.numericValue) {
        return isDesc ? b.numericValue - a.numericValue : a.numericValue - b.numericValue;
      }
    }

    const tieTitle = compareTitlesAsc(a.title, b.title);
    if (tieTitle !== 0) return tieTitle;
    return compareIdentifiers(a.entry, b.entry);
  });

  return decorated.map((item) => item.entry);
}

function resolvePreviewYear(anime) {
  const candidates = [anime?.year, anime?.startDate?.year];
  for (const raw of candidates) {
    if (raw === null || raw === undefined || raw === "" || raw === "N/A") continue;
    const year = Number(raw);
    if (Number.isInteger(year) && year > 0) return year;
  }
  return null;
}

function computeWatchTime(anime, watchedCount) {
  const nominalDuration = resolveEpisodeDuration(anime);
  const history = Array.isArray(anime?.watchHistory) ? anime.watchHistory : [];
  let totalMinutes = 0;

  if (history.length > 0) {
    const antiAfkCap = Math.round(nominalDuration * 1.15 * 10) / 10;
    for (const entry of history) {
      const dur = entry?.durationMinutes;
      if (typeof dur === "number" && Number.isFinite(dur) && dur > 0) {
        totalMinutes += entry?.isExact ? dur : Math.min(dur, antiAfkCap);
      } else {
        totalMinutes += nominalDuration;
      }
    }
    if (watchedCount > history.length) {
      totalMinutes += (watchedCount - history.length) * nominalDuration;
    }
  } else if (watchedCount > 0) {
    totalMinutes = watchedCount * nominalDuration;
  }

  const roundedTotal = Math.round(totalMinutes);
  if (roundedTotal <= 0) return null;
  return {
    totalMinutes: roundedTotal,
    hours: Math.floor(roundedTotal / 60),
    minutes: roundedTotal % 60,
  };
}

/**
 * Construye en memoria el modelo derivado del panel de vista previa en Biblioteca.
 * Reutiliza métricas de progreso, valoraciones personales y últimos episodios vistos.
 */
export function buildLibraryPreviewModel(item, { titleLanguage = "romaji", locale } = {}) {
  if (!item?.anime || typeof item.anime !== "object") return null;

  const anime = item.anime;
  const title = getPreferredAnimeTitle(anime, titleLanguage, "");
  const coverSrc = anime.images?.jpg?.large_image_url || anime.coverImage || "";
  const bannerSrc = anime.bannerImage || coverSrc || "";
  const typeLabel = anime.type ? String(anime.type).replace(/_/g, " ") : null;
  const year = resolvePreviewYear(anime);
  const rawCommunityScore = Number(anime.score);
  const communityScore =
    Number.isFinite(rawCommunityScore) && rawCommunityScore > 0
      ? Math.round(rawCommunityScore * 10) / 10
      : null;

  const watchedEpisodes = Array.isArray(anime.watchedEpisodes)
    ? [...new Set(anime.watchedEpisodes.filter((ep) => Number.isSafeInteger(ep) && ep >= 0))]
    : [];
  const watchedCount = Number.isFinite(item.watchedCount)
    ? item.watchedCount
    : watchedEpisodes.length;
  const rawTotal = Number.isFinite(item.totalEpisodes)
    ? item.totalEpisodes
    : Number(anime.totalEpisodes) || Number(anime.episodes) || 0;
  const totalEpisodes = Number.isSafeInteger(rawTotal) && rawTotal > 0 ? rawTotal : 0;
  const progressPercent = Number.isFinite(item.progressPercent)
    ? item.progressPercent
    : totalEpisodes > 0
      ? Math.min(100, Math.round((watchedCount / totalEpisodes) * 100))
      : 0;
  const progressText = totalEpisodes > 0 ? `${watchedCount}/${totalEpisodes}` : `${watchedCount}/?`;

  const effectiveUserScore = getEffectiveSeriesScore(anime);
  const watchTime = computeWatchTime(anime, watchedCount);

  const ratingPoints = getWatchedRatedEpisodes(anime)
    .map((entry) => ({
      episode: entry.episode,
      score: normalizeRatingScore(entry.rating?.score),
    }))
    .filter((point) => Number.isFinite(point.episode) && point.score !== null);

  const hasSparkline = ratingPoints.length >= 2;
  const peakRating =
    ratingPoints.length > 0
      ? ratingPoints.reduce(
          (best, current) => (current.score >= best.score ? current : best),
          ratingPoints[0],
        )
      : null;

  const latestByEpisode = new Map();
  if (Array.isArray(anime.watchHistory)) {
    for (const entry of anime.watchHistory) {
      const ep = Number(entry?.episode);
      const ts = parseTimestampValue(entry?.watchedAt ?? entry?.date);
      if (!Number.isSafeInteger(ep) || ep < 0 || ts === null) continue;
      const existingTs = latestByEpisode.get(ep);
      if (existingTs === undefined || ts > existingTs) {
        latestByEpisode.set(ep, ts);
      }
    }
  }

  const recentWatched = Array.from(latestByEpisode.entries())
    .map(([episode, timestamp]) => ({
      episode,
      timestamp,
      dateLabel: formatLastUpdated(timestamp, undefined, { locale, alwaysIncludeTime: true }),
      score: normalizeRatingScore(getEpisodeRating(anime, episode)?.score),
    }))
    .sort((a, b) => (b.timestamp !== a.timestamp ? b.timestamp - a.timestamp : b.episode - a.episode));

  const isUntouched =
    watchedCount === 0 &&
    ratingPoints.length === 0 &&
    recentWatched.length === 0 &&
    effectiveUserScore === null;

  return {
    title,
    coverSrc,
    bannerSrc,
    typeLabel,
    year,
    communityScore,
    effectiveUserScore,
    watchTime,
    progress: {
      watchedCount,
      totalEpisodes,
      percent: progressPercent,
      progressText,
    },
    ratingPoints,
    hasSparkline,
    peakRating,
    recentWatched,
    isUntouched,
  };
}
