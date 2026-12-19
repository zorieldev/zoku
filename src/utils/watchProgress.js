import { calculateUserStatus } from "./animeStatus";
import { getMaxAllowedEpisode, getReleasedEpisodeCount, isAnimeActivelyAiring } from "./airingStatus";
import { transitionCompletionCleanup } from "./completionCleanup";

export const DROP_UNDO_WINDOW_MS = 10 * 60 * 1000;

function resolveDropEpisode(anime) {
  const watched = Array.isArray(anime?.watchedEpisodes)
    ? anime.watchedEpisodes
        .filter((ep) => ep != null && ep !== "" && typeof ep !== "boolean")
        .map((ep) => Number(ep))
        .filter((ep) => Number.isFinite(ep) && ep >= 0)
    : [];
  if (watched.length > 0) {
    return Math.max(...watched);
  }
  const fallback = Number(anime?.lastEpisodeWatched);
  return Number.isFinite(fallback) && fallback > 0 ? fallback : null;
}

function resolveNextDropHistory(anime, newStatus, timestampIso) {
  const existing = Array.isArray(anime?.dropHistory) ? anime.dropHistory : [];
  const prevStatus = anime?.userStatus;

  if (newStatus === "DROPPED") {
    if (prevStatus === "DROPPED") return existing;
    return [...existing, { droppedAt: timestampIso, episode: resolveDropEpisode(anime) }];
  }

  if (prevStatus === "DROPPED" && newStatus !== "DROPPED") {
    const last = existing[existing.length - 1];
    const lastTs = last?.droppedAt ? new Date(last.droppedAt).getTime() : NaN;
    const nowTs = new Date(timestampIso).getTime();
    if (
      Number.isFinite(lastTs) &&
      Number.isFinite(nowTs) &&
      nowTs >= lastTs &&
      nowTs - lastTs <= DROP_UNDO_WINDOW_MS
    ) {
      return existing.slice(0, -1);
    }
    return existing;
  }

  return existing;
}

function buildWatchHistory(history, episodeNumber, markWatched, watchedAt, metadata = {}) {
  const existingList = Array.isArray(history) ? history : [];
  const filteredHistory = existingList.filter((entry) => entry.episode !== episodeNumber);

  if (!markWatched) {
    return filteredHistory;
  }

  const existingEntry = existingList.find((entry) => entry.episode === episodeNumber);
  const effectiveWatchedAt = existingEntry?.watchedAt || watchedAt;

  const nextEntry = {
    episode: episodeNumber,
    watchedAt: effectiveWatchedAt,
    source: metadata?.source || existingEntry?.source || "manual",
  };

  const dur = metadata?.durationMinutes ?? existingEntry?.durationMinutes;
  if (typeof dur === "number" && Number.isFinite(dur) && dur > 0) {
    nextEntry.durationMinutes = Math.round(dur * 10) / 10;
  }

  const isExact = metadata?.isExact ?? existingEntry?.isExact;
  if (typeof isExact === "boolean") {
    nextEntry.isExact = isExact;
  }

  return [...filteredHistory, nextEntry];
}

/**
 * Actualiza el progreso de visionado de un anime para un episodio específico.
 * Marca o desmarca el episodio como visto, actualiza watchHistory, y recalcula
 * el estado del usuario (userStatus y completedAt) según las reglas de negocio.
 * Previene marcar episodios que aún no se han emitido.
 * No re-marca episodios que ya están vistos: preserva su watchedAt original
 * para que no reaparezcan como "vistos hoy" en el historial (History POR DÍAS).
 *
 * @param {Object} anime - Objeto del anime a actualizar.
 * @param {number} episodeNumber - Número de episodio a marcar/desmarcar.
 * @param {Object} options - Opciones de la operación.
 * @param {boolean} options.markWatched - true para marcar visto, false para desmarcar.
 * @param {string} [options.watchedAt=new Date().toISOString()] - Timestamp ISO del momento.
 * @param {string} [options.source="manual"] - Origen ("player" | "manual").
 * @param {number} [options.durationMinutes] - Duración real del episodio en minutos.
 * @param {boolean} [options.isExact] - Si la duración proviene de telemetría exacta.
 * @param {boolean} [options.trackCompletion=true] - false para proyecciones sin evento de finalización.
 * @returns {Object} Nuevo objeto anime con el progreso actualizado (immutable).
 */
export function updateAnimeWatchProgress(
  anime,
  episodeNumber,
  {
    markWatched,
    watchedAt = new Date().toISOString(),
    source = "manual",
    durationMinutes,
    isExact,
    trackCompletion = true,
  } = {}
) {
  if (!anime || !Number.isFinite(episodeNumber) || episodeNumber < 0) return anime;

  if (markWatched) {
    // Guarda anti re-marcado: si el episodio ya está visto en watchedEpisodes,
    // no re-escribir su watchedAt para que no reaparezca como "visto hoy" en History.
    const isAlreadyMarkedWatched =
      Array.isArray(anime.watchedEpisodes) && anime.watchedEpisodes.includes(episodeNumber);

    if (isAlreadyMarkedWatched) {
      // Señal fáctica de retomar: re-ver un capítulo de un anime en PAUSED,
      // DROPPED o PLAN_TO_WATCH lo reactiva a WATCHING, pero SIN re-escribir
      // el watchedAt del episodio (ya estaba visto).
      if (anime.userStatus === "PAUSED" || anime.userStatus === "DROPPED" || anime.userStatus === "PLAN_TO_WATCH") {
        return { ...anime, userStatus: "WATCHING" };
      }
      return anime;
    }

    // Prevenir marcar episodios que aún no se han emitido (animes en emisión activa)
    const maxAllowed = getMaxAllowedEpisode(anime);
    if (Number.isFinite(maxAllowed) && episodeNumber > maxAllowed) {
      return anime;
    }
  }

  const nextWatchedEpisodes = markWatched
    ? [...new Set([...(anime.watchedEpisodes || []), episodeNumber])]
    : (anime.watchedEpisodes || []).filter((number) => number !== episodeNumber);

  let nextUserStatus = anime.userStatus;
  // Reactivación fáctica: Si estaba en PAUSED, DROPPED o PLAN_TO_WATCH y el usuario marca explícitamente un capítulo como visto, pasa a WATCHING
  if (
    markWatched &&
    (anime.userStatus === "PAUSED" || anime.userStatus === "DROPPED" || anime.userStatus === "PLAN_TO_WATCH")
  ) {
    nextUserStatus = "WATCHING";
  } else if (!markWatched && nextWatchedEpisodes.length === 0) {
    nextUserStatus = "PLAN_TO_WATCH";
  }

  const updated = {
    ...anime,
    watchedEpisodes: nextWatchedEpisodes,
    watchHistory: buildWatchHistory(anime.watchHistory, episodeNumber, markWatched, watchedAt, {
      source,
      durationMinutes,
      isExact,
    }),
    lastEpisodeWatched: nextWatchedEpisodes.length > 0 ? Math.max(...nextWatchedEpisodes) : 0,
    lastUpdated: watchedAt,
    userStatus: nextUserStatus,
  };

  updated.userStatus = calculateUserStatus(updated);

  if (updated.userStatus === "COMPLETED") {
    updated.completedAt = resolveCompletionTimestamp(anime, updated.watchHistory, watchedAt);
  } else if (anime.completedAt && nextWatchedEpisodes.length === 0) {
    updated.completedAt = null;
  } else {
    updated.completedAt = anime.completedAt || null;
  }

  return transitionCompletionCleanup(anime, updated, { source, trackCompletion });
}

/**
 * Resuelve la fecha de finalización de un anime garantizando que nunca sea
 * cronológicamente anterior al episodio más reciente en su historial de reproducción.
 *
 * @param {Object} anime - Objeto del anime con completedAt previo.
 * @param {Array} nextHistory - Array de entradas de watchHistory actualizadas.
 * @param {string} [defaultTimestamp=new Date().toISOString()] - Timestamp por defecto.
 * @returns {string} Timestamp ISO resuelto.
 */
export function resolveCompletionTimestamp(anime, nextHistory, defaultTimestamp = null) {
  const historyMax =
    Array.isArray(nextHistory) && nextHistory.length > 0
      ? Math.max(...nextHistory.map((h) => new Date(h.watchedAt || 0).getTime()).filter(Number.isFinite))
      : 0;
  const existingCompletedTime = anime?.completedAt ? new Date(anime.completedAt).getTime() : 0;

  // Si el completedAt existente es válido y mayor o igual al episodio más reciente, conservarlo
  if (existingCompletedTime > 0 && existingCompletedTime >= historyMax) {
    return anime.completedAt;
  }

  // Si hay episodios con fecha en el historial, la finalización es la fecha del último episodio
  if (historyMax > 0) {
    return new Date(historyMax).toISOString();
  }

  return defaultTimestamp || new Date().toISOString();
}

/**
 * Marca todos los episodios de un anime como vistos.
 * Respeta el límite de episodios emitidos para animes en emisión activa.
 * Si no se conoce el total, marca al menos 1 episodio como guarda.
 *
 * @param {Object} anime - Objeto del anime a actualizar.
 * @param {Object} [options] - Opciones de la operación.
 * @param {string} [options.watchedAt=new Date().toISOString()] - Timestamp ISO del momento.
 * @param {string} [options.source="manual"] - Origen del ciclo de finalización.
 * @param {boolean} [options.trackCompletion=true] - false para proyecciones sin evento.
 * @returns {Object} Nuevo objeto anime con todos los episodios marcados.
 */
export function markAllAnimeEpisodesWatched(
  anime,
  { watchedAt = new Date().toISOString(), source = "manual", trackCompletion = true } = {}
) {
  if (!anime) return anime;

  const declaredTotal = Number(anime.totalEpisodes || anime.episodes || 0);
  const releasedCount = getReleasedEpisodeCount(anime);
  const scheduleMax = Array.isArray(anime.airingSchedule) && anime.airingSchedule.length > 0
    ? Math.max(0, ...anime.airingSchedule.map((entry) => Number(entry.episode || entry.ep || 0)).filter(Number.isFinite))
    : 0;

  const countToMark = Math.max(
    declaredTotal,
    releasedCount,
    scheduleMax,
    anime.lastEpisodeWatched || 0,
    (Array.isArray(anime.watchedEpisodes) ? anime.watchedEpisodes.length : 0),
    1,
  );

  // Capped: para animes en emisión, no marcar episodios que aún no se emitieron
  const maxAllowed = getMaxAllowedEpisode(anime);
  const effectiveCount = Number.isFinite(maxAllowed) ? Math.min(countToMark, maxAllowed) : countToMark;

  const allEpisodes = Array.from({ length: effectiveCount }, (_, i) => i + 1);

  const existingHistory = Array.isArray(anime.watchHistory) ? anime.watchHistory : [];
  const nextHistory = [...existingHistory];

  allEpisodes.forEach((ep) => {
    if (!nextHistory.some((h) => h.episode === ep)) {
      nextHistory.push({ episode: ep, watchedAt, source: "manual" });
    }
  });

  nextHistory.sort((a, b) => new Date(a.watchedAt).getTime() - new Date(b.watchedAt).getTime());

  const updated = {
    ...anime,
    watchedEpisodes: allEpisodes,
    watchHistory: nextHistory,
    lastEpisodeWatched: effectiveCount,
    lastUpdated: watchedAt,
  };

  // Calcular el status real en lugar de hardcodear COMPLETED.
  // Para animes finished con todos los episodios vistos → COMPLETED.
  // Para animes en emisión → WATCHING (porque aún no ha terminado).
  updated.userStatus = calculateUserStatus(updated);
  updated.completedAt =
    updated.userStatus === "COMPLETED"
      ? resolveCompletionTimestamp(anime, nextHistory, watchedAt)
      : anime.completedAt || null;

  return transitionCompletionCleanup(anime, updated, { source, trackCompletion });
}

/**
 * Desmarca todos los episodios de un anime como vistos.
 * Resetea watchHistory, lastEpisodeWatched y establece el estado a PLAN_TO_WATCH.
 *
 * @param {Object} anime - Objeto del anime a actualizar.
 * @param {Object} [options] - Opciones de la operación.
 * @param {string} [options.source="manual"] - Origen del ciclo de finalización.
 * @param {boolean} [options.trackCompletion=true] - false para proyecciones sin evento.
 * @returns {Object} Nuevo objeto anime sin episodios marcados.
 */
export function unmarkAllAnimeEpisodesWatched(
  anime,
  { source = "manual", trackCompletion = true } = {}
) {
  if (!anime) return anime;

  return transitionCompletionCleanup(anime, {
    ...anime,
    watchedEpisodes: [],
    watchHistory: [],
    dropHistory: [],
    lastEpisodeWatched: 0,
    startedAt: null,
    completedAt: null,
    lastUpdated: new Date().toISOString(),
    userStatus: "PLAN_TO_WATCH",
  }, { source, trackCompletion });
}

/**
 * Establece el estado de usuario de un anime (WATCHING, COMPLETED, etc.).
 * Si el nuevo estado es COMPLETED, delega en markAllAnimeEpisodesWatched.
 *
 * @param {Object} anime - Objeto del anime a actualizar.
 * @param {string} newStatus - Nuevo estado (WATCHING, COMPLETED, PAUSED, DROPPED, PLAN_TO_WATCH).
 * @param {Object} [options] - Opciones de la operación.
 * @param {string} [options.watchedAt=new Date().toISOString()] - Timestamp ISO del momento.
 * @param {string} [options.source="manual"] - Origen del ciclo de finalización.
 * @param {boolean} [options.trackCompletion=true] - false para proyecciones sin evento.
 * @returns {Object} Nuevo objeto anime con el estado actualizado.
 */
export function setAnimeUserStatus(
  anime,
  newStatus,
  { watchedAt = new Date().toISOString(), source = "manual", trackCompletion = true } = {}
) {
  if (!anime || !newStatus) return anime;

  if (newStatus === "COMPLETED" && isAnimeActivelyAiring(anime)) {
    return anime;
  }

  const nextDropHistory = resolveNextDropHistory(anime, newStatus, watchedAt);

  if (newStatus === "COMPLETED") {
    const marked = markAllAnimeEpisodesWatched(anime, { watchedAt, source, trackCompletion: false });
    const nextCompletedAt = resolveCompletionTimestamp(anime, marked.watchHistory, watchedAt);

    return transitionCompletionCleanup(anime, {
      ...marked,
      userStatus: "COMPLETED",
      completedAt: nextCompletedAt,
      dropHistory: nextDropHistory,
      lastUpdated: new Date().toISOString(),
    }, { source, trackCompletion });
  }

  return transitionCompletionCleanup(anime, {
    ...anime,
    userStatus: newStatus,
    dropHistory: nextDropHistory,
    lastUpdated: new Date().toISOString(),
  }, { source, trackCompletion });
}
