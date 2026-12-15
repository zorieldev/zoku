import { invoke } from "@tauri-apps/api/core";
import i18n from "../i18n";
import { getReleasedEpisodeCount } from "../utils/airingStatus";

const isTestEnv = import.meta.env?.MODE === "test" || Boolean(globalThis.process?.env?.NODE_ENV === "test");
const MIN_INTERVAL = isTestEnv ? 50 : 1200;
const FETCH_TIMEOUT = 10000;

let lastRequestTime = 0;
let queuePromise = Promise.resolve();
let rateLimitUntil = 0;
const rateLimitListeners = new Set();
const inFlightRequests = new Map();

function notifyRateLimitChange() {
  rateLimitListeners.forEach((fn) => {
    try {
      fn(rateLimitUntil);
    } catch (e) {
      console.error("[API] Error en rateLimitListener:", e);
    }
  });
}

export function subscribeToAniListRateLimit(listener) {
  rateLimitListeners.add(listener);
  return () => {
    rateLimitListeners.delete(listener);
  };
}

function parseRetryAfter(message) {
  const match = message.match(/retry-after:\s*(\d+)/i);
  if (match && match[1]) {
    const sec = parseInt(match[1], 10);
    if (Number.isFinite(sec) && sec > 0) return (sec + 2) * 1000;
  }
  if (message.includes("429")) {
    return isTestEnv ? 2000 : 62000;
  }
  return 2000;
}

function normalizeAniListError(error) {
  const message = typeof error === "string" ? error : error?.message || "AniList unavailable";
  const lowered = message.toLowerCase();

  if (lowered.includes("timeout")) {
    return new Error(i18n.t("pages.errors.anilistTimeout"));
  }

  if (
    lowered.includes("temporarily disabled") ||
    lowered.includes("stability issues") ||
    lowered.includes("403")
  ) {
    return Object.assign(new Error(i18n.t("pages.errors.anilistMaintenance")), { isAniListNotice: true });
  }

  if (lowered.includes("429")) {
    return Object.assign(new Error(i18n.t("pages.errors.anilistRateLimit")), { isAniListNotice: true });
  }

  if (lowered.includes("503") || lowered.includes("502") || lowered.includes("500")) {
    return new Error(i18n.t("pages.errors.anilistUnavailable"));
  }

  return new Error(message);
}

function stableSerialize(obj) {
  if (obj === null || typeof obj !== "object") {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return `[${obj.map(stableSerialize).join(",")}]`;
  }
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableSerialize(obj[k])}`).join(",")}}`;
}

async function queryAniList(query, variables = {}) {
  // Deduplicación en vuelo (Single-Flight / Request Coalescing):
  // Si entra una llamada idéntica mientras otra está en curso, se devuelve la misma promesa.
  const coalescingKey = `${query.trim()}::${stableSerialize(variables)}`;
  const existingTask = inFlightRequests.get(coalescingKey);
  if (existingTask) {
    return existingTask;
  }

  const execute = async () => {
    const now = Date.now();
    if (now < rateLimitUntil) {
      const waitMs = rateLimitUntil - now;
      if (!isTestEnv && waitMs > 3000) {
        throw normalizeAniListError("AniList limito temporalmente las peticiones. Intenta de nuevo en unos segundos.");
      }
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }

    const afterWait = Date.now();
    const timeSinceLast = afterWait - lastRequestTime;
    if (timeSinceLast < MIN_INTERVAL) {
      await new Promise((resolve) => setTimeout(resolve, MIN_INTERVAL - timeSinceLast));
    }
    lastRequestTime = Date.now();

    let timeoutId;
    try {
      const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error("Timeout")), FETCH_TIMEOUT);
      });

      const fetchPromise = invoke("query_anilist", { query, variables });
      const result = await Promise.race([fetchPromise, timeoutPromise]);

      if (result.errors?.length) {
        throw new Error(result.errors.map((entry) => entry.message).join(" | "));
      }

      return result.data;
    } catch (error) {
      const rawMessage = typeof error === "string" ? error : error?.message || "";
      if (rawMessage.includes("429") || rawMessage.includes("limito temporalmente")) {
        const waitMs = parseRetryAfter(rawMessage);
        rateLimitUntil = Math.max(rateLimitUntil, Date.now() + waitMs);
        notifyRateLimitChange();
      } else if (
        rawMessage.includes("temporarily disabled") ||
        rawMessage.includes("stability issues") ||
        rawMessage.includes("403")
      ) {
        rateLimitUntil = Math.max(rateLimitUntil, Date.now() + (isTestEnv ? 2000 : 60000));
        notifyRateLimitChange();
      }
      throw normalizeAniListError(error);
    } finally {
      clearTimeout(timeoutId);
    }
  };

  const task = queuePromise.then(() => execute());
  queuePromise = task.catch(() => {});

  inFlightRequests.set(coalescingKey, task);
  task
    .finally(() => {
      inFlightRequests.delete(coalescingKey);
    })
    .catch(() => {});

  return task;
}

function mapAiringSchedule(media) {
  const nodes = media?.airingSchedule?.nodes;
  if (!Array.isArray(nodes)) return [];

  return nodes
    .map((node) => {
      const episode = Number(node?.episode);
      const airedAt = Number(node?.airingAt) * 1000;
      if (!Number.isFinite(episode) || episode <= 0 || !Number.isFinite(airedAt) || airedAt <= 0) {
        return null;
      }

      return { episode, airedAt };
    })
    .filter(Boolean)
    .sort((first, second) => first.episode - second.episode);
}

function mapMedia(media) {
  if (!media) return null;

  const cleanDescription = media.description
    ? media.description
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<[^>]*>/g, "")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#039;/g, "'")
        .trim()
    : "No description available.";

  const statusMap = {
    RELEASING: "En emision",
    FINISHED: "Finalizado",
    NOT_YET_RELEASED: "Proximamente",
    CANCELLED: "Cancelado",
    HIATUS: "En pausa",
  };

  const demoTags = ["Shounen", "Seinen", "Shoujo", "Josei"];
  const demographic = media.tags?.find((tag) => demoTags.includes(tag.name))?.name || i18n.t("pages.errors.unknownDemographic");

  let normalizedType = media.format || "TV";
  if (normalizedType === "TV_SHORT") normalizedType = "TV";

  const airingSchedule = mapAiringSchedule(media);
  const airingScheduleByEpisode = new Map(airingSchedule.map((entry) => [entry.episode, entry.airedAt]));

  const characters = media.characters?.edges
    ? media.characters.edges
        .map((edge) => {
          const node = edge?.node;
          if (!node) return null;
          const va = edge.voiceActors?.[0];
          return {
            id: node.id,
            name: node.name?.userPreferred || node.name?.full || i18n.t("pages.errors.unknownDemographic"),
            role: edge.role || "SUPPORTING",
            image: node.image?.medium || node.image?.large || null,
            voiceActor: va
              ? {
                  id: va.id,
                  name: va.name?.userPreferred || va.name?.full || i18n.t("pages.errors.unknownDemographic"),
                  image: va.image?.medium || va.image?.large || null,
                }
              : null,
          };
        })
        .filter(Boolean)
    : null;

  const staff = media.staff?.edges
    ? media.staff.edges
        .map((edge) => {
          const node = edge?.node;
          if (!node) return null;
          return {
            id: node.id,
            name: node.name?.userPreferred || node.name?.full || i18n.t("pages.errors.unknownDemographic"),
            role: edge.role || "Staff",
          };
        })
        .filter(Boolean)
    : null;

  const totalEpisodes = media.episodes || 0;
  const releasedEpisodes = getReleasedEpisodeCount({
    status: statusMap[media.status] || media.status || "UNKNOWN",
    episodes: 0,
    totalEpisodes,
    nextAiringEpisode: media.nextAiringEpisode,
    airingSchedule,
  });

  const airedDate = media.startDate?.year
    ? `${media.startDate.day || "?"}/${media.startDate.month || "?"}/${media.startDate.year}`
    : "N/A";

  const relations = media.relations?.edges
    ? media.relations.edges
        .filter((edge) => edge.node?.type === "ANIME")
        .map((edge) => ({
          relationType: edge.relationType,
          mal_id: edge.node.idMal || edge.node.id,
          malId: edge.node.idMal || edge.node.id,
          confirmedMalId: Number.isSafeInteger(edge.node.idMal) && edge.node.idMal > 0 ? edge.node.idMal : null,
          anilistId: edge.node.id,
          title: edge.node.title?.userPreferred || edge.node.title?.english || edge.node.title?.romaji || "Unknown Title",
          title_english: edge.node.title?.english || null,
          title_romaji: edge.node.title?.romaji || null,
          title_native: edge.node.title?.native || null,
          type: edge.node.format || "TV",
          format: edge.node.format || "TV",
          status: edge.node.status || "UNKNOWN",
          coverImage: edge.node.coverImage?.large || edge.node.coverImage?.medium || "",
          bannerImage: edge.node.bannerImage || null,
          score: edge.node.averageScore ? edge.node.averageScore / 10 : 0,
        }))
    : [];

  return {
    mal_id: media.idMal || media.id,
    malId: media.idMal || media.id,
    confirmedMalId: Number.isSafeInteger(media.idMal) && media.idMal > 0 ? media.idMal : null,
    anilistId: media.id,
    title: media.title.userPreferred || media.title.english || media.title.romaji,
    title_english: media.title.english,
    title_romaji: media.title.romaji,
    title_native: media.title.native,
    synonyms: media.synonyms || [],
    images: {
      jpg: {
        large_image_url: media.coverImage.extraLarge || media.coverImage.large,
        small_image_url: media.coverImage.medium,
      },
    },
    coverImage: media.coverImage.extraLarge || media.coverImage.large,
    color: media.coverImage?.color || null,
    bannerImage: media.bannerImage,
    synopsis: cleanDescription,
    score: media.averageScore ? media.averageScore / 10 : 0,
    rank:
      media.rankings?.find((ranking) => ranking.allTime && ranking.type === "RATED")?.rank ||
      media.rankings?.[0]?.rank ||
      null,
    popularity: media.popularity,
    rating: media.isAdult ? "R18+" : "TV-14",
    type: normalizedType,
    format: normalizedType,
    status: statusMap[media.status] || media.status || "UNKNOWN",
    episodes: totalEpisodes,
    totalEpisodes,
    releasedEpisodes,
    year: media.seasonYear || media.startDate?.year || "N/A",
    season: media.season || "N/A",
    get episodeList() {
      const count = totalEpisodes > 0 ? totalEpisodes : (releasedEpisodes || 0);
      return Array.from({ length: count }, (_, index) => ({
        mal_id: index + 1,
        title: i18n.t("pages.errors.epTitleFallback", { ep: index + 1 }),
        aired: null,
        airedAt: airingScheduleByEpisode.get(index + 1) || null,
      }));
    },
    duration: media.duration ? `${media.duration} min` : "24 min",
    genres: media.genres ? media.genres.map((genre, index) => ({ mal_id: index, name: genre })) : [],
    demographics: [{ name: demographic }],
    studios: media.studios?.nodes?.map((studio) => ({ name: studio.name })) || [],
    source: media.source || "UNKNOWN",
    airedDate,
    startDate: media.startDate || null,
    aired: {
      from: media.startDate?.year ? `${media.startDate.year}-${media.startDate.month}-${media.startDate.day}` : null,
      string: airedDate,
    },
    members: media.popularity,
    favorites: media.favourites,
    isAdult: media.isAdult,
    nextAiringEpisode: media.nextAiringEpisode,
    airingSchedule,
    endDate: media.endDate,
    relations,
    characters,
    staff,
  };
}

const MEDIA_FIELDS = `
  id
  idMal
  title {
    romaji
    english
    native
    userPreferred
  }
  synonyms
  description
  coverImage {
    extraLarge
    large
    medium
    color
  }
  bannerImage
  format
  status
  episodes
  duration
  genres
  tags {
    name
  }
  averageScore
  popularity
  favourites
  startDate {
    year
    month
    day
  }
  endDate {
    year
    month
    day
  }
  studios(isMain: true) {
    nodes {
      name
    }
  }
  rankings {
    rank
    type
    allTime
  }
  isAdult
  seasonYear
  season
  source
  nextAiringEpisode {
    airingAt
    timeUntilAiring
    episode
  }
  airingSchedule(notYetAired: false, perPage: 50) {
    nodes {
      episode
      airingAt
    }
  }
  relations {
    edges {
      relationType(version: 2)
      node {
        id
        idMal
        title {
          romaji
          english
          native
          userPreferred
        }
        type
        format
        status
        coverImage {
          large
          medium
        }
        bannerImage
        averageScore
      }
    }
  }
`;

const MEDIA_EXTENDED_FIELDS = `
  ${MEDIA_FIELDS}
  characters(perPage: 9, sort: [ROLE, RELEVANCE]) {
    edges {
      role
      node {
        id
        name {
          userPreferred
          full
        }
        image {
          medium
          large
        }
      }
      voiceActors(language: JAPANESE) {
        id
        name {
          userPreferred
          full
        }
        image {
          medium
          large
        }
      }
    }
  }
  staff(perPage: 8) {
    edges {
      role
      node {
        id
        name {
          userPreferred
          full
        }
      }
    }
  }
`;

export function getCurrentSeasonAndYear() {
  const month = new Date().getMonth();
  let season = "FALL";
  if (month < 3) season = "WINTER";
  else if (month < 6) season = "SPRING";
  else if (month < 9) season = "SUMMER";

  const year = new Date().getFullYear();
  return { season, year };
}

export async function getFullSeasonAnime(seasonParam, yearParam) {
  const current = getCurrentSeasonAndYear();
  const season = seasonParam || current.season;
  const year = Number(yearParam) || current.year;

  const query = `
    query ($page: Int, $season: MediaSeason, $seasonYear: Int) {
      Page (page: $page, perPage: 50) {
        pageInfo {
          hasNextPage
        }
        media (
          type: ANIME,
          season: $season,
          seasonYear: $seasonYear,
          isAdult: false,
          sort: [POPULARITY_DESC]
        ) {
          ${MEDIA_FIELDS}
        }
      }
    }
  `;

  let allAnimes = [];
  const seenIds = new Set();
  let page = 1;
  let hasNextPage = true;

  while (hasNextPage && page <= 8) {
    let result;
    try {
      result = await queryAniList(query, { page, season, seasonYear: year });
    } catch (error) {
      if (page > 1 && allAnimes.length > 0) {
        console.warn(`[API] Temporada ${season} ${year} detenida en página ${page} (${allAnimes.length} series):`, error);
        break;
      }
      throw error;
    }

    const mappedPage = (result?.Page?.media || []).map(mapMedia);
    for (const item of mappedPage) {
      const key = String(item.malId || item.anilistId || "");
      if (key && seenIds.has(key)) continue;
      if (key) seenIds.add(key);
      allAnimes.push(item);
    }

    hasNextPage = Boolean(result?.Page?.pageInfo?.hasNextPage);
    page += 1;
  }

  return allAnimes;
}

const searchCache = new Map();
const SEARCH_CACHE_TTL = 15 * 60 * 1000;
const MAX_SEARCH_CACHE_SIZE = 50;

export async function searchAnime(queryText, page = 1) {
  const normalizedQuery = (queryText || "").trim().toLowerCase();
  const cacheKey = `${normalizedQuery}::${page}`;

  const cached = searchCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < SEARCH_CACHE_TTL) {
    return cached.data;
  }

  const query = `
    query ($search: String, $page: Int) {
      Page (page: $page, perPage: 24) {
        pageInfo {
          lastPage
          hasNextPage
          currentPage
          total
        }
        media (search: $search, type: ANIME, isAdult: false, sort: [SEARCH_MATCH, POPULARITY_DESC]) {
          ${MEDIA_FIELDS}
        }
      }
    }
  `;

  const result = await queryAniList(query, { search: queryText, page });

  if (!result?.Page?.media) {
    return {
      data: [],
      pagination: { total: 0, current_page: 1, last_visible_page: 1, has_next_page: false },
    };
  }

  const mapped = {
    data: result.Page.media.map(mapMedia),
    pagination: {
      total: result.Page.pageInfo.total,
      current_page: result.Page.pageInfo.currentPage,
      last_visible_page: result.Page.pageInfo.lastPage,
      has_next_page: result.Page.pageInfo.hasNextPage,
    },
  };

  if (searchCache.size >= MAX_SEARCH_CACHE_SIZE) {
    const oldestKey = searchCache.keys().next().value;
    if (oldestKey !== undefined) searchCache.delete(oldestKey);
  }
  searchCache.set(cacheKey, { data: mapped, timestamp: Date.now() });

  return mapped;
}

async function getAnimeDetailsByQuery(identifier, fieldName, isExtended = false) {
  if (!identifier) return null;

  const fields = isExtended ? MEDIA_EXTENDED_FIELDS : MEDIA_FIELDS;
  const query = `
    query ($id: Int) {
      Media (${fieldName}: $id, type: ANIME) {
        ${fields}
      }
    }
  `;

  const result = await queryAniList(query, { id: Number(identifier) });
  return result?.Media ? mapMedia(result.Media) : null;
}

const animeDetailsCache = new Map();
const DETAILS_CACHE_TTL = 30 * 60 * 1000;
const MAX_DETAILS_CACHE_SIZE = 200;

function setDetailsCache(key, data) {
  if (animeDetailsCache.size >= MAX_DETAILS_CACHE_SIZE) {
    const oldestKey = animeDetailsCache.keys().next().value;
    if (oldestKey !== undefined) animeDetailsCache.delete(oldestKey);
  }
  animeDetailsCache.set(key, { data, timestamp: Date.now() });
}

export async function getAnimeDetails(id, options = {}) {
  if (!id && !options.anilistId) return null;

  const isExtended = Boolean(options.extended);
  const cacheKey = `${id || ""}:${options.anilistId || ""}:${isExtended ? "ext" : "base"}`;
  if (!options.force) {
    const cached = animeDetailsCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < DETAILS_CACHE_TTL) {
      return cached.data;
    }
  }

  const malId = Number(id);
  if (Number.isFinite(malId) && malId > 0) {
    const byMalId = await getAnimeDetailsByQuery(malId, "idMal", isExtended);
    if (byMalId) {
      setDetailsCache(cacheKey, byMalId);
      return byMalId;
    }
  }

  const anilistId = Number(options.anilistId);
  if (Number.isFinite(anilistId) && anilistId > 0) {
    const byAniListId = await getAnimeDetailsByQuery(anilistId, "id", isExtended);
    if (byAniListId) {
      setDetailsCache(cacheKey, byAniListId);
      return byAniListId;
    }
  }

  return null;
}

export async function getAnimeDetailsBatch(ids) {
  if (!ids || ids.length === 0) return [];

  const chunkSize = 50;
  let allResults = [];
  let firstError = null;
  let shouldStopBatch = false;

  for (let index = 0; index < ids.length && !shouldStopBatch; index += chunkSize) {
    const chunkIds = ids.slice(index, index + chunkSize);
    const query = `
      query ($ids: [Int]) {
        Page (perPage: 50) {
          media (idMal_in: $ids, type: ANIME) {
            ${MEDIA_FIELDS}
          }
        }
      }
    `;

    let retries = 3;
    let success = false;

    while (retries > 0 && !success) {
      try {
        const result = await queryAniList(query, { ids: chunkIds });
        if (result?.Page?.media) {
          allResults = allResults.concat(result.Page.media.map(mapMedia).filter(Boolean));
        }
        success = true;
      } catch (error) {
        const isRateLimit = error.message.includes("limito temporalmente") || error.message.includes("429");
        if (isRateLimit) {
          const waitMs = Math.max(2000, rateLimitUntil - Date.now());
          if (!isTestEnv && waitMs > 3000) {
            if (!firstError) {
              firstError = error;
            }
            console.warn(`[API] Rate limit activo (${(waitMs / 1000).toFixed(1)}s restantes). Deteniendo batch para usar fallback local inmediato.`);
            shouldStopBatch = true;
            break;
          }
          retries -= 1;
          if (retries > 0) {
            console.warn(`[API] Rate limit detectado en batch ${index}. Esperando ${(waitMs / 1000).toFixed(1)}s... (quedan ${retries} intentos)`);
            await new Promise((resolve) => setTimeout(resolve, waitMs));
            continue;
          }
        }

        if (!firstError) {
          firstError = error;
        }
        console.warn(`Error fetching batch from ${index} to ${index + chunkSize}:`, error);
        shouldStopBatch = true;
        break;
      }
    }
  }

  if (allResults.length === 0 && firstError) {
    throw firstError;
  }

  return allResults;
}

export async function fetchConfirmedMalIdsByAniListIds(anilistIds) {
  if (!Array.isArray(anilistIds) || anilistIds.length === 0) {
    return { results: new Map(), partial: false };
  }

  const uniqueIds = [
    ...new Set(
      anilistIds
        .map((id) => Number(id))
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  ];

  if (uniqueIds.length === 0) {
    return { results: new Map(), partial: false };
  }

  const results = new Map();
  const chunkSize = 50;
  const query = `
    query ($ids: [Int]) {
      Page (perPage: 50) {
        media (id_in: $ids, type: ANIME) {
          id
          idMal
        }
      }
    }
  `;

  for (let index = 0; index < uniqueIds.length; index += chunkSize) {
    const chunkIds = uniqueIds.slice(index, index + chunkSize);
    try {
      const response = await queryAniList(query, { ids: chunkIds });
      const mediaList = Array.isArray(response?.Page?.media) ? response.Page.media : [];
      for (const media of mediaList) {
        if (!Number.isSafeInteger(media?.id) || media.id <= 0) continue;
        const confirmed = Number.isSafeInteger(media.idMal) && media.idMal > 0 ? media.idMal : null;
        results.set(media.id, confirmed);
      }
    } catch (error) {
      if (results.size > 0) {
        return { results, partial: true };
      }
      throw error;
    }
  }

  return { results, partial: false };
}

export function getAniListRateLimitCooldown() {
  const remainingMs = rateLimitUntil - Date.now();
  return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
}

export function isAniListRateLimited() {
  return Date.now() < rateLimitUntil;
}

export function __resetRateLimitForTests() {
  rateLimitUntil = 0;
  lastRequestTime = 0;
  queuePromise = Promise.resolve();
  animeDetailsCache.clear();
  searchCache.clear();
  notifyRateLimitChange();
}
