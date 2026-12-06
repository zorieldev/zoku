import { createContext, useContext, useState, useEffect, useRef, useMemo, useCallback } from "react";
import { isTauri } from "@tauri-apps/api/core";
import i18n from "../i18n";
import { getAnimeDetails, getFullSeasonAnime, getCurrentSeasonAndYear, getAniListRateLimitCooldown, isAniListRateLimited, subscribeToAniListRateLimit } from "../services/api";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useStore } from "../hooks/useStore";
import { useNetworkStatus } from "../hooks/useNetworkStatus";
import { loadSeasonalCache, persistSeasonalCache } from "../services/seasonalCache";
import { detectNewEpisodeAirDates } from "../utils/recentEpisodes";
import { detectAnimeMetadataEvents, mergeDetectedInboxEvents } from "../utils/activityEvents";
import { REMOTE_METADATA_FIELDS } from "../hooks/useAnimeMetadataSync";
import { resolveBannerImage, resolveCoverImage, syncLibraryImageCache } from "../utils/imageCache";

const CACHE_DURATION = 60 * 60 * 1000;
const SEASONAL_CACHE_DURATION = 12 * 60 * 60 * 1000; // 12 horas para persistencia de temporada
const RETRY_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutos de cooldown tras fallo

const AnimeContext = createContext(null);

function mergeAnimeDetails(current, incoming) {
  const merged = { ...current, ...incoming };
  for (const field of ['characters', 'staff']) {
    if (!Array.isArray(incoming[field]) && Array.isArray(current?.[field])) {
      merged[field] = current[field];
    }
  }
  if (!incoming.color && current?.color) merged.color = current.color;
  if (!incoming.bannerImage && current?.bannerImage) merged.bannerImage = current.bannerImage;
  if (!incoming.coverImage && current?.coverImage) merged.coverImage = current.coverImage;
  return merged;
}

export function AnimeProvider({ children }) {
  const { data: storeData, loading: storeLoading, setMyAnimes, setInboxItems, setSettings } = useStore();
  const isOnline = useNetworkStatus();
  const [rateLimitActive, setRateLimitActive] = useState(() => isAniListRateLimited());
  const [seasonalAnime, setSeasonalAnime] = useState([]);
  const [searchState, setSearchState] = useState({ query: "", page: 1, animes: [], pagination: { total: 0, current_page: 1, last_visible_page: 1, has_next_page: false }, hasSearched: false });
  const [extraAnimeById, setExtraAnimeById] = useState({});
  const [lastFetch, setLastFetch] = useState(null);
  const lastFetchRef = useRef(null);
  const lastAttemptRef = useRef(0);
  const lastSyncedSeasonalFetchRef = useRef(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const isFetching = useRef(false);
  const detailRequestsRef = useRef(new Map());
  const initialHydrationDoneRef = useRef(false);
  const migratedLegacySeasonalRef = useRef(false);
  const diskCacheLoadedRef = useRef(false);
  const historicalSeasonCache = useRef(new Map());
  const [historicalCacheVersion, setHistoricalCacheVersion] = useState(0);

  useEffect(() => {
    if (storeLoading) return;
    syncLibraryImageCache(storeData?.myAnimes);
  }, [storeLoading, storeData?.myAnimes]);

  // Hidratar lastFetch y seasonalAnime desde las settings del store en frame 0
  useEffect(() => {
    if (storeLoading || initialHydrationDoneRef.current) return;

    const cachedSeasonal = storeData?.settings?.seasonalCache;
    if (Array.isArray(cachedSeasonal?.data) && cachedSeasonal.data.length > 0) {
      setSeasonalAnime(cachedSeasonal.data);
      if (cachedSeasonal.timestamp) {
        lastFetchRef.current = cachedSeasonal.timestamp;
        setLastFetch(cachedSeasonal.timestamp);
        setLoading(false);
      }
      initialHydrationDoneRef.current = true;
      return;
    }

    const storedSeasonal = storeData?.settings?.lastSeasonalFetch;
    if (storedSeasonal) {
      lastFetchRef.current = storedSeasonal;
      setLastFetch(storedSeasonal);
      initialHydrationDoneRef.current = true;
      return;
    }

    const myAnimes = Object.values(storeData?.myAnimes || {});
    let latest = 0;
    for (const a of myAnimes) {
      const date = a.lastMetadataFetch ? new Date(a.lastMetadataFetch).getTime() : 0;
      if (date > latest) latest = date;
    }
    if (latest > 0) {
      lastFetchRef.current = latest;
      setLastFetch(latest);
    }
    initialHydrationDoneRef.current = true;
  }, [storeLoading, storeData?.settings?.seasonalCache, storeData?.settings?.lastSeasonalFetch, storeData?.myAnimes]);

  const persistAndStampSeasonal = useCallback(
    (items, timestamp) => {
      void persistSeasonalCache({
        data: items || [],
        timestamp,
      }).then((persisted) => {
        if (typeof setSettings !== "function") return;
        void setSettings((prev) => {
          const next = { ...(prev || {}), lastSeasonalFetch: timestamp };
          if (persisted) {
            delete next.seasonalCache;
          }
          return next;
        });
      });
    },
    [setSettings],
  );

  const fetchSeasonal = useCallback(async () => {
    if (isFetching.current) return;
    if (!isOnline) {
      console.info("[AnimeContext] Modo offline detectado. Omitiendo llamada a AniList.");
      setLoading(false);
      return;
    }
    isFetching.current = true;
    lastAttemptRef.current = Date.now();
    try {
      const data = await getFullSeasonAnime();
      setSeasonalAnime(data || []);
      const now = Date.now();
      lastFetchRef.current = now;
      setLastFetch(now);
      setError(null);
      persistAndStampSeasonal(data, now);
    } catch (fetchError) {
      console.error("Failed to fetch seasonal anime:", fetchError);
      const isCustomAniListError =
        Boolean(fetchError?.isAniListNotice) ||
        fetchError?.message?.includes("mantenimiento") ||
        fetchError?.message?.includes("limito");
      setError(isCustomAniListError ? fetchError.message : i18n.t("pages.errors.anilistSyncFailed"));
    } finally {
      isFetching.current = false;
      setLoading(false);
    }
  }, [isOnline, persistAndStampSeasonal]);

  const fetchSeasonAnime = useCallback(
    async (seasonParam, yearParam) => {
      const current = getCurrentSeasonAndYear();
      const season = seasonParam || current.season;
      const year = Number(yearParam) || current.year;
      const isCurrentSeason = season === current.season && year === current.year;

      const cacheKey = `${season}_${year}`;

      if (isCurrentSeason && seasonalAnime.length > 0) {
        return seasonalAnime;
      }

      const cachedHistorical = historicalSeasonCache.current.get(cacheKey);
      if (cachedHistorical && Array.isArray(cachedHistorical.data) && cachedHistorical.data.length > 0) {
        return cachedHistorical.data;
      }

      if (!isOnline) {
        if (isCurrentSeason && seasonalAnime.length > 0) {
          return seasonalAnime;
        }
        throw new Error(i18n.t("pages.errors.offlineSeason"));
      }

      const data = await getFullSeasonAnime(season, year);

      if (isCurrentSeason) {
        setSeasonalAnime(data || []);
        const now = Date.now();
        lastFetchRef.current = now;
        setLastFetch(now);
        persistAndStampSeasonal(data, now);
      } else {
        // Temporada histórica: GUARDAR ÚNICAMENTE EN MEMORIA RAM (no en zoku-data.json)
        if (historicalSeasonCache.current.size >= 15) {
          const oldestKey = historicalSeasonCache.current.keys().next().value;
          if (oldestKey) historicalSeasonCache.current.delete(oldestKey);
        }
        historicalSeasonCache.current.set(cacheKey, {
          data: data || [],
          timestamp: Date.now(),
        });
        setHistoricalCacheVersion((version) => version + 1);
      }

      return data || [];
    },
    [isOnline, seasonalAnime, persistAndStampSeasonal]
  );

  const getCachedSeasonAnime = useCallback(
    (seasonParam, yearParam) => {
      const current = getCurrentSeasonAndYear();
      const season = seasonParam || current.season;
      const year = Number(yearParam) || current.year;
      const isCurrentSeason = season === current.season && year === current.year;
      const cacheKey = `${season}_${year}`;

      if (isCurrentSeason && seasonalAnime.length > 0) {
        return seasonalAnime;
      }

      const cachedHistorical = historicalSeasonCache.current.get(cacheKey);
      if (cachedHistorical && Array.isArray(cachedHistorical.data) && cachedHistorical.data.length > 0) {
        return cachedHistorical.data;
      }

      return null;
    },
    [seasonalAnime]
  );

  const shouldRefresh = useCallback(() => {
    const now = Date.now();
    if (now - lastAttemptRef.current < RETRY_COOLDOWN_MS) {
      return false;
    }
    return !lastFetchRef.current || now - lastFetchRef.current > CACHE_DURATION;
  }, []);

  useEffect(() => {
    if (storeLoading) return;

    let mounted = true;
    let unlisten;

    const cachedSeasonal = storeData?.settings?.seasonalCache;
    const cachedTimestamp = cachedSeasonal?.timestamp || storeData?.settings?.lastSeasonalFetch || 0;
    const now = Date.now();
    const hasCachedData = Array.isArray(cachedSeasonal?.data) && cachedSeasonal.data.length > 0;
    const isCacheFresh = hasCachedData && (now - cachedTimestamp < SEASONAL_CACHE_DURATION);

    if (hasCachedData) {
      setSeasonalAnime(cachedSeasonal.data);
      lastFetchRef.current = cachedTimestamp;
      setLastFetch(cachedTimestamp);
      setLoading(false);

      if (isTauri() && !migratedLegacySeasonalRef.current) {
        migratedLegacySeasonalRef.current = true;
        void persistSeasonalCache({
          data: cachedSeasonal.data,
          timestamp: cachedTimestamp || now,
        }).then((persisted) => {
          if (!persisted) {
            migratedLegacySeasonalRef.current = false;
            return;
          }
          if (typeof setSettings === "function") {
            void setSettings((prev) => {
              if (!prev || !("seasonalCache" in prev)) return prev;
              const next = { ...prev };
              delete next.seasonalCache;
              return next;
            });
          }
        });
      }

      if (!isCacheFresh) {
        fetchSeasonal();
      }
    } else if (!diskCacheLoadedRef.current) {
      if (isTauri()) {
        void (async () => {
          const diskCache = await loadSeasonalCache();
          if (!mounted) return;
          diskCacheLoadedRef.current = true;
          const diskHasData = Array.isArray(diskCache?.data) && diskCache.data.length > 0;
          const diskTs = Number(diskCache?.timestamp || 0);
          const diskFresh = diskHasData && (Date.now() - diskTs < SEASONAL_CACHE_DURATION);
          if (diskHasData) {
            setSeasonalAnime(diskCache.data);
            lastFetchRef.current = diskTs;
            setLastFetch(diskTs);
            setLoading(false);
          }
          if (!diskFresh) {
            fetchSeasonal();
          }
        })();
      } else {
        diskCacheLoadedRef.current = true;
        fetchSeasonal();
      }
    } else if (shouldRefresh()) {
      fetchSeasonal();
    }

    getCurrentWindow()
      .listen("tauri://focus", () => {
        if (shouldRefresh()) {
          fetchSeasonal();
        }
      })
      .then((fn) => {
        if (mounted) {
          unlisten = fn;
        } else {
          fn();
        }
      });

    return () => {
      mounted = false;
      unlisten?.();
    };
  }, [storeLoading, fetchSeasonal, shouldRefresh, setSettings, storeData?.settings?.seasonalCache, storeData?.settings?.lastSeasonalFetch]);
  
  useEffect(() => {
    if (storeLoading || !seasonalAnime.length) return;
    if (lastSyncedSeasonalFetchRef.current === lastFetchRef.current) return;

    lastSyncedSeasonalFetchRef.current = lastFetchRef.current;

    const syncWithSeasonal = async () => {
      try {
        let detectedEvents = [];
        const seasonalFetchMs = Number(lastFetchRef.current) || 0;

        await setMyAnimes((prevMyAnimes, state) => {
          detectedEvents = [];
          if (!prevMyAnimes || Object.keys(prevMyAnimes).length === 0) return prevMyAnimes;

          let changed = false;
          const next = { ...prevMyAnimes };
          const nowIso = new Date().toISOString();
          const existingEventIds = new Set(
            (Array.isArray(state?.inboxItems) ? state.inboxItems : []).map((it) => it?.id).filter(Boolean),
          );

          const seasonalMap = new Map();
          for (const anime of seasonalAnime) {
            const malId = Number(anime.malId || anime.mal_id);
            if (malId) seasonalMap.set(malId, anime);
            const anilistId = Number(anime.anilistId);
            if (anilistId) seasonalMap.set(anilistId, anime);
          }

          for (const [entryKey, stored] of Object.entries(prevMyAnimes)) {
            const rawId = stored?.malId ?? stored?.mal_id ?? entryKey;
            const id = Number(rawId);
            if (!id) continue;

            const fresh = seasonalMap.get(id);
            if (!fresh) continue;

            // Evitar que una caché de temporada vieja sobrescriba metadatos más recientes
            const storedFetchMs = stored?.lastMetadataFetch ? Date.parse(stored.lastMetadataFetch) : 0;
            if (Number.isFinite(storedFetchMs) && seasonalFetchMs > 0 && storedFetchMs >= seasonalFetchMs) {
              continue;
            }

            const patch = {};
            let hasFieldChanges = false;

            for (const field of REMOTE_METADATA_FIELDS) {
              if (!(field in fresh)) continue;

              const freshVal = fresh[field] ?? null;
              const storedVal = stored[field] ?? null;

              // Guarda de no-degradación: si el store ya tiene relaciones o imágenes válidas y la temporada viene vacía, no degradar
              if (
                field === 'relations' &&
                Array.isArray(storedVal) &&
                storedVal.length > 0 &&
                (!Array.isArray(freshVal) || freshVal.length === 0)
              ) {
                continue;
              }

              if ((field === 'bannerImage' || field === 'coverImage') && !freshVal && storedVal) {
                continue;
              }

              if (JSON.stringify(freshVal) !== JSON.stringify(storedVal)) {
                patch[field] = freshVal;
                hasFieldChanges = true;
              }
            }

            if (hasFieldChanges) {
              const events = detectAnimeMetadataEvents(stored, fresh, {
                existingEventIds,
                nowIso,
                allMyAnimes: prevMyAnimes,
              });
              for (const ev of events) {
                existingEventIds.add(ev.id);
                detectedEvents.push(ev);
              }

              const mergedForCount = { ...stored, ...patch };
              const updatedAirDates = detectNewEpisodeAirDates(stored, mergedForCount);

              next[entryKey] = {
                ...stored,
                ...patch,
                episodeAirDates: updatedAirDates,
                lastMetadataFetch: nowIso,
              };
              changed = true;
            }
          }

          return changed ? next : prevMyAnimes;
        });

        if (detectedEvents.length > 0 && typeof setInboxItems === "function") {
          await setInboxItems((prev) => mergeDetectedInboxEvents(prev, detectedEvents));
        }
      } catch (error) {
        console.error("[AnimeContext] Error sincronizando myAnimes con seasonalAnime:", error);
      }
    };

    void syncWithSeasonal();
  }, [storeLoading, seasonalAnime, setMyAnimes, setInboxItems]);

  const freshAnimeById = useMemo(() => {
    const byId = new Map();
    const now = Date.now();
    // Temporada y búsqueda conservan prioridad para metadatos básicos más recientes.
    const historicalLists = [];
    if (historicalCacheVersion > 0) {
      for (const entry of historicalSeasonCache.current.values()) {
        if (entry?.data && now - (entry.timestamp || 0) < CACHE_DURATION) {
          historicalLists.push(entry.data);
        }
      }
    }
    for (const list of [seasonalAnime, searchState.animes, ...historicalLists]) {
      for (const anime of list) {
        if (!anime) continue;
        const extra = extraAnimeById[anime.malId ?? anime.mal_id];
        const merged = extra && extra !== anime ? mergeAnimeDetails(extra, anime) : anime;
        for (const id of [anime.anilistId, anime.malId, anime.mal_id]) {
          if (id != null && !byId.has(id)) byId.set(id, merged);
        }
      }
    }
    for (const [id, anime] of Object.entries(extraAnimeById)) {
      const parsed = parseInt(id, 10);
      if (!byId.has(parsed)) byId.set(parsed, anime);
    }
    return byId;
  }, [seasonalAnime, searchState.animes, extraAnimeById, historicalCacheVersion]);

  const getFreshAnimeById = useCallback(
    (id) => freshAnimeById.get(parseInt(id, 10)) || null,
    [freshAnimeById],
  );

  const getAnimeById = useCallback(
    (id) => {
      const parsed = parseInt(id, 10);
      return storeData.myAnimes[id] || storeData.myAnimes[parsed] || getFreshAnimeById(id) || null;
    },
    [getFreshAnimeById, storeData.myAnimes],
  );

  const retryFetch = useCallback(async () => {
    if (isFetching.current) return;
    setLoading(true);
    try {
      await fetchSeasonal();
    } finally {
      setLoading(false);
    }
  }, [fetchSeasonal]);

  const refreshAnimeById = useCallback(async (id, options = {}) => {
    const parsed = Number.parseInt(id, 10);
    if (!Number.isFinite(parsed)) return null;

    const requestKey = `${parsed}:${options.extended ? 'ext' : 'base'}`;
    if (!options.force && detailRequestsRef.current.has(requestKey)) {
      return detailRequestsRef.current.get(requestKey);
    }

    const request = getAnimeDetails(parsed, options)
      .then((anime) => {
        // Una consulta forzada reemplaza a la anterior de la misma clave.
        if (detailRequestsRef.current.get(requestKey) !== request) return null;
        if (anime) {
          const hasExtendedData = options.extended && Array.isArray(anime.characters) && Array.isArray(anime.staff);
          const nowIso = new Date().toISOString();
          const fresh = hasExtendedData ? { ...anime, lastExtendedFetch: nowIso } : anime;
          setExtraAnimeById((prev) => ({ ...prev, [parsed]: mergeAnimeDetails(prev[parsed], fresh) }));
          // Actualizar en seasonalAnime si existe, para que Recent refleje
          // datos frescos sin esperar al cache de 1 hora.
          setSeasonalAnime((prev) => {
            const index = prev.findIndex(
              (a) => Number(a.malId || a.mal_id) === parsed,
            );
            if (index === -1) return prev;
            const next = [...prev];
            next[index] = mergeAnimeDetails(next[index], fresh);
            return next;
          });
          setSearchState((prev) => {
            const index = prev.animes.findIndex((a) => Number(a.malId || a.mal_id) === parsed);
            if (index === -1) return prev;
            const animes = [...prev.animes];
            animes[index] = mergeAnimeDetails(animes[index], fresh);
            return { ...prev, animes };
          });

          // Si el anime ya está en la biblioteca y se trajeron datos enriquecidos,
          // persistir silenciosamente en disco
          if (hasExtendedData && setMyAnimes) {
            setMyAnimes((prev) => {
              const current = prev?.[parsed] || prev?.[String(parsed)];
              if (!current) return prev;
              const keyToUse = prev?.[parsed] !== undefined ? parsed : String(parsed);
              const nextCover = resolveCoverImage(anime);
              const nextBanner = resolveBannerImage(anime);
              return {
                ...prev,
                [keyToUse]: {
                  ...current,
                  color: anime.color || current.color,
                  ...(nextCover ? { coverImage: nextCover } : {}),
                  ...(nextBanner ? { bannerImage: nextBanner } : {}),
                  ...(anime.images ? { images: anime.images } : {}),
                  characters: anime.characters,
                  staff: anime.staff,
                  lastExtendedFetch: nowIso,
                },
              };
            });
          }
          return fresh;
        }
        return anime;
      })
      .finally(() => {
        // Solo limpiar si el mapa sigue apuntando a ESTA promesa: con force:true
        // puede haberse registrado un request mas nuevo para el mismo anime.
        if (detailRequestsRef.current.get(requestKey) === request) {
          detailRequestsRef.current.delete(requestKey);
        }
      });

    detailRequestsRef.current.set(requestKey, request);
    return request;
  }, [setMyAnimes]);

  useEffect(() => {
    if (typeof subscribeToAniListRateLimit !== "function") return;
    return subscribeToAniListRateLimit(() => {
      setRateLimitActive(isAniListRateLimited());
    });
  }, []);

  const syncStatus = useMemo(() => {
    if (!isOnline) return "offline";
    if (error || rateLimitActive) return "local";
    return "synced";
  }, [isOnline, error, rateLimitActive]);

  const value = useMemo(
    () => ({
      seasonalAnime,
      searchState,
      setSearchState,
      loading,
      error,
      lastFetch,
      isOnline,
      syncStatus,
      getAniListRateLimitCooldown,
      isAniListRateLimited,
      getAnimeById,
      getFreshAnimeById,
      refreshAnimeById,
      retryFetch,
      fetchSeasonAnime,
      getCachedSeasonAnime,
      getCurrentSeasonAndYear,
    }),
    [
      seasonalAnime,
      searchState,
      loading,
      error,
      lastFetch,
      isOnline,
      syncStatus,
      getAnimeById,
      getFreshAnimeById,
      refreshAnimeById,
      retryFetch,
      fetchSeasonAnime,
      getCachedSeasonAnime,
    ],
  );

  return <AnimeContext.Provider value={value}>{children}</AnimeContext.Provider>;
}

export function useOptionalAnime() {
  return useContext(AnimeContext);
}

export function useAnime() {
  const context = useContext(AnimeContext);
  if (!context) throw new Error("useAnime debe usarse dentro de AnimeProvider");
  return context;
}
