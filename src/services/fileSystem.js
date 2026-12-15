import i18n from "../i18n";
import { buildAliasOwners, normalizeDiskAlias, diskAliasKeys } from "../utils/diskAliases";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { normalizeComparablePath, normalizeFolderIdentity, findFolderByIdentity, getFolderKind, getGroupId } from "../utils/folderIdentity";
import { extractEpisodeNumber, detectConstantNumbers, hasTempDownloadExtension, isVideoFileName } from "../utils/fileParsing";
import {
  extractBaseTitle,
  extractRootFileBaseTitle,
  extractSeasonNumber,
  normalizeForSearch,
} from "../utils/titleIdentity";

export { normalizeComparablePath };

const DOWNLOAD_ACTIVITY_GRACE_MS = 10 * 1000;
const DIRECT_DOWNLOAD_ACTIVITY_WINDOW_MS = 10 * 1000;

let rootFileTitles = new Map();
let rootTitleScanId = 0;
let publishedRootTitleScanId = 0;

function isPathWithinBase(targetPath, basePath) {
  const normalizedTarget = normalizeComparablePath(targetPath);
  const normalizedBase = normalizeComparablePath(basePath);

  if (!normalizedTarget || !normalizedBase) return false;
  return normalizedTarget.startsWith(`${normalizedBase}/`);
}

function isFileInUseMessage(message) {
  const lowered = String(message || "").toLowerCase();
  return (
    lowered.includes("used by another process") ||
    lowered.includes("being used by another process") ||
    lowered.includes("file in use") ||
    lowered.includes("sharing violation") ||
    lowered.includes("resource busy") ||
    lowered.includes("ebusy") ||
    lowered.includes("siendo usado por otra aplicacion") ||
    lowered.includes("esta siendo usado por otra aplicacion") ||
    lowered.includes("os error 32") ||
    lowered.includes("os error 145") ||
    /acceso.*denegado/.test(lowered) ||
    /permiso.*denegado/.test(lowered) ||
    lowered.includes("directory is not empty")
  );
}

function isCompletedAnime(anime) {
  return anime?.userStatus === "COMPLETED";
}

function parseTimestamp(value) {
  const timestamp = value ? new Date(value).getTime() : 0;
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function isDirectDownloadActivity(file, intentAt, now = Date.now()) {
  const modifiedAtMs = Number(file?.modifiedAtMs || 0);
  if (!intentAt || !modifiedAtMs) return false;

  return (
    modifiedAtMs >= intentAt - DOWNLOAD_ACTIVITY_GRACE_MS && now - modifiedAtMs <= DIRECT_DOWNLOAD_ACTIVITY_WINDOW_MS
  );
}

export function folderHasActiveDownload(folder, downloadIntentAt, now = Date.now()) {
  const intentAt = parseTimestamp(downloadIntentAt);
  if (!folder?.files?.length || !intentAt) return false;

  return folder.files.some((file) => file.isDownloading || isDirectDownloadActivity(file, intentAt, now));
}

export function folderHasTempDownloadFile(folder) {
  return Boolean(folder?.files?.some((file) => file.isDownloading));
}

function markFolderDownloadActivity(folder, anime, now = Date.now()) {
  const intentAt = parseTimestamp(anime?.downloadIntentAt);
  if (!folder?.files?.length || !intentAt) return;
  if (folderHasTempDownloadFile(folder)) return;
  if (anime?.downloadTrackingMode === "temp") return;

  const directCandidates = folder.files.filter((file) => isDirectDownloadActivity(file, intentAt, now));
  if (directCandidates.length === 0) return;

  const latestModifiedAt = Math.max(...directCandidates.map((file) => Number(file.modifiedAtMs || 0)));
  folder.files = folder.files.map((file) => ({
    ...file,
    isDownloading: file.isDownloading || Number(file.modifiedAtMs || 0) === latestModifiedAt,
  }));
}

function toUniqueSearchKeys(values) {
  return Array.from(
    new Set(
      (Array.isArray(values) ? values : [])
        .map((value) => normalizeForSearch(value))
        .filter((val) => val && val.length >= 2),
    ),
  );
}

export function isSeasonCompatible(folder, anime) {
  if (anime?.folderName && folder?.folderName && anime.folderName === folder.folderName) {
    return true;
  }

  // Títulos de API son limpios, nunca tienen número de episodio
  const animeSeason =
    extractSeasonNumber(anime?.title, { allowTrailingNumber: true }) ??
    extractSeasonNumber(anime?.title_english, { allowTrailingNumber: true });

  // Carpetas reales NO tienen episodios → número final = temporada
  const isRealFolder = !folder?.isRootFile;
  const folderSeasons = [
    extractSeasonNumber(folder?.folderName, { allowTrailingNumber: isRealFolder }),
    extractSeasonNumber(folder?.files?.[0]?.name),
  ].filter(Number.isFinite);

  if (folderSeasons.length === 0) {
    return true;
  }

  // Incompatibilidad inversa: carpeta indica temporada ≥2 pero el anime
  // no tiene temporada → el anime es Season 1, no son compatibles
  if (!animeSeason) {
    return !folderSeasons.some((s) => s >= 2);
  }

  return folderSeasons.includes(animeSeason);
}

const SPECIAL_TYPE_PATTERN = /\b(?:OVA|ONA|OAD)\b/gi;
const specialTypeTagsCache = new Map();
const MAX_SPECIAL_TYPE_TAGS_CACHE = 2000;

function getSpecialTypeTags(text) {
  if (!text) return [];
  const key = String(text);
  const cached = specialTypeTagsCache.get(key);
  if (cached !== undefined) return cached;

  const matches = key.match(SPECIAL_TYPE_PATTERN);
  const result = matches ? Array.from(new Set(matches.map((m) => m.toUpperCase()))) : [];

  if (specialTypeTagsCache.size >= MAX_SPECIAL_TYPE_TAGS_CACHE) {
    const oldest = specialTypeTagsCache.keys().next().value;
    if (oldest !== undefined) specialTypeTagsCache.delete(oldest);
  }
  specialTypeTagsCache.set(key, result);

  return result;
}

/**
 * Verifica que la carpeta/archivo y el anime coincidan en tipo especial (OVA/ONA/OAD).
 * - Si uno de los dos tiene tags especiales y el otro no → incompatible.
 * - Si ambos tienen tags especiales, deben compartir al menos un tag especial para ser compatibles.
 * - Si ninguno tiene tags especiales → compatible.
 */
export function isSpecialTypeCompatible(folder, anime) {
  if (anime?.folderName && folder?.folderName && anime.folderName === folder.folderName) {
    return true;
  }

  const folderTags = new Set([
    ...getSpecialTypeTags(folder?.folderName),
    ...(folder?.files || []).flatMap((f) => getSpecialTypeTags(f?.name)),
  ]);

  const animeTags = new Set([...getSpecialTypeTags(anime?.title), ...getSpecialTypeTags(anime?.title_english)]);

  const folderHasSpecial = folderTags.size > 0;
  const animeHasSpecial = animeTags.size > 0;

  if (folderHasSpecial !== animeHasSpecial) {
    return false;
  }

  if (folderHasSpecial && animeHasSpecial) {
    const hasOverlap = Array.from(folderTags).some((tag) => animeTags.has(tag));
    return hasOverlap;
  }

  return true;
}

export function isSagaOrFormatCompatible(folder, anime) {
  if (anime?.folderName && folder?.folderName && anime.folderName === folder.folderName) {
    return true;
  }

  // 1. Respetar el diskAlias, diskAliases o torrentSearchTerm aprendido/guardado (mantiene el hilo del torrent descargado)
  const diskAliases = Array.isArray(anime?.diskAliases)
    ? anime.diskAliases
    : anime?.diskAlias ? [anime.diskAlias] : [];
  const normDiskAliases = diskAliases.map(normalizeForSearch).filter(Boolean);
  const normTorrentTerm = anime?.torrentSearchTerm ? normalizeForSearch(anime.torrentSearchTerm) : "";
  const normFolderName = folder?.folderName ? normalizeForSearch(folder.folderName) : "";

  if (normFolderName && (
    normDiskAliases.some((alias) => alias === normFolderName || normFolderName.includes(alias) || alias.includes(normFolderName)) ||
    (normTorrentTerm && normTorrentTerm === normFolderName)
  )) {
    return true;
  }

  // 2. Respetar la intención de descarga activa (< 30 min) si el nombre contiene o coincide con el alias
  const intentAt = anime?.downloadIntentAt ? new Date(anime.downloadIntentAt).getTime() : 0;
  const hasRecentIntent = intentAt > 0 && Date.now() - intentAt < 30 * 60 * 1000;
  if (hasRecentIntent && normFolderName && normDiskAliases.some((alias) => normFolderName.includes(alias) || alias.includes(normFolderName))) {
    return true;
  }

  const MOVIE_KEYWORDS = /\b(?:Movie|Pelicula|Film|Gekijouban)\b|劇場版/i;
  const isMovieFolder =
    MOVIE_KEYWORDS.test(folder?.folderName) || (folder?.files || []).some((file) => MOVIE_KEYWORDS.test(file.name));

  const isAnimeMovie = anime?.format === "MOVIE" || anime?.type === "MOVIE";

  // Una carpeta con keywords de película solo debe vincularse a un anime tipo MOVIE
  if (isMovieFolder && !isAnimeMovie) {
    return false;
  }

  // Un anime tipo MOVIE solo debe vincularse a una carpeta que indique explícitamente
  // que es una película. Esto evita que "Made in Abyss" (S1) se vincule a la película
  // "Made in Abyss: Fukaki Tamashii no Reimei" por coincidencia parcial del título base.
  if (isAnimeMovie && !isMovieFolder) {
    return false;
  }

  // Regla de subtítulo distintivo para evitar colisiones de temporadas/secuelas
  // Si el título del anime tiene un subtítulo largo y distintivo después de ":" o "-"
  // y la carpeta/archivo no contiene ninguna palabra clave de ese subtítulo.
  const getSubTitleKeywords = (title) => {
    if (!title) return [];
    const parts = title.split(/[:\-–—]/);
    if (parts.length < 2) return [];

    const subPart = parts[parts.length - 1].trim();
    const stopWords = new Set(["the", "and", "for", "with", "und", "del", "las", "los", "der", "das", "les", "des"]);
    return subPart
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, "")
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !stopWords.has(w));
  };

  const animeSubKeywords = [...getSubTitleKeywords(anime?.title), ...getSubTitleKeywords(anime?.title_english)];

  if (animeSubKeywords.length > 0) {
    // Si la serie no tiene precuelas ni secuelas (es una serie unitaria/nueva sin otras temporadas),
    // y el nombre de la carpeta coincide con la parte principal previa a los dos puntos,
    // no descartar por falta del subtítulo explicativo de la novela ligera.
    const relations = anime?.relations || [];
    const hasPrequelOrSequel = relations.some(
      (r) => r.relationType === "PREQUEL" || r.relationType === "SEQUEL"
    );
    if (!hasPrequelOrSequel) {
      const parts = (anime?.title || "").split(/[:\-–—]/);
      if (parts.length >= 2) {
        const prefix = normalizeForSearch(parts[0]);
        if (prefix.length >= 4 && (normFolderName.includes(prefix) || prefix.includes(normFolderName))) {
          return true;
        }
      }
    }

    const folderText =
      `${folder?.folderName || ""} ${(folder?.files || []).map((f) => f.name).join(" ")}`.toLowerCase();
    const hasSubTitleKeyword = animeSubKeywords.some((word) => folderText.includes(word));

    const SEASON_2_OR_MORE = /\b(?:S[2-9]|Season\s*[2-9]|T[2-9]|Temporada\s*[2-9])\b/i;
    const isExplicitSequelFolder =
      SEASON_2_OR_MORE.test(folder?.folderName) || (folder?.files || []).some((f) => SEASON_2_OR_MORE.test(f.name));

    if (!hasSubTitleKeyword && !isExplicitSequelFolder) {
      return false; // Falta el subtítulo distintivo del anime, probablemente pertenece a otra temporada
    }
  }

  // Resolución cruzada de sagas usando las relaciones de AniList
  if (anime?.relations && anime.relations.length > 0) {
    const animeKeys = buildAnimeSearchKeys(anime);
    const folderKeys = buildFolderSearchKeys(folder);

    if (animeKeys.length > 0 && folderKeys.length > 0) {
      const currentScore = Math.max(
        ...folderKeys.map((folderKey) =>
          Math.max(...animeKeys.map((animeKey) => getKeyMatchScore(folderKey, animeKey, false))),
        ),
      );

      for (const rel of anime.relations) {
        const relKeys = buildAnimeSearchKeys(rel);
        if (relKeys.length === 0) continue;

        const relScore = Math.max(
          ...folderKeys.map((folderKey) =>
            Math.max(...relKeys.map((relKey) => getKeyMatchScore(folderKey, relKey, false))),
          ),
        );

        if (relScore > currentScore) {
          return false;
        }

        // Si hay un empate en el score máximo de coincidencia (por ejemplo, 1.0 por abreviaciones):
        // Desempatamos verificando si el relacionado tiene un match exacto con el título base de la carpeta
        // y el anime actual no. Esto previene que la carpeta de la S1 se asocie a la S2.
        if (relScore === currentScore && relScore > 0) {
          const folderBaseTitle = extractBaseTitle(folder?.folderName || "").toLowerCase();

          const currentTitles = [anime?.title, anime?.title_english, anime?.title_romaji]
            .filter(Boolean)
            .map((t) => String(t).toLowerCase());

          const relTitles = [rel?.title, rel?.title_english, rel?.title_romaji]
            .filter(Boolean)
            .map((t) => String(t).toLowerCase());

          const relHasExactMatch = relTitles.includes(folderBaseTitle);
          const currentHasExactMatch = currentTitles.includes(folderBaseTitle);

          if (relHasExactMatch && !currentHasExactMatch) {
            return false;
          }
        }
      }
    }
  }

  return true;
}

const tokenCache = new Map();
const MAX_TOKEN_CACHE = 2500;

function tokenizeSearchKey(value) {
  if (!value) return [];
  const key = String(value);
  const cached = tokenCache.get(key);
  if (cached !== undefined) return cached;

  const tokens = key
    .split(" ")
    .map((part) => part.trim())
    .filter((part) => part.length >= 3);

  if (tokenCache.size >= MAX_TOKEN_CACHE) {
    const oldest = tokenCache.keys().next().value;
    if (oldest !== undefined) tokenCache.delete(oldest);
  }
  tokenCache.set(key, tokens);

  return tokens;
}

const folderKeysCache = new Map();
const MAX_FOLDER_KEYS_CACHE = 1500;

function buildFolderSearchKeys(folder) {
  const sig = `${folder?.folderName || ''}|${folder?.files?.[0]?.name || ''}`;
  if (sig) {
    const cached = folderKeysCache.get(sig);
    if (cached !== undefined) return cached;
  }

  const result = toUniqueSearchKeys([
    folder?.folderName,
    extractBaseTitle(folder?.folderName),
    folder?.files?.[0]?.name ? extractBaseTitle(folder.files[0].name) : "",
  ]);

  if (sig) {
    if (folderKeysCache.size >= MAX_FOLDER_KEYS_CACHE) {
      const oldest = folderKeysCache.keys().next().value;
      if (oldest !== undefined) folderKeysCache.delete(oldest);
    }
    folderKeysCache.set(sig, result);
  }

  return result;
}

function getTitleAbbreviations(title) {
  if (!title) return [];
  const cleanTitle = title.replace(/[-_.:]+/g, " ").trim();
  const words = cleanTitle.split(/\s+/);

  const abbrevs = [];
  if (words.length >= 4) {
    abbrevs.push(words.slice(0, 2).join(" "));
    abbrevs.push(words.slice(0, 3).join(" "));
  }
  return abbrevs;
}

const animeKeysCache = new Map();
const MAX_ANIME_KEYS_CACHE = 1500;

function getAnimeSignature(anime) {
  if (!anime) return '';
  const diskAliases = Array.isArray(anime.diskAliases)
    ? anime.diskAliases.join(',')
    : anime.diskAlias || '';
  const synonyms = Array.isArray(anime.synonyms) ? anime.synonyms.join(',') : '';
  return `${anime.malId || anime.id || ''}|${anime.title || ''}|${anime.title_english || ''}|${diskAliases}|${anime.torrentSearchTerm || ''}|${anime.torrentTitle || ''}|${anime.torrentAlias || ''}|${synonyms}`;
}

function buildAnimeSearchKeys(anime) {
  const sig = getAnimeSignature(anime);
  if (sig) {
    const cached = animeKeysCache.get(sig);
    if (cached !== undefined) return cached;
  }

  const diskAliases = Array.isArray(anime?.diskAliases)
    ? anime.diskAliases
    : anime?.diskAlias ? [anime.diskAlias] : [];

  const baseKeys = [
    anime?.torrentSearchTerm,
    anime?.torrentSearchTerm ? extractBaseTitle(anime.torrentSearchTerm) : "",
    anime?.diskAlias,
    anime?.diskAlias ? extractBaseTitle(anime.diskAlias) : "",
    anime?.title,
    anime?.title_english,
    ...(Array.isArray(anime?.synonyms) ? anime.synonyms : []),
    anime?.torrentTitle ? extractBaseTitle(anime.torrentTitle) : "",
    anime?.torrentAlias ? extractBaseTitle(anime.torrentAlias) : "",
  ];

  diskAliases.forEach((alias) => {
    if (alias) {
      baseKeys.push(alias);
      baseKeys.push(extractBaseTitle(alias));
    }
  });

  if (anime?.title) {
    baseKeys.push(...getTitleAbbreviations(anime.title));
  }
  if (anime?.title_english) {
    baseKeys.push(...getTitleAbbreviations(anime.title_english));
  }

  const result = toUniqueSearchKeys(baseKeys);

  if (sig) {
    if (animeKeysCache.size >= MAX_ANIME_KEYS_CACHE) {
      const oldest = animeKeysCache.keys().next().value;
      if (oldest !== undefined) animeKeysCache.delete(oldest);
    }
    animeKeysCache.set(sig, result);
  }

  return result;
}

const matchScoreCache = new Map();
const MAX_MATCH_SCORE_CACHE = 5000;

function getKeyMatchScore(folderKey, animeKey, lenient = false) {
  if (!folderKey || !animeKey) return 0;
  if (folderKey === animeKey) return 1;

  const cacheKey = `${folderKey}||${animeKey}||${lenient ? 1 : 0}`;
  const cached = matchScoreCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const folderTokens = tokenizeSearchKey(folderKey);
  const animeTokens = tokenizeSearchKey(animeKey);
  const hasExtraFolderTokens =
    folderTokens.length > animeTokens.length &&
    animeTokens.length > 0 &&
    animeTokens.every((token) => folderTokens.includes(token));
  const hasExtraAnimeTokens =
    animeTokens.length > folderTokens.length &&
    folderTokens.length > 0 &&
    folderTokens.every((token) => animeTokens.includes(token));

  let score = 0;
  if (hasExtraFolderTokens || hasExtraAnimeTokens) {
    score = lenient ? 0.9 : 0;
  } else {
    const shorterLength = Math.min(folderKey.length, animeKey.length);
    if (shorterLength >= 7 && (folderKey.includes(animeKey) || animeKey.includes(folderKey))) {
      score = 0.96;
    } else if (folderTokens.length === 0 || animeTokens.length === 0) {
      score = 0;
    } else {
      const sharedTokens = animeTokens.filter((token) => folderTokens.includes(token)).length;
      const overlapRatio = sharedTokens / Math.max(folderTokens.length, animeTokens.length);

      const threshold = lenient ? 0.45 : 0.75;
      const minTokens = shorterLength >= 5 ? 1 : 2;
      score = sharedTokens >= minTokens && overlapRatio >= threshold ? overlapRatio : 0;
    }
  }

  if (matchScoreCache.size >= MAX_MATCH_SCORE_CACHE) {
    const oldest = matchScoreCache.keys().next().value;
    if (oldest !== undefined) matchScoreCache.delete(oldest);
  }
  matchScoreCache.set(cacheKey, score);

  return score;
}

export function clearFileSystemCaches() {
  tokenCache.clear();
  folderKeysCache.clear();
  animeKeysCache.clear();
  matchScoreCache.clear();
  specialTypeTagsCache.clear();
  rootFileTitles.clear();
  publishedRootTitleScanId = ++rootTitleScanId;
}

export function findAnimeFolderCandidates(anime, localFiles, options = {}) {
  const folders = Object.entries(localFiles || {}).filter(([, folder]) => {
    if (folder?.isLinked || folder?.linkConflict || folder?.isAmbiguous) return false;
    if (folder?.isTracking) return false;
    if (options.onlyWithFiles && (!folder?.files || folder.files.length === 0)) return false;
    if (
      !isSeasonCompatible(folder, anime) ||
      !isSpecialTypeCompatible(folder, anime) ||
      !isSagaOrFormatCompatible(folder, anime)
    )
      return false;
    return true;
  });

  const animeKeys = buildAnimeSearchKeys(anime);
  if (animeKeys.length === 0) return [];

  const intentAt = anime?.downloadIntentAt ? new Date(anime.downloadIntentAt).getTime() : 0;
  const isRecentToIntent = (folder) => {
    if (intentAt === 0) return false;
    return (folder?.files || []).some((file) => {
      const modifiedAtMs = Number(file.modifiedAtMs || 0);
      return modifiedAtMs > 0 && modifiedAtMs >= intentAt - 30000;
    });
  };

  return folders
    .map(([folderName, folder]) => {
      const folderKeys = buildFolderSearchKeys(folder);
      const isLenient = isRecentToIntent(folder);

      let score = Math.max(
        ...folderKeys.map((folderKey) =>
          Math.max(...animeKeys.map((animeKey) => getKeyMatchScore(folderKey, animeKey, isLenient))),
        ),
      );

      if (score > 0 && isLenient) {
        score = Math.min(1.0, score + 0.4);
      }

      return score > 0 ? [folderName, folder, score] : null;
    })
    .filter(Boolean)
    .sort((first, second) => {
      if (second[2] !== first[2]) return second[2] - first[2];
      return (second[1]?.files?.length || 0) - (first[1]?.files?.length || 0);
    });
}

export async function openLibraryFolder(folderPath, basePath) {
  if (!folderPath || !basePath) {
    return { ok: false, error: i18n.t("errors.fileSystem.invalidFolderPath") };
  }

  if (!isPathWithinBase(folderPath, basePath)) {
    return { ok: false, error: i18n.t("errors.fileSystem.pathOutsideLibrary") };
  }

  try {
    await invoke("open_library_folder", { path: folderPath });
    return { ok: true };
  } catch (error) {
    console.error("[FS] Error al abrir carpeta en el explorador:", error);
    return { ok: false, error: typeof error === "string" ? error : error?.message || String(error) };
  }
}

export async function deleteFolderFromDisk(folderPath, basePath, options = {}) {
  if (!folderPath) return false;
  const toTrash = options?.toTrash ?? true;

  if (!isPathWithinBase(folderPath, basePath)) {
    console.error(`[FS] Intento de borrado fuera del basePath: ${folderPath}`);
    return {
      ok: false,
      code: "OUTSIDE_LIBRARY",
      error: i18n.t("errors.fileSystem.folderOutsideLibrary"),
    };
  }

  const normFolder = String(folderPath).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const normBase = String(basePath).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (normFolder === normBase) {
    return {
      ok: false,
      code: "CANNOT_DELETE_ROOT",
      error: i18n.t("errors.fileSystem.cannotDeleteRoot"),
    };
  }

  try {
    await invoke("secure_delete_path", { path: folderPath, recursive: true, toTrash });
    return { ok: true };
  } catch (error) {
    console.error("[FS] Error al borrar carpeta:", error);
    const message = String(error);
    const isLocked = isFileInUseMessage(message);

    return {
      ok: false,
      code: isLocked ? "FILE_IN_USE" : "DELETE_FAILED",
      error: isLocked
        ? i18n.t("errors.fileSystem.folderInUse")
        : i18n.t("errors.fileSystem.deleteFolderFailed"),
      details: message,
    };
  }
}

export async function deleteEmptyFolder(folderPath, basePath, options = {}) {
  if (!folderPath || !basePath) return { ok: false, error: i18n.t("errors.fileSystem.invalidFolderPath") };
  const toTrash = options?.toTrash ?? true;
  const allowSubtitleResiduals = options?.allowSubtitleResiduals ?? false;

  if (!isPathWithinBase(folderPath, basePath)) {
    return { ok: false, error: i18n.t("errors.fileSystem.pathOutsideLibrary") };
  }

  const normFolder = String(folderPath).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const normBase = String(basePath).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (normFolder === normBase) {
    return { ok: false, error: i18n.t("errors.fileSystem.cannotDeleteRoot") };
  }

  try {
    await invoke("secure_delete_path", { path: folderPath, recursive: false, toTrash, allowSubtitleResiduals });
    return { ok: true };
  } catch (error) {
    const message = String(error);
    if (message.includes("FOLDER_NOT_EMPTY_OTHER_FILES")) {
      return { ok: false, code: "FOLDER_HAS_OTHER_FILES", error: message };
    }
    console.info("[FS] No se borro la subcarpeta (puede contener otros archivos):", error);
    return { ok: false, error: message };
  }
}

export async function deleteVirtualFolderFiles(files, basePath, options = {}) {
  if (!files?.length || !basePath) return { deleted: 0, failed: 0, errors: [] };
  const toTrash = options?.toTrash ?? true;
  let deleted = 0;
  let failed = 0;
  const errors = [];

  for (const file of files) {
    if (options?.shouldContinue && !options.shouldContinue()) return { deleted, failed, errors, aborted: true };
    const filePath = file.path;
    if (!filePath) {
      failed++;
      errors.push({
        code: "INVALID_PATH",
        error: i18n.t("errors.fileSystem.invalidFilePath", { name: file?.name || i18n.t("common.unknown") }),
      });
      continue;
    }

    if (!isPathWithinBase(filePath, basePath)) {
      console.error(`[FS] Intento de borrado fuera del basePath: ${filePath}`);
      failed++;
      errors.push({
        code: "OUTSIDE_LIBRARY",
        error: i18n.t("errors.fileSystem.fileOutsideLibrary", { name: file.name }),
      });
      continue;
    }

    try {
      await invoke("secure_delete_path", { path: filePath, recursive: false, toTrash });
      deleted++;
    } catch (error) {
      console.error(`[FS] Error al borrar archivo: ${filePath}`, error);
      failed++;
      const message = String(error);
      const isLocked = isFileInUseMessage(message);

      errors.push({
        code: isLocked ? "FILE_IN_USE" : "DELETE_FAILED",
        error: isLocked
          ? i18n.t("errors.fileSystem.fileInUse", { name: file.name })
          : i18n.t("errors.fileSystem.deleteFileFailed", { name: file.name }),
        details: message,
      });
    }
  }

  return { deleted, failed, errors };
}

export async function selectFolder() {
  return await open({ directory: true, multiple: false, title: i18n.t("errors.fileSystem.selectFolderTitle") });
}

export async function selectPlayerExecutable() {
  const result = await open({
    directory: false,
    multiple: false,
    title: i18n.t("errors.fileSystem.selectPlayerTitle"),
    filters: [{ name: i18n.t("errors.fileSystem.windowsExecutableFilter"), extensions: ["exe"] }],
  });

  return Array.isArray(result) ? result[0] || null : result;
}

export async function launchConfiguredPlayer(executablePath, mediaPath) {
  if (!executablePath || !mediaPath) return { ok: false, error: i18n.t("errors.fileSystem.invalidPlayerConfig") };

  try {
    const result = await invoke("launch_configured_player", {
      executablePath,
      mediaPath,
    });
    return { ok: true, processId: Number(result.processId) || null, trackingId: result.trackingId };
  } catch (error) {
    console.error("[Playback] Fallo launchConfiguredPlayer:", error);
    return {
      ok: false,
      error: String(error || i18n.t("errors.fileSystem.launchPlayerFailed")),
    };
  }
}

export async function closeConfiguredPlayer(processId, mediaPath, preferredProcessNames) {
  if (!mediaPath || !preferredProcessNames?.length) {
    return { ok: false, error: i18n.t("errors.fileSystem.identifyPlayerFailed") };
  }

  try {
    await invoke("close_configured_player", {
      processId: Number(processId) || 0,
      mediaPath,
      preferredProcessNames,
    });
    return { ok: true };
  } catch (error) {
    console.error("[Playback] Fallo closeConfiguredPlayer:", error);
    return {
      ok: false,
      error: String(error || "No se pudo cerrar el reproductor configurado."),
    };
  }
}

function normalizeDetectedPlayer(result) {
  if (!result?.executablePath) return null;

  return {
    key: result.key || "other",
    executablePath: result.executablePath,
    processName: result.processName || "",
    displayName: result.displayName || "",
  };
}

export async function detectDefaultVideoPlayer() {
  try {
    const result = await invoke("detect_default_video_player");
    return normalizeDetectedPlayer(result);
  } catch (error) {
    console.error("[PlayerConfig] Error detectando reproductor predeterminado:", error);
    return null;
  }
}

export async function detectKnownPlayer(playerKey) {
  if (!playerKey) return null;

  try {
    const result = await invoke("detect_known_player", { playerKey });
    return normalizeDetectedPlayer(result);
  } catch (error) {
    console.error("[PlayerConfig] Error detectando reproductor conocido:", error);
    return null;
  }
}

export async function checkPlayerStatus(candidatePaths, preferredProcessNames) {
  if (!preferredProcessNames?.length) return { isRunning: false, activeFile: null };

  try {
    const result = await invoke("check_player_status", {
      candidatePaths: candidatePaths || [],
      preferredProcessNames,
    });

    return {
      isRunning: Boolean(result?.isRunning),
      activeFile: result?.activeFile
        ? {
            path: normalizeComparablePath(result.activeFile.path),
            processName: result.activeFile.processName || "",
          }
        : null,
    };
  } catch (error) {
    console.error("[Playback] Error en checkPlayerStatus:", error);
    // Estado indeterminado: no afirmar que el reproductor no corre. Un falso
    // "no corre" hace que el poll finalice la sesion y marque episodios vistos
    // aunque el reproductor siga abierto.
    return { isRunning: false, activeFile: null, indeterminate: true };
  }
}

function getVideosInFolder(directory) {
  const constantNumbers = detectConstantNumbers(directory.files.map((entry) => entry.name)).map(String);

  return directory.files.map((entry) => {
    const isDownloading = hasTempDownloadExtension(entry.name);
    return {
      name: entry.name,
      path: entry.path.replace(/\\/g, "/"),
      episodeNumber: extractEpisodeNumber(entry.name, constantNumbers),
      isDownloading,
      modifiedAtMs: entry.modifiedAtMs || null,
    };
  });
}

// Mantiene el inventario nativo separado de su proyección para que la
// reconciliación de metadatos reagrupe el mismo snapshot sin reescaneos.
export async function scanLibrarySnapshot(basePath, myAnimes, _settings = null, previousLocalFiles = {}) {
  if (!basePath) return { files: {}, entries: null };
  const scanId = ++rootTitleScanId;
  try {
    const entries = await invoke('scan_library_entries');
    return { entries, files: regroupLibrarySnapshot(entries, myAnimes, previousLocalFiles, scanId) };
  } catch (error) {
    console.error('[FS] Fallo en el escaner virtual:', error);
    return { entries: null, files: { __scanError: true, __errorMessage: error.message || 'Error desconocido' } };
  }
}

export async function scanLibrary(basePath, myAnimes, settings = null, previousLocalFiles = {}) {
  return (await scanLibrarySnapshot(basePath, myAnimes, settings, previousLocalFiles)).files;
}

export function regroupLibrarySnapshot(listing, myAnimes, previousLocalFiles = {}, scanId = null) {
  const animeList = Object.values(myAnimes || {}).filter(anime => anime && typeof anime === 'object' && !Array.isArray(anime) && anime.malId);
  try {
    const groups = new Map();
    const pathsByGroup = new Map();
    const addGroup = (folder) => {
      const groupId = getGroupId(folder);
      const group = { isLinked: false, isSuggested: false, malId: null, animeData: null,
        suggestedMalId: null, suggestedAnimeData: null, resolvedMalId: null, resolvedAnimeData: null,
        ...folder, groupId };
      groups.set(groupId, group);
      if (folder.isRootFile) pathsByGroup.set(groupId, new Set());
      return group;
    };
    for (const directory of listing.directories) {
      addGroup({ folderName: directory.name, physicalPath: directory.path.replace(/\\/g, '/'), isRootFile: false, files: getVideosInFolder(directory) });
    }
    const nextTitles = new Map();
    for (const entry of listing.rootFiles) {
      const isDownloading = hasTempDownloadExtension(entry.name);
      if (!isVideoFileName(entry.name) && !isDownloading) continue;
      let title = nextTitles.get(entry.name) ?? rootFileTitles.get(entry.name);
      if (title === undefined) title = extractRootFileBaseTitle(entry.name);
      nextTitles.set(entry.name, title);
      const groupId = getGroupId({ folderName: title, isRootFile: true });
      const folder = groups.get(groupId) || addGroup({ folderName: title, isRootFile: true, files: [] });
      const path = entry.path.replace(/\\/g, '/');
      const paths = pathsByGroup.get(groupId);
      const comparablePath = normalizeComparablePath(path);
      if (!paths.has(comparablePath)) {
        paths.add(comparablePath);
        folder.files.push({ name: entry.name, path, episodeNumber: extractEpisodeNumber(entry.name, []), isDownloading, modifiedAtMs: entry.modifiedAtMs || null });
      }
    }
    if (scanId > publishedRootTitleScanId) { rootFileTitles = nextTitles; publishedRootTitleScanId = scanId; }

    const aliases = buildAliasOwners(myAnimes);
    const byName = new Map();
    const previousByAnime = new Map();
    const rootAliasOwners = new Set();
    for (const folder of groups.values()) {
      const name = normalizeFolderIdentity(folder.folderName);
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push(folder);
      if (folder.isRootFile) for (const id of aliases.get(normalizeDiskAlias(folder.folderName))?.keys() || []) rootAliasOwners.add(id);
    }
    for (const [key, folder] of Object.entries(previousLocalFiles)) {
      if (!folder?.isLinked) continue;
      const id = String(folder.malId ?? folder.resolvedMalId);
      if (!previousByAnime.has(id)) previousByAnime.set(id, {});
      previousByAnime.get(id)[key] = folder;
    }
    const kindByAnime = new Map();
    const explicitOwners = new Map();
    const addOwner = (key, anime) => {
      if (!explicitOwners.has(key)) explicitOwners.set(key, []);
      if (!explicitOwners.get(key).some(owner => String(owner.malId) === String(anime.malId))) explicitOwners.get(key).push(anime);
    };
    for (const anime of animeList) {
      if (!anime.folderName || anime.autoLinkDisabled) continue;
      const previous = findFolderByIdentity(previousByAnime.get(String(anime.malId)), anime.folderName);
      const exact = (byName.get(normalizeFolderIdentity(anime.folderName)) || []);
      let kind = anime.linkedFolderKind || getFolderKind(previous?.[1]);
      if (!kind && exact.length === 1) kind = getFolderKind(exact[0]);
      if (!kind && exact.length === 0) {
        if (rootAliasOwners.has(String(anime.malId))) kind = 'root';
      }
      kindByAnime.set(String(anime.malId), kind);
      if (!kind && exact.length > 1) {
        exact.forEach(group => { group.linkConflict = true; });
      }
      if (kind) for (const key of kind === 'root' ? diskAliasKeys(anime.folderName) : [normalizeDiskAlias(anime.folderName)]) addOwner(`${kind}:${key}`, anime);
    }
    const assigned = new Map();
    const isRejected = (anime, folder) => anime.rejectedSuggestion?.groupId
      ? anime.rejectedSuggestion.groupId === folder.groupId
      : normalizeFolderIdentity(anime.rejectedSuggestion?.folderName) === normalizeFolderIdentity(folder.folderName);
    const eligible = (anime, folder) => anime.folderName && !anime.autoLinkDisabled && !isRejected(anime, folder) &&
      kindByAnime.get(String(anime.malId)) === getFolderKind(folder) &&
      (explicitOwners.get(`${getFolderKind(folder)}:${normalizeDiskAlias(anime.folderName)}`)?.length || 0) === 1;
    for (const folder of groups.values()) {
      const exact = explicitOwners.get(`${getFolderKind(folder)}:${normalizeDiskAlias(folder.folderName)}`) || [];
      if (folder.linkConflict && !exact.length) continue;
      const owners = exact.length ? exact : folder.isRootFile
        ? [...(aliases.get(normalizeDiskAlias(folder.folderName))?.values() || [])].filter(anime => eligible(anime, folder)) : [];
      if (owners.length > 1) { folder.linkConflict = true; continue; }
      if (owners.length === 1 && eligible(owners[0], folder)) { assigned.set(folder.groupId, owners[0]); folder.linkConflict = false; }
      else if (owners.length) folder.linkConflict = true;
    }
    // Puntúa a todos los candidatos antes de elegir para evitar que el orden de iteración decida conflictos.
    for (const folder of groups.values()) {
      if (!folder.isRootFile || folder.linkConflict || assigned.has(folder.groupId) || aliases.get(normalizeDiskAlias(folder.folderName))?.size) continue;
      const contenders = animeList.filter(anime => eligible(anime, folder))
        .filter(anime => {
          const candidate = findAnimeFolderCandidates(anime, { [folder.groupId]: folder }, { onlyWithFiles: true })[0];
          const at = Date.parse(anime.downloadIntentAt || '') || 0;
          return candidate && (candidate[2] >= 0.9 || (at > 0 && Date.now() - at < 24 * 60 * 60 * 1000));
        });
      if (contenders.length === 1) assigned.set(folder.groupId, contenders[0]);
      else if (contenders.length > 1) folder.linkConflict = true;
    }
    const result = {};
    const mergedPaths = new Map();
    for (const folder of groups.values()) {
      const owner = assigned.get(folder.groupId);
      if (!owner) { result[folder.groupId] = folder; continue; }
      const canonical = folder.isRootFile ? { ...folder, groupId: null, folderName: owner.folderName } : folder;
      const groupId = getGroupId(canonical);
      const target = result[groupId] || { ...canonical, groupId, files: [], isLinked: true,
        malId: owner.malId, animeData: owner, resolvedMalId: owner.malId, resolvedAnimeData: owner };
      let seen = mergedPaths.get(groupId);
      if (!seen) {
        seen = new Set(target.files.map(file => normalizeComparablePath(file.path)));
        mergedPaths.set(groupId, seen);
      }
      for (const file of folder.files) {
        const path = normalizeComparablePath(file.path);
        if (seen.has(path)) continue;
        target.files.push(file);
        seen.add(path);
      }
      result[groupId] = target;
    }
    Object.values(result).filter(folder => folder.isLinked).forEach(folder => markFolderDownloadActivity(folder, folder.animeData));
    const suggestions = new Map();
    for (const anime of animeList.filter(anime => !anime.folderName && !anime.autoLinkDisabled)) {
      const candidates = findAnimeFolderCandidates(anime, result, { onlyWithFiles: true }).filter(([, folder]) => !isRejected(anime, folder));
      if (candidates.length !== 1) continue;
      const [key] = candidates[0];
      if (!suggestions.has(key)) suggestions.set(key, []);
      suggestions.get(key).push(anime);
    }
    for (const [key, owners] of suggestions) {
      if (owners.length !== 1) { result[key].linkConflict = true; continue; }
      const anime = owners[0];
      Object.assign(result[key], { isSuggested: true, suggestedMalId: anime.malId, suggestedAnimeData: anime, resolvedMalId: anime.malId, resolvedAnimeData: anime });
    }
    const linkedIds = new Set();
    const resolvedIds = new Set();
    for (const group of Object.values(result)) {
      if (group.isLinked) linkedIds.add(String(group.malId));
      resolvedIds.add(String(group.resolvedMalId));
    }
    for (const anime of animeList) {
      const id = String(anime.malId);
      const hasGroup = linkedIds.has(id);
      if (anime.folderName && !anime.autoLinkDisabled && !hasGroup) {
        const kind = kindByAnime.get(String(anime.malId));
        const previous = findFolderByIdentity(previousByAnime.get(String(anime.malId)), anime.folderName)?.[1];
        const ambiguous = !kind && (byName.get(normalizeFolderIdentity(anime.folderName)) || []).some(group => group.linkConflict);
        result[`missing:${anime.malId}`] = { groupId: `missing:${anime.malId}`, folderName: anime.folderName,
          ...(kind ? { isRootFile: kind === 'root' } : {}), physicalPath: previous?.physicalPath,
          isLinked: true, isMissing: !ambiguous, isAmbiguous: ambiguous, files: [], malId: anime.malId, resolvedMalId: anime.malId, animeData: anime, resolvedAnimeData: anime };
        linkedIds.add(id);
        resolvedIds.add(id);
      } else if (!hasGroup && !anime.folderName && !isCompletedAnime(anime) && !resolvedIds.has(id)) {
        result[`__tracking__${anime.malId}`] = { groupId: `__tracking__${anime.malId}`, files: [], isLinked: false, isSuggested: false, isTracking: true, malId: anime.malId, resolvedMalId: anime.malId, animeData: anime, resolvedAnimeData: anime, folderName: null };
        resolvedIds.add(id);
      }
    }
    return result;
  } catch (error) {
    console.error('[FS] Fallo en el escaner virtual:', error);
    return { __scanError: true, __errorMessage: error.message || 'Error desconocido' };
  }
}

export function isEpisodeStructureCompatible(folder, anime) {
  if (anime?.folderName && folder?.folderName && anime.folderName === folder.folderName) {
    return true;
  }

  const totalEps = anime?.totalEpisodes ?? 0;
  const isMovie = anime?.type === "Movie";

  if (isMovie || totalEps === 1) {
    const maxAllowedEpisode = totalEps === 1 ? 1 : 2;
    const hasIncompatibleEpisode = (folder?.files || []).some((file) => {
      const ep = file.episodeNumber ?? extractEpisodeNumber(file.name);
      return ep != null && ep > maxAllowedEpisode;
    });
    if (hasIncompatibleEpisode) return false;
  } else if (totalEps > 1) {
    // Permite +2 episodios adicionales para OVAs o especiales
    const maxAllowedEpisode = totalEps + 2;
    const hasIncompatibleEpisode = (folder?.files || []).some((file) => {
      const ep = file.episodeNumber ?? extractEpisodeNumber(file.name);
      return ep != null && ep > maxAllowedEpisode;
    });
    if (hasIncompatibleEpisode) return false;
  }

  return true;
}

export function computeEpisodeCountPenalty(folder, anime) {
  const fileCount = folder?.files?.length || 0;
  const totalEps = anime?.totalEpisodes ?? 0;
  const isMovie = anime?.type === "Movie" || totalEps <= 1;

  if (isMovie) {
    return fileCount > 4 ? 0.1 : 1.0;
  }

  if (totalEps > 0) {
    const ratio = fileCount / totalEps;
    if (ratio > 1.5) {
      return 0.2;
    }
  }

  return 1.0;
}
