import { getAnimeTotalEpisodes } from "./airingStatus";
import { resolveBannerImage, resolveCoverImage } from "./imageCache";
import i18n from "../i18n";

export function resolveAnimeMalId(anime = {}) {
  return anime?.malId ?? anime?.mal_id ?? null;
}

function resolveAnimeId(anime = {}, overrides = {}) {
  const sourceAnime = anime ?? {};
  const sourceOverrides = overrides ?? {};
  return sourceOverrides.malId ?? resolveAnimeMalId(sourceAnime);
}

function normalizeStoredMalId(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !/^\d+$/.test(value.trim())) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? String(id) : null;
}

/** Reindexa únicamente entradas con malId explícito válido; nunca infiere desde AniList. */
export function normalizeStoredAnimeKeys(myAnimes) {
  if (!myAnimes || typeof myAnimes !== 'object' || Array.isArray(myAnimes)) return myAnimes;
  const prototype = Object.getPrototypeOf(myAnimes);
  if (prototype !== Object.prototype && prototype !== null) return myAnimes;

  const proposedByTarget = new Map();
  for (const sourceKey of Object.keys(myAnimes)) {
    const entry = myAnimes[sourceKey];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const targetKey = normalizeStoredMalId(resolveAnimeMalId(entry));
    if (!targetKey || targetKey === sourceKey) continue;
    const proposed = proposedByTarget.get(targetKey) || [];
    proposed.push({ sourceKey, entry });
    proposedByTarget.set(targetKey, proposed);
  }

  const blockedKeys = new Set();
  for (const [targetKey, proposed] of proposedByTarget) {
    if (new Set(proposed.map(({ entry }) => entry)).size > 1) {
      blockedKeys.add(targetKey);
      proposed.forEach(({ sourceKey }) => blockedKeys.add(sourceKey));
      continue;
    }
    const entry = proposed[0].entry;
    if (Object.prototype.hasOwnProperty.call(myAnimes, targetKey) && myAnimes[targetKey] !== entry) {
      blockedKeys.add(targetKey);
      proposed.forEach(({ sourceKey }) => blockedKeys.add(sourceKey));
    }
  }

  let addedBlockedKey = true;
  while (addedBlockedKey) {
    addedBlockedKey = false;
    for (const [targetKey, proposed] of proposedByTarget) {
      if (blockedKeys.has(targetKey) || proposed.some(({ sourceKey }) => blockedKeys.has(sourceKey))) {
        if (!blockedKeys.has(targetKey)) {
          blockedKeys.add(targetKey);
          addedBlockedKey = true;
        }
        for (const { sourceKey } of proposed) {
          if (!blockedKeys.has(sourceKey)) {
            blockedKeys.add(sourceKey);
            addedBlockedKey = true;
          }
        }
      }
    }
  }

  const safeMoves = [];
  for (const [targetKey, proposed] of proposedByTarget) {
    if (blockedKeys.has(targetKey) || proposed.some(({ sourceKey }) => blockedKeys.has(sourceKey))) continue;
    safeMoves.push({
      targetKey,
      entry: proposed[0].entry,
      sourceKeys: proposed.map(({ sourceKey }) => sourceKey),
    });
  }
  if (safeMoves.length === 0) return myAnimes;

  const next = { ...myAnimes };
  Object.setPrototypeOf(next, prototype);
  for (const { targetKey, entry, sourceKeys } of safeMoves) {
    for (const sourceKey of sourceKeys) delete next[sourceKey];
    next[targetKey] = entry;
  }
  return next;
}

function resolveTitle(anime = {}) {
  return anime.title || anime.title_english || anime.title_japanese || "Unknown Title";
}

export function normalizeTitleLanguage(value) {
  return value === 'english' ? 'english' : 'romaji';
}

export function getPreferredAnimeTitle(anime, titleLanguage = 'romaji', fallback = '') {
  if (!anime || typeof anime !== 'object') return fallback;
  if (normalizeTitleLanguage(titleLanguage) === 'english') {
    return anime.title_english || anime.title_romaji || anime.title || fallback;
  }
  return anime.title_romaji || anime.title || anime.title_english || fallback;
}

export function resolveEpisodeDuration(anime = {}) {
  const source = anime ?? {};
  if (typeof source.episodeDuration === "number") {
    return source.episodeDuration;
  }

  if (typeof source.duration === "number") {
    return source.duration;
  }

  if (typeof source.duration === "string") {
    const parsed = Number.parseInt(source.duration, 10);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }

  return 24;
}

function resolveYear(anime = {}) {
  if (anime.year) return anime.year;

  const airedFrom = anime?.aired?.from;
  if (typeof airedFrom === "string") {
    const yearMatch = airedFrom.match(/^(\d{4})/);
    if (yearMatch) {
      return Number(yearMatch[1]);
    }

    const parsed = new Date(airedFrom);
    if (Number.isFinite(parsed.getTime())) {
      return parsed.getUTCFullYear();
    }
  }

  return "N/A";
}

function sanitizeCharacters(characters) {
  if (!Array.isArray(characters)) return [];
  return characters
    .filter(Boolean)
    .slice(0, 16)
    .map((char) => ({
      id: char.id,
      name: char.name,
      role: char.role || "SUPPORTING",
      image: char.image || null,
      voiceActor: char.voiceActor
        ? {
            name: char.voiceActor.name,
            image: char.voiceActor.image || null,
          }
        : null,
    }));
}

function resolveCompletionCleanup(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (typeof value.id !== "string" || !value.id) return null;
  return { ...value };
}

/**
 * Construye un objeto de anime normalizado para persistencia en store.
 * Toma datos crudos desde APIs (AniList/MAL) y los unifica en una estructura
 * canónica. Los overrides permiten forzar valores específicos (ej. al editar
 * manualmente desde la UI).
 *
 * Nota sobre IDs: tanto `malId` (camelCase) como `mal_id` (snake_case) se
 * incluyen en el objeto final para compatibilidad con APIs externas y código
 * interno. Si ambos están presentes en overrides, `malId` tiene prioridad
 * como estándar del proyecto, y `mal_id` se sincroniza automáticamente.
 *
 * @param {Object} [anime={}] - Datos fuente del anime (desde API o contexto).
 * @param {Object} [overrides={}] - Valores que sobreescriben a los fuente.
 * @returns {Object} Entidad de anime normalizada lista para guardar en store.
 */
export function buildStoredAnimeEntry(anime = {}, overrides = {}) {
  const sourceAnime = anime ?? {};
  const sourceOverrides = overrides ?? {};
  const now = new Date().toISOString();
  const animeId = resolveAnimeId(sourceAnime, sourceOverrides);
  const hasExplicitConfirmedMalId =
    Object.hasOwn(sourceOverrides, "confirmedMalId") || Object.hasOwn(sourceAnime, "confirmedMalId");
  const rawConfirmedMalId = Object.hasOwn(sourceOverrides, "confirmedMalId")
    ? sourceOverrides.confirmedMalId
    : sourceAnime.confirmedMalId;
  const normalizedConfirmedMalId = normalizeStoredMalId(rawConfirmedMalId);
  const confirmedMalId = normalizedConfirmedMalId ? Number(normalizedConfirmedMalId) : null;
  const genres = Array.isArray(sourceAnime.genres) ? sourceAnime.genres : [];
  const studios = Array.isArray(sourceAnime.studios) ? sourceAnime.studios : [];
  const completionCleanup = resolveCompletionCleanup(sourceAnime.completionCleanup);

  return {
    anilistId: sourceAnime.anilistId ?? null,
    title: resolveTitle(sourceAnime),
    title_english: sourceAnime.title_english || null,
    coverImage: resolveCoverImage(sourceAnime),
    bannerImage: resolveBannerImage(sourceAnime),
    totalEpisodes: getAnimeTotalEpisodes(sourceAnime),
    episodeDuration: resolveEpisodeDuration(sourceAnime),
    episodeList: Array.isArray(sourceAnime.episodeList) ? sourceAnime.episodeList : [],
    watchedEpisodes: Array.isArray(sourceAnime.watchedEpisodes) ? sourceAnime.watchedEpisodes : [],
    lastEpisodeWatched: sourceAnime.lastEpisodeWatched || 0,
    userStatus: sourceAnime.userStatus || "PLAN_TO_WATCH",
    userScore: sourceAnime.userScore || 0,
    userScoreMode: sourceAnime.userScoreMode || (sourceAnime.userScore ? "manual" : "episode_average"),
    notes: sourceAnime.notes || "",
    episodeRatings: sourceAnime.episodeRatings || {},
    seriesReview: sourceAnime.seriesReview || "",
    watchHistory: Array.isArray(sourceAnime.watchHistory) ? sourceAnime.watchHistory : [],
    dropHistory: Array.isArray(sourceAnime.dropHistory) ? sourceAnime.dropHistory : [],
    completedAt: sourceAnime.completedAt || null,
    ...(completionCleanup ? { completionCleanup } : {}),
    startedAt: sourceAnime.startedAt || null,
    folderName: sourceAnime.folderName || null,
    linkedFolderKind: sourceAnime.folderName && ['root', 'directory'].includes(sourceAnime.linkedFolderKind) ? sourceAnime.linkedFolderKind : null,
    autoLinkDisabled: sourceAnime.autoLinkDisabled === true,
    linkSuggestion: sourceAnime.linkSuggestion || null,
    rejectedSuggestion: sourceAnime.rejectedSuggestion || null,
    torrentAlias: sourceAnime.torrentAlias || "",
    torrentSearchTerm: sourceAnime.torrentSearchTerm || "",
    torrentTitle: sourceAnime.torrentTitle || "",
    torrentSourceFansub: sourceAnime.torrentSourceFansub || null,
    diskAliases: Array.isArray(sourceAnime.diskAliases)
      ? sourceAnime.diskAliases
      : sourceAnime.diskAlias
        ? [sourceAnime.diskAlias]
        : [],
    diskAlias: Array.isArray(sourceAnime.diskAliases) ? sourceAnime.diskAliases[0] || "" : sourceAnime.diskAlias || "",
    lastMetadataFetch: sourceAnime.lastMetadataFetch || now,
    lastExtendedFetch: sourceAnime.lastExtendedFetch || (
      Array.isArray(sourceAnime.characters) && (sourceAnime.characters.length > 0 || Array.isArray(sourceAnime.staff)) ? now : null
    ),
    addedAt: sourceAnime.addedAt || now,
    lastUpdated: sourceAnime.lastUpdated || now,
    genres,
    status: sourceAnime.status || "Unknown",
    type: sourceAnime.type || sourceAnime.format || "TV",
    score: sourceAnime.score || 0,
    synopsis: sourceAnime.synopsis || i18n.t("pages.errors.synopsisUnavailable"),
    year: resolveYear(sourceAnime),
    season: sourceAnime.season || "N/A",
    studios,
    duration: sourceAnime.duration || `${resolveEpisodeDuration(sourceAnime)} min`,
    startDate: sourceAnime.startDate || null,
    airedDate: sourceAnime.airedDate || sourceAnime.aired?.string || "N/A",
    members: sourceAnime.members || 0,
    favorites: sourceAnime.favorites || 0,
    source: sourceAnime.source || "N/A",
    images: sourceAnime.images,
    nextAiringEpisode: sourceAnime.nextAiringEpisode || null,
    endDate: sourceAnime.endDate || null,
    synonyms: Array.isArray(sourceAnime.synonyms) ? sourceAnime.synonyms : [],
    title_romaji: sourceAnime.title_romaji || sourceAnime.title?.romaji || null,
    title_native: sourceAnime.title_native || sourceAnime.title?.native || null,
    relations: Array.isArray(sourceAnime.relations) ? sourceAnime.relations : [],
    relationsBaseline: sourceAnime.relationsBaseline ?? (Array.isArray(sourceAnime.relations) && sourceAnime.relations.length > 0),
    color: sourceAnime.color || null,
    characters: sanitizeCharacters(sourceAnime.characters),
    staff: Array.isArray(sourceAnime.staff) ? sourceAnime.staff.slice(0, 12) : [],
    // Los overrides se aplican primero, luego malId/mal_id consolidan el valor
    // final. Ambas propiedades se mantienen para compatibilidad con APIs externas
    // (snake_case) y el estándar interno del proyecto (camelCase).
    // Nota: animeId ya viene de resolveAnimeId() que prioriza sourceOverrides.malId,
    // mal_id se añade como respaldo explícito por claridad y defensa en profundidad.
    ...sourceOverrides,
    ...(hasExplicitConfirmedMalId ? { confirmedMalId } : {}),
    malId: animeId,
    mal_id: sourceOverrides.mal_id ?? sourceOverrides.malId ?? animeId,
  };
}
