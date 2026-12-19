import { useCallback, useEffect, useRef } from 'react';
import { getAnimeDetailsBatch } from '../services/api';
import {
  cleanupExpiredEvents,
  createAutoCompletedEvent,
  detectAnimeMetadataEvents,
  mergeDetectedInboxEvents,
} from '../utils/activityEvents';
import { isAiringMetadataStale, isAnimeActivelyAiring, getAnimeTotalEpisodes } from '../utils/airingStatus';
import { detectNewEpisodeAirDates } from '../utils/recentEpisodes';
import { hasWatchedAllEpisodes } from '../utils/animeStatus';
import { transitionCompletionCleanup } from '../utils/completionCleanup';
import { useStore } from './useStore';
import { normalizeStoredAnimeKeys, resolveAnimeMalId } from '../utils/animeEntry';
import { replaceCachedImageUrl } from '../utils/imageCache';

const AIRING_METADATA_REFRESH_MS = 60 * 60 * 1000;
const INACTIVE_METADATA_REFRESH_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_TIMEOUT_MS = 2147483647;

export const REMOTE_METADATA_FIELDS = [
  'mal_id',
  'malId',
  'confirmedMalId',
  'anilistId',
  'title',
  'title_english',
  'title_romaji',
  'title_native',
  'synonyms',
  'images',
  'coverImage',
  'bannerImage',
  'synopsis',
  'score',
  'rank',
  'popularity',
  'rating',
  'type',
  'format',
  'status',
  'episodes',
  'totalEpisodes',
  'episodeList',
  'duration',
  'genres',
  'demographics',
  'studios',
  'source',
  'airedDate',
  'startDate',
  'aired',
  'members',
  'favorites',
  'isAdult',
  'year',
  'season',
  'nextAiringEpisode',
  'airingSchedule',
  'endDate',
  'relations',
];

function normalizeAnimeSyncId(rawId) {
  if (typeof rawId !== 'number' && typeof rawId !== 'string') return null;
  if (typeof rawId === 'string' && !/^\d+$/.test(rawId.trim())) return null;
  const id = Number(rawId);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function getAnimeSyncId(entryKey, anime) {
  const explicitId = normalizeAnimeSyncId(resolveAnimeMalId(anime));
  return explicitId ?? normalizeAnimeSyncId(entryKey);
}

function getConfirmedMalId(anime) {
  return normalizeAnimeSyncId(resolveAnimeMalId(anime));
}

function getLastFetchAgeMs(anime, nowMs) {
  const lastFetchAt = anime?.lastMetadataFetch ? new Date(anime.lastMetadataFetch).getTime() : 0;
  return Number.isFinite(lastFetchAt) && lastFetchAt > 0 ? nowMs - lastFetchAt : Infinity;
}

function hasImportantMetadataMissing(anime) {
  const hasCover = Boolean(
    anime?.coverImage || anime?.images?.jpg?.large_image_url || anime?.images?.jpg?.small_image_url,
  );
  const hasSynopsis = Boolean(anime?.synopsis && anime.synopsis !== 'No description available.');
  const hasStudios = Array.isArray(anime?.studios) && anime.studios.length > 0;
  const hasRank = anime?.rank !== null && anime?.rank !== undefined;
  const hasTotalEpisodes =
    Number.isFinite(Number(anime?.totalEpisodes)) && Number(anime.totalEpisodes) > 0;

  return !hasCover || !hasSynopsis || !hasStudios || !hasRank || !hasTotalEpisodes;
}

export function shouldRefreshAnimeMetadata(anime, nowMs = Date.now()) {
  if (!anime) return false;

  const ageMs = getLastFetchAgeMs(anime, nowMs);

  if (isAiringMetadataStale(anime, nowMs)) {
    return true;
  }

  if (isAnimeActivelyAiring(anime, nowMs)) {
    return (
      ageMs === Infinity ||
      ageMs >= AIRING_METADATA_REFRESH_MS
    );
  }

  const rawStatus = String(anime?.status || "").toLowerCase().trim();
  const isFinished = rawStatus.includes("finished") || rawStatus.includes("finalizado");
  const isNotYet = rawStatus.includes("not yet") || rawStatus.includes("proximamente");

  // Si la serie no ha sido confirmada como finalizada ni es un estreno futuro,
  // mantener ventana de refresco activo (1h) para confirmar el cierre oficial de la emisión
  if (!isFinished && !isNotYet) {
    return ageMs === Infinity || ageMs >= AIRING_METADATA_REFRESH_MS;
  }

  return (
    ageMs === Infinity ||
    ageMs >= INACTIVE_METADATA_REFRESH_MS ||
    (hasImportantMetadataMissing(anime) && ageMs >= AIRING_METADATA_REFRESH_MS)
  );
}

export function selectAnimeMetadataSyncCandidates(myAnimes, nowMs = Date.now()) {
  const candidates = [];
  const seenIds = new Set();

  for (const [entryKey, anime] of Object.entries(myAnimes || {})) {
    const id = getAnimeSyncId(entryKey, anime);
    if (!id || seenIds.has(id) || !shouldRefreshAnimeMetadata(anime, nowMs)) continue;

    seenIds.add(id);
    candidates.push({ id, entryKey });
  }

  return candidates;
}

function buildFreshAnimeMap(freshAnimeList) {
  const map = new Map();

  for (const anime of freshAnimeList || []) {
    const id = getAnimeSyncId(null, anime);
    if (id) map.set(id, anime);
  }

  return map;
}

function deepValuesEqual(left, right) {
  const a = left ?? null;
  const b = right ?? null;
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  let definedA = 0;
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i];
    if (a[key] === undefined) continue;
    definedA += 1;
    if (!Object.prototype.hasOwnProperty.call(b, key) || b[key] === undefined) return false;
    if (!deepValuesEqual(a[key], b[key])) return false;
  }
  let definedB = 0;
  for (let i = 0; i < keysB.length; i += 1) {
    if (b[keysB[i]] !== undefined) definedB += 1;
  }
  return definedA === definedB;
}

export function mergeFreshAnimeMetadata(
  prevMyAnimes,
  candidates,
  freshAnimeList,
  nowIso = new Date().toISOString(),
  onAutoComplete = null,
) {
  const freshById = buildFreshAnimeMap(freshAnimeList);
  const nowMs = new Date(nowIso).getTime();
  let changed = false;
  const next = { ...prevMyAnimes };

  for (const { id, entryKey } of candidates) {
    const stored = next[entryKey];
    if (!stored) continue;

    const fresh = freshById.get(id);
    if (!fresh) {
      if (!stored.lastMetadataFetch) {
        next[entryKey] = {
          ...stored,
          lastMetadataFetch: nowIso,
        };
        changed = true;
      }
      continue;
    }

    const patch = {};

    for (const field of REMOTE_METADATA_FIELDS) {
      if (!(field in fresh)) continue;

      const freshValue = fresh[field] ?? null;
      const storedValue = stored[field] ?? null;

      // Preservar la lista enriquecida con miniaturas si el batch remoto trae la genérica sin miniaturas
      if (
        field === 'episodeList' &&
        Array.isArray(storedValue) &&
        storedValue[0]?.thumbnail &&
        Array.isArray(freshValue) &&
        !freshValue[0]?.thumbnail
      ) {
        continue;
      }

      if ((field === 'bannerImage' || field === 'coverImage') && !freshValue && storedValue) {
        continue;
      }

      if (!deepValuesEqual(freshValue, storedValue)) {
        patch[field] = freshValue;
        if (field === 'bannerImage' || field === 'coverImage') {
          replaceCachedImageUrl(storedValue, freshValue, { persistent: true });
        }
      }
    }

    // Detectar episodios nuevos y registrar sus fechas reales
    const mergedForCount = { ...stored, ...patch };
    const updatedAirDates = detectNewEpisodeAirDates(stored, mergedForCount, nowMs);

    // Auto-completado si la serie concluyó su emisión y se cubrió realmente la
    // totalidad de episodios. La intención pendiente solo puede cerrar cuando el
    // total aún es desconocido: nunca permite saltar episodios requeridos.
    const isNowFinished = !isAnimeActivelyAiring(mergedForCount);
    const effectiveTotal = getAnimeTotalEpisodes(mergedForCount);
    const hasWatchedAll = hasWatchedAllEpisodes(stored, effectiveTotal);
    const pendingIntentApplies = Boolean(stored?.pendingCompletionIntent) && effectiveTotal <= 0;
    const isNotDropped = String(stored?.userStatus || '').toUpperCase() !== 'DROPPED';
    const shouldAutoComplete = isNotDropped && isNowFinished && (pendingIntentApplies || hasWatchedAll);

    if (shouldAutoComplete && stored?.userStatus !== 'COMPLETED') {
      patch.userStatus = 'COMPLETED';
      patch.completedAt = stored?.completedAt || nowIso;
      patch.pendingCompletionIntent = false;

      if (typeof onAutoComplete === 'function') {
        onAutoComplete({
          animeId: String(getConfirmedMalId(stored) ?? entryKey),
          title: fresh.title || stored.title || 'Serie',
          totalEpisodes: effectiveTotal,
          coverImage:
            fresh.coverImage ||
            fresh.images?.jpg?.large_image_url ||
            stored.coverImage ||
            stored.images?.jpg?.large_image_url ||
            '',
        });
      }
    }

    if (stored.relationsBaseline === false || 'relations' in patch) {
      patch.relationsBaseline = true;
    }

    next[entryKey] = transitionCompletionCleanup(stored, {
      ...stored,
      ...patch,
      episodeAirDates: updatedAirDates,
      lastMetadataFetch: nowIso,
    }, { source: 'metadata' });
    changed = true;
  }

  return normalizeStoredAnimeKeys(changed ? next : prevMyAnimes);
}

export function useAnimeMetadataSync() {
  const { data, setMyAnimes, setInboxItems } = useStore();
  const myAnimesRef = useRef(data.myAnimes);
  const dataRef = useRef(data);
  const syncInFlightRef = useRef(false);

  useEffect(() => {
    myAnimesRef.current = data.myAnimes;
    dataRef.current = data;
  }, [data]);

  const runSync = useCallback(async () => {
    if (syncInFlightRef.current) return;

    const candidates = selectAnimeMetadataSyncCandidates(myAnimesRef.current);
    if (candidates.length === 0) return;

    syncInFlightRef.current = true;
    try {
      const freshAnimeList = await getAnimeDetailsBatch(
        candidates.map((candidate) => candidate.id),
      );
      if (!freshAnimeList?.length) return;

      const nowIso = new Date().toISOString();
      const preMergeMyAnimes = myAnimesRef.current;

      // Detectar novedades de inteligencia de biblioteca (episodios confirmados, relaciones, estreno, atrasos)
      const freshById = buildFreshAnimeMap(freshAnimeList);
      const existingInbox = Array.isArray(dataRef.current?.inboxItems)
        ? dataRef.current.inboxItems
        : [];
      const existingEventIds = new Set(existingInbox.map((it) => it.id));
      const detectedEvents = [];

      for (const { id, entryKey } of candidates) {
        const stored = preMergeMyAnimes?.[entryKey];
        const fresh = freshById.get(id);
        if (stored && fresh) {
          const events = detectAnimeMetadataEvents(stored, fresh, {
            existingEventIds,
            nowIso,
            allMyAnimes: preMergeMyAnimes,
          });
          for (const ev of events) {
            existingEventIds.add(ev.id);
            detectedEvents.push(ev);
          }
        }
      }

      let completedEvents = [];
      await setMyAnimes((prev) => {
        completedEvents = [];
        const onAutoComplete = (event) => {
          completedEvents.push(
            createAutoCompletedEvent({
              animeId: event.animeId,
              title: event.title,
              totalEpisodes: event.totalEpisodes,
              coverImage: event.coverImage,
              nowIso,
            }),
          );
        };
        const merged = mergeFreshAnimeMetadata(
          prev,
          candidates,
          freshAnimeList,
          nowIso,
          onAutoComplete,
        );
        if (merged === prev) {
          completedEvents = [];
        }
        return merged;
      });

      const allNewEvents = [...completedEvents, ...detectedEvents];

      if (setInboxItems) {
        if (allNewEvents.length > 0) {
          await setInboxItems((prev) => mergeDetectedInboxEvents(prev, allNewEvents));
        } else if (cleanupExpiredEvents(existingInbox).length !== existingInbox.length) {
          await setInboxItems((prev) => cleanupExpiredEvents(Array.isArray(prev) ? prev : []));
        }
      }
    } catch (error) {
      console.error('[useAnimeMetadataSync] Error syncing anime metadata:', error);
    } finally {
      syncInFlightRef.current = false;
    }
  }, [setMyAnimes, setInboxItems]);

  useEffect(() => {
    // En producción diferimos el sync inicial 5 segundos para permitir que AnimeContext
    // sincronice los animes de temporada en memoria antes de evaluar candidatos.
    // En entorno de tests corre de inmediato para no romper ni ralentizar las pruebas unitarias.
    const isTestEnv =
      import.meta.env?.MODE === 'test' || Boolean(globalThis.process?.env?.NODE_ENV === 'test');
    const initialDelay = isTestEnv ? 0 : 5000;

    const initialTimer = setTimeout(() => {
      void runSync();
    }, initialDelay);

    const periodicTimer = setInterval(
      () => {
        void runSync();
      },
      4 * 60 * 60 * 1000,
    );

    return () => {
      clearTimeout(initialTimer);
      clearInterval(periodicTimer);
    };
  }, [runSync]);

  // Programar re-sync automático cuando el airingAt más cercano pasa.
  // Esto asegura que nextAiringEpisode se actualice sin esperar a que
  // el usuario navegue a AnimeDetails.
  useEffect(() => {
    const nowMs = Date.now();
    let nearestAiringAtMs = null;

    for (const anime of Object.values(data.myAnimes || {})) {
      const airingAtMs = Number(anime?.nextAiringEpisode?.airingAt || 0) * 1000;
      if (!Number.isFinite(airingAtMs) || airingAtMs <= 0 || airingAtMs <= nowMs) continue;
      if (!nearestAiringAtMs || airingAtMs < nearestAiringAtMs) {
        nearestAiringAtMs = airingAtMs;
      }
    }

    if (!nearestAiringAtMs) return;

    // Buffer de 60 segundos después de la emisión para dar tiempo a AniList
    const delay = nearestAiringAtMs - nowMs + 60000;
    if (delay <= 0) {
      void runSync();
      return;
    }

    const timerId = setTimeout(
      () => {
        void runSync();
      },
      Math.min(delay, MAX_TIMEOUT_MS),
    );

    return () => clearTimeout(timerId);
  }, [data.myAnimes, runSync]);
}
