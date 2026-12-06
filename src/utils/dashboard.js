import { isAnimeActivelyAiring } from "./airingStatus";
import { resolveEpisodeDuration } from "./animeEntry";
import { calculateUserStatus } from "./animeStatus";
import { extractEpisodeNumber } from "./fileParsing";
import { getAvailableLinkedFolderMatch } from "./libraryView";
import {
  buildRecentEpisodeOccurrences,
  mergeAiringMetadata,
  resolveAnimeScheduleEntry,
} from "./recentEpisodes";
import { getEffectiveTorrentSourceFansub } from "./torrentConfig";

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function isCompletedOrDropped(anime) {
  if (!anime) return false;
  if (anime.userStatus === "COMPLETED" || anime.userStatus === "DROPPED") {
    return true;
  }
  const computedStatus = calculateUserStatus(anime);
  return computedStatus === "COMPLETED" || computedStatus === "DROPPED";
}

export function getAnimeIdentity(anime) {
  return String(anime?.malId || anime?.mal_id || anime?.id || anime?.anilistId || anime?.animeId || "");
}

function getComparableEpisodeNumber(anime, file) {
  if (Number.isFinite(file?.episodeNumber)) {
    return file.episodeNumber;
  }

  return extractEpisodeNumber(file?.name, [
    anime?.title || "",
    anime?.title_english,
    ...(anime?.synonyms || []),
    anime?.folderName,
  ]);
}

function getKnownTotalEpisodes(anime) {
  // Si está en emisión, el total es incierto, así que regresamos 0 para no bloquear progreso
  if (isAnimeActivelyAiring(anime)) {
    return 0;
  }

  const totalEpisodes = Number.parseInt(anime?.totalEpisodes, 10);
  if (Number.isFinite(totalEpisodes) && totalEpisodes > 0) {
    return totalEpisodes;
  }

  const fallbackTotal = Number.parseInt(anime?.episodes, 10);
  if (Number.isFinite(fallbackTotal) && fallbackTotal > 0) {
    return fallbackTotal;
  }

  const listedEpisodes = Array.isArray(anime?.episodeList) ? anime.episodeList.length : 0;
  return listedEpisodes > 0 ? listedEpisodes : 0;
}

function getLastWatchTimestamp(anime) {
  if (!Array.isArray(anime?.watchHistory) || anime.watchHistory.length === 0) {
    return 0;
  }
  let maxTs = 0;
  for (const entry of anime.watchHistory) {
    const ts = new Date(entry?.watchedAt || entry?.date || 0).getTime();
    if (Number.isFinite(ts) && ts > maxTs) {
      maxTs = ts;
    }
  }
  return maxTs;
}

function buildDashboardEpisodeState(anime, folderMatch) {
  const localFilesList = Array.isArray(folderMatch?.files)
    ? folderMatch.files.filter((file) => !file.isDownloading)
    : [];

  const watchedEpisodes = Array.isArray(anime?.watchedEpisodes)
    ? anime.watchedEpisodes.filter(Number.isFinite)
    : [];
  const maxWatched = watchedEpisodes.length > 0 ? Math.max(...watchedEpisodes) : 0;
  const nextEpisode = maxWatched + 1;

  // Priorizamos file.episodeNumber (ya resuelto por el escaneo) sobre el regex manual
  const episodeNumbers = localFilesList
    .map((file) => getComparableEpisodeNumber(anime, file))
    .filter(Number.isFinite);

  const maxLocalEpisode = episodeNumbers.length > 0 ? Math.max(...episodeNumbers) : 0;

  // Buscamos el archivo del siguiente episodio usando la misma prioridad
  const nextEpisodeFile =
    localFilesList.find((file) => getComparableEpisodeNumber(anime, file) === nextEpisode) || null;

  const knownTotalEpisodes = getKnownTotalEpisodes(anime);
  // El total para progreso es el máximo entre metadata y archivos locales
  const progressTotalEpisodes = Math.max(knownTotalEpisodes, maxLocalEpisode);

  const validWatchedCount = watchedEpisodes.filter(
    (episode) => progressTotalEpisodes === 0 || episode <= progressTotalEpisodes,
  ).length;

  const progress =
    progressTotalEpisodes > 0 ? Math.round((validWatchedCount / progressTotalEpisodes) * 100) : 0;

  const unwatchedLocalCount = episodeNumbers.filter((ep) => ep > maxWatched).length;
  const lastWatchedAt = getLastWatchTimestamp(anime);

  return {
    watchedEpisodes,
    maxWatched,
    nextEpisode,
    nextEpisodeFile,
    episodeNumbers,
    maxLocalEpisode,
    knownTotalEpisodes,
    progressTotalEpisodes,
    validWatchedCount,
    progress,
    totalLocalFiles: localFilesList.length,
    unwatchedLocalCount,
    candidateFiles: localFilesList,
    lastWatchedAt,
    resolvedFolderName: folderMatch?.folderName || anime?.folderName || null,
  };
}

function toPlayableQueueItem(anime, episodeState, queueKind) {
  return {
    ...anime,
    computedStatus: calculateUserStatus(anime),
    nextEpisode: episodeState.nextEpisode,
    nextEpisodeFile: episodeState.nextEpisodeFile,
    progressTotalEpisodes: episodeState.progressTotalEpisodes,
    progressWatchedCount: episodeState.validWatchedCount,
    progress: episodeState.progress,
    totalLocalFiles: episodeState.totalLocalFiles,
    unwatchedLocalCount: episodeState.unwatchedLocalCount,
    newEpisodesCount: episodeState.unwatchedLocalCount,
    candidateFiles: episodeState.candidateFiles,
    lastWatchedAt: episodeState.lastWatchedAt,
    resolvedFolderName: episodeState.resolvedFolderName,
    queueKind,
  };
}

// Continuar viendo: animes con progreso guardado y episodios locales listos (excluye finalizados y abandonados)
export function getContinueWatching(myAnimes, localFiles = {}, localFilesIndex = null) {
  if (!myAnimes) return [];

  return Object.values(myAnimes)
    .map((anime) => {
      if (isCompletedOrDropped(anime) || anime.userStatus === "PAUSED") {
        return null;
      }

      const folderMatch = getAvailableLinkedFolderMatch(anime, localFiles, localFilesIndex);
      const episodeState = buildDashboardEpisodeState(anime, folderMatch);
      const watchedCount = episodeState.watchedEpisodes.length;

      // Si tenemos el ARCHIVO del siguiente episodio, DEBE aparecer, ignorando si la metadata cree que ya terminó
      if (watchedCount === 0 || !episodeState.nextEpisodeFile) {
        return null;
      }

      // Si metadata dice que terminó PERO tenemos el siguiente archivo, la metadata está desactualizada
      const isCompleteByMetaData =
        episodeState.knownTotalEpisodes > 0 &&
        episodeState.maxWatched >= episodeState.knownTotalEpisodes;

      if (isCompleteByMetaData && episodeState.maxLocalEpisode <= episodeState.maxWatched) {
        return null;
      }

      return toPlayableQueueItem(anime, episodeState, "continue");
    })
    .filter(Boolean)
    .sort((a, b) => {
      if (b.lastWatchedAt !== a.lastWatchedAt) {
        return b.lastWatchedAt - a.lastWatchedAt;
      }
      return new Date(b.addedAt || 0).getTime() - new Date(a.addedAt || 0).getTime();
    })
    .slice(0, 20);
}

// Nuevos episodios: animes con capítulos locales superiores al último visto (excluye finalizados y abandonados)
function getNewEpisodes(
  myAnimes,
  localFiles,
  localFilesIndex = null,
  excludedAnimeIds = new Set(),
) {
  if (!myAnimes || !localFiles) return [];
  const result = [];
  const excludedIds =
    excludedAnimeIds instanceof Set
      ? excludedAnimeIds
      : new Set(Array.isArray(excludedAnimeIds) ? excludedAnimeIds : []);

  Object.values(myAnimes).forEach((anime) => {
    if (isCompletedOrDropped(anime) || anime.userStatus === "PAUSED") {
      return;
    }

    const animeId = getAnimeIdentity(anime);
    if (animeId && excludedIds.has(animeId)) {
      return;
    }

    const folderMatch = getAvailableLinkedFolderMatch(anime, localFiles, localFilesIndex);
    const episodeState = buildDashboardEpisodeState(anime, folderMatch);

    if (!episodeState.nextEpisodeFile || episodeState.maxLocalEpisode <= episodeState.maxWatched) {
      return;
    }

    result.push(
      toPlayableQueueItem(
        anime,
        episodeState,
        episodeState.watchedEpisodes.length > 0 ? "continue" : "premiere",
      ),
    );
  });

  return result.sort(
    (a, b) => new Date(b.addedAt || 0).getTime() - new Date(a.addedAt || 0).getTime(),
  );
}

/**
 * Construye el Hero Spotlight (#1 prioritario) y la cola deduplicada en disco (`upNextQueue`).
 * Garantiza exclusión mutua estricta: el anime en `heroItem` jamás se repite en `upNextQueue`.
 */
export function buildDashboardPlaybackDeck({
  myAnimes,
  localFiles = {},
  localFilesIndex = null,
  playingEp = null,
}) {
  const continueWatching = getContinueWatching(myAnimes, localFiles, localFilesIndex);
  const continueIds = new Set(continueWatching.map(getAnimeIdentity).filter(Boolean));
  const newEpisodes = getNewEpisodes(myAnimes, localFiles, localFilesIndex, continueIds);

  const allPlayable = [...continueWatching, ...newEpisodes];
  let heroItem = null;

  // 1. Si hay un episodio reproduciéndose activamente en MPV y está en nuestra cola local
  if (playingEp?.animeId) {
    const playingId = String(playingEp.animeId);
    const activeMatch = allPlayable.find((item) => getAnimeIdentity(item) === playingId);
    if (activeMatch) {
      heroItem = {
        ...activeMatch,
        heroMode: "PLAYING",
        activePlayingEp: playingEp.epNumber || playingEp.episodeNumber || activeMatch.nextEpisode,
      };
    }
  }

  // 2. Si no hay reproducción activa, promovemos el #1 de Continuar Viendo
  if (!heroItem && continueWatching.length > 0) {
    heroItem = {
      ...continueWatching[0],
      heroMode: "CONTINUE",
    };
  }

  // 3. Si no hay series a medias pero sí estrenos listos en disco (Ep. 1), promovemos el primero
  if (!heroItem && newEpisodes.length > 0) {
    heroItem = {
      ...newEpisodes[0],
      heroMode: "PREMIERE",
    };
  }

  const heroId = heroItem ? getAnimeIdentity(heroItem) : null;
  const upNextQueue = allPlayable.filter((item) => getAnimeIdentity(item) !== heroId);

  return {
    heroItem,
    upNextQueue,
    continueWatching,
    newEpisodes,
    totalPlayableCount: allPlayable.length,
  };
}

function parseAddedTimestamp(value) {
  const ts = value ? new Date(value).getTime() : 0;
  return Number.isFinite(ts) && ts > 0 ? ts : Number.MAX_SAFE_INTEGER;
}

function getResumeTimestamp(item) {
  return item.lastWatchedAt > 0 ? item.lastWatchedAt : parseAddedTimestamp(item.addedAt);
}

/**
 * Construye las estanterías de Mi Colección y el fallback del Hero:
 * - `recentlyAdded`: añadidas recientemente con archivos locales (fallback del Hero)
 * - `nearFinish`: series empezadas cerca de completarse (>= 70% o <= 3 eps restantes)
 * - `resumeOldest`: series empezadas ordenadas por última reproducción más antigua (sin repetir Hero ni nearFinish)
 * - `planToWatch`: series sin empezar ordenadas por antigüedad (addedAt ascendente, sin repetir anteriores)
 */
export function getLibraryShelfItems(
  myAnimes,
  localFiles = {},
  localFilesIndex = null,
  limit = 20,
  options = {},
) {
  if (!myAnimes) {
    return { recentlyAdded: [], nearFinish: [], resumeOldest: [], planToWatch: [] };
  }

  const enriched = Object.values(myAnimes)
    .filter((anime) => !isCompletedOrDropped(anime))
    .map((anime) => {
      const folderMatch = getAvailableLinkedFolderMatch(anime, localFiles, localFilesIndex);
      const episodeState = buildDashboardEpisodeState(anime, folderMatch);
      const computedStatus = calculateUserStatus(anime);
      const hasLocalFiles = episodeState.totalLocalFiles > 0;
      const isFolderMissing = Boolean(anime.folderName && !folderMatch);
      const remainingEpisodes =
        episodeState.knownTotalEpisodes > 0
          ? Math.max(0, episodeState.progressTotalEpisodes - episodeState.validWatchedCount)
          : 0;

      return {
        ...anime,
        animeId: getAnimeIdentity(anime),
        computedStatus,
        totalLocalFiles: episodeState.totalLocalFiles,
        unwatchedLocalCount: episodeState.unwatchedLocalCount,
        hasLocalFiles,
        isFolderMissing,
        knownTotalEpisodes: episodeState.knownTotalEpisodes,
        remainingEpisodes,
        lastWatchedAt: episodeState.lastWatchedAt,
        nextEpisode: episodeState.nextEpisode,
        nextEpisodeFile: episodeState.nextEpisodeFile,
        progressTotalEpisodes: episodeState.progressTotalEpisodes,
        progressWatchedCount: episodeState.validWatchedCount,
        progress: episodeState.progress,
        candidateFiles: episodeState.candidateFiles,
      };
    });

  const recentlyAdded = [...enriched]
    .filter((anime) => !isAnimeActivelyAiring(anime) && anime.hasLocalFiles)
    .sort((a, b) => new Date(b.addedAt || 0).getTime() - new Date(a.addedAt || 0).getTime())
    .slice(0, limit);

  const nearFinish = enriched
    .filter(
      (anime) =>
        anime.progressWatchedCount > 0 &&
        anime.knownTotalEpisodes > 0 &&
        anime.remainingEpisodes > 0 &&
        (anime.progress >= 70 || anime.remainingEpisodes <= 3),
    )
    .sort((a, b) => {
      if (a.remainingEpisodes !== b.remainingEpisodes) {
        return a.remainingEpisodes - b.remainingEpisodes;
      }
      if (b.progress !== a.progress) {
        return b.progress - a.progress;
      }
      if (a.hasLocalFiles !== b.hasLocalFiles) {
        return a.hasLocalFiles ? -1 : 1;
      }
      return b.lastWatchedAt - a.lastWatchedAt;
    })
    .slice(0, limit);

  const nearFinishIds = new Set(nearFinish.map((item) => item.animeId).filter(Boolean));
  const excludedHeroId = options?.heroId ? String(options.heroId) : null;

  const resumeOldest = enriched
    .filter(
      (anime) =>
        anime.progressWatchedCount > 0 &&
        !nearFinishIds.has(anime.animeId) &&
        (!excludedHeroId || anime.animeId !== excludedHeroId),
    )
    .sort((a, b) => {
      const diff = getResumeTimestamp(a) - getResumeTimestamp(b);
      if (diff !== 0) return diff;
      if (a.hasLocalFiles !== b.hasLocalFiles) {
        return a.hasLocalFiles ? -1 : 1;
      }
      return 0;
    })
    .slice(0, limit);

  const resumeIds = new Set(resumeOldest.map((item) => item.animeId).filter(Boolean));

  const planToWatch = enriched
    .filter(
      (anime) =>
        anime.progressWatchedCount === 0 &&
        !nearFinishIds.has(anime.animeId) &&
        !resumeIds.has(anime.animeId),
    )
    .sort((a, b) => {
      const diff = parseAddedTimestamp(a.addedAt) - parseAddedTimestamp(b.addedAt);
      if (diff !== 0) return diff;
      if (a.hasLocalFiles !== b.hasLocalFiles) {
        return a.hasLocalFiles ? -1 : 1;
      }
      return 0;
    })
    .slice(0, limit);

  return {
    recentlyAdded,
    nearFinish,
    resumeOldest,
    planToWatch,
  };
}

/**
 * Resuelve en una sola pasada:
 * 1) `todaySchedule`: Series seguidas que emiten hoy, enriquecidas con estado local en disco.
 * 2) `missingAiredEpisodes`: Episodios emitidos recientemente de series seguidas que aún no se han visto ni descargado.
 */
export function getTodayScheduleAndMissing({
  allAiringAnime = [],
  myAnimes = {},
  localFiles = {},
  localFilesIndex = null,
  principalFansub = "",
  nowMs = Date.now(),
  missingLimit = 6,
}) {
  if (!myAnimes || Object.keys(myAnimes).length === 0 || !Array.isArray(allAiringAnime)) {
    return { todaySchedule: [], missingAiredEpisodes: [] };
  }

  const myAnimeMap = {};
  Object.entries(myAnimes).forEach(([id, anime]) => {
    myAnimeMap[id] = anime;
    myAnimeMap[Number(id)] = anime;
    myAnimeMap[String(id)] = anime;
  });

  const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
  const todaySchedule = [];
  const missingAiredEpisodes = [];

  allAiringAnime.forEach((apiAnime) => {
    const animeId = apiAnime.malId || apiAnime.mal_id || apiAnime.id;
    if (!animeId) return;

    const stored =
      myAnimeMap[animeId] || myAnimeMap[Number(animeId)] || myAnimeMap[String(animeId)];
    if (!stored || stored.userStatus === "DROPPED") return;

    const mergedAnime = {
      ...mergeAiringMetadata(apiAnime, stored, nowMs),
      malId: animeId,
    };
    const watchedEps = Array.isArray(stored.watchedEpisodes)
      ? stored.watchedEpisodes.filter(Number.isFinite)
      : [];
    const assignedFansub = getEffectiveTorrentSourceFansub(stored, principalFansub);

    const localFolder = getAvailableLinkedFolderMatch(
      { ...stored, malId: animeId },
      localFiles,
      localFilesIndex,
    );
    const folderFiles = Array.isArray(localFolder?.files) ? localFolder.files : [];

    const episodeMap = new Map();
    let localMaxEpisode = 0;
    const fallbackTitles = [
      stored?.title || mergedAnime.title,
      stored?.title_english || mergedAnime.title_english,
      ...(stored?.synonyms || mergedAnime.synonyms || []),
      stored?.folderName,
    ];

    for (const file of folderFiles) {
      const epNum = file.episodeNumber ?? extractEpisodeNumber(file.name, fallbackTitles);
      if (Number.isFinite(epNum) && epNum > 0) {
        episodeMap.set(epNum, file);
        if (!file.isDownloading && epNum > localMaxEpisode) {
          localMaxEpisode = epNum;
        }
      }
    }

    const overrideReleasedCount =
      isAnimeActivelyAiring(mergedAnime) && localMaxEpisode > 0 ? localMaxEpisode : undefined;
    const recentOccurrences =
      buildRecentEpisodeOccurrences(mergedAnime, nowMs, { overrideReleasedCount }) || [];

    const maxWatched = watchedEps.length > 0 ? Math.max(...watchedEps) : 0;

    // 1. Evaluar próximo episodio futuro por estrenarse (airingAt > nowMs)
    const nextAiring = mergedAnime.nextAiringEpisode;
    const rawAiringAtMs = Number(nextAiring?.airingAt || 0) * 1000;
    const rawNextEp = Number(nextAiring?.episode || 0);
    const totalEpisodeCount = Number(mergedAnime.totalEpisodes || mergedAnime.episodes || 0);

    let upcomingEp = 0;
    let upcomingAiringAt = 0;

    if (Number.isFinite(rawAiringAtMs) && rawAiringAtMs > nowMs && rawNextEp > 0) {
      upcomingEp = rawNextEp;
      upcomingAiringAt = rawAiringAtMs;
    } else if (
      Number.isFinite(rawAiringAtMs) &&
      rawAiringAtMs > 0 &&
      rawAiringAtMs <= nowMs &&
      rawAiringAtMs + WEEK_MS > nowMs &&
      rawNextEp > 0 &&
      isAnimeActivelyAiring(mergedAnime) &&
      (totalEpisodeCount === 0 || rawNextEp < totalEpisodeCount)
    ) {
      upcomingEp = rawNextEp + 1;
      upcomingAiringAt = rawAiringAtMs + WEEK_MS;
    } else {
      const scheduleEntry = resolveAnimeScheduleEntry(mergedAnime, recentOccurrences, nowMs);
      if (scheduleEntry && scheduleEntry.status === "upcoming" && scheduleEntry.airingAt > nowMs) {
        upcomingEp = scheduleEntry.nextEp;
        upcomingAiringAt = scheduleEntry.airingAt;
      }
    }

    if (upcomingEp > 0 && upcomingAiringAt > nowMs) {
      todaySchedule.push({
        animeId,
        nextEp: upcomingEp,
        airingAt: upcomingAiringAt,
        status: "upcoming",
        anime: {
          ...mergedAnime,
          storedData: stored,
          assignedFansub,
        },
        stored,
        assignedFansub,
        isWatched: false,
        localFile: null,
        candidateFiles: folderFiles,
      });
    }

    // 2. Evaluar episodios emitidos recientemente que NO están vistos y NO están en disco
    //    Solo episodios posteriores al progreso actual y a lo ya descargado en disco.
    if (stored.userStatus !== "PAUSED" && !isCompletedOrDropped(stored)) {
      const highestOwnedOrWatched = Math.max(maxWatched, localMaxEpisode);
      const missingForThisAnime = recentOccurrences
        .filter(({ ep, airedAt }) => {
          if (airedAt > nowMs) return false;
          if (ep <= highestOwnedOrWatched) return false;
          if (watchedEps.includes(ep)) return false;
          if (episodeMap.has(ep)) return false;
          return true;
        })
        // Priorizar el siguiente episodio correlativo que le falta al usuario
        .sort((a, b) => a.ep - b.ep);

      if (missingForThisAnime.length > 0) {
        const target = missingForThisAnime[0];
        missingAiredEpisodes.push({
          key: `${animeId}-${target.ep}`,
          animeId,
          anime: mergedAnime,
          stored,
          ep: target.ep,
          airedAt: target.airedAt,
          isEstimated: target.isEstimated,
          assignedFansub,
          totalMissingRecent: missingForThisAnime.length,
        });
      }
    }
  });

  // Ordenar estrictamente por cercanía de estreno (los más prontos a salir primero)
  todaySchedule.sort((a, b) => a.airingAt - b.airingAt);

  missingAiredEpisodes.sort((a, b) => {
    if (b.airedAt !== a.airedAt) return b.airedAt - a.airedAt;
    return b.ep - a.ep;
  });

  return {
    todaySchedule,
    missingAiredEpisodes: missingAiredEpisodes.slice(0, missingLimit),
  };
}

/**
 * Calcula telemetría ligera de los últimos 7 días para el HudHeader del Dashboard.
 */
export function getWeeklyHeaderTelemetry(myAnimes = {}, unlinkedFoldersCount = 0, nowMs = Date.now()) {
  if (!myAnimes) {
    return {
      weeklyEpisodesCount: 0,
      weeklyHours: "0.0",
      activeWatchingCount: 0,
      unlinkedFoldersCount,
    };
  }

  const cutoffMs = nowMs - SEVEN_DAYS_MS;
  let weeklyEpisodesCount = 0;
  let totalMinutes = 0;
  let activeWatchingCount = 0;

  Object.values(myAnimes).forEach((anime) => {
    if (!anime) return;
    const status = calculateUserStatus(anime);
    if (status === "WATCHING") {
      activeWatchingCount += 1;
    }

    const durationMinutes = resolveEpisodeDuration(anime);
    const history = Array.isArray(anime.watchHistory) ? anime.watchHistory : [];

    history.forEach((entry) => {
      const ts = new Date(entry?.watchedAt || entry?.date || 0).getTime();
      if (Number.isFinite(ts) && ts >= cutoffMs && ts <= nowMs + 60000) {
        weeklyEpisodesCount += 1;
        totalMinutes += durationMinutes;
      }
    });
  });

  return {
    weeklyEpisodesCount,
    weeklyHours: (totalMinutes / 60).toFixed(1),
    activeWatchingCount,
    unlinkedFoldersCount,
  };
}
