import { invoke } from "@tauri-apps/api/core";
import i18n from "../i18n";

export function formatNyaaError(error) {
  const message = typeof error === "string" ? error : error?.message || "";
  if (message.includes("NYAA_BLOCKED_OR_HTML")) {
    return i18n.t("pages.torrents.nyaaBlockedError");
  }
  if (message.includes("NYAA_INVALID_RSS")) {
    return i18n.t("pages.torrents.nyaaInvalidRssError");
  }
  return message || i18n.t("pages.torrents.nyaaError");
}

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const cache = new Map();
const inFlight = new Map();

function buildKey({ fansub = "", query = "", category = "" }) {
  return `${fansub}::${query}::${category}`.toLowerCase();
}

export function getCachedNyaaFeed({ fansub = "", query = "", category = "", ttlMs = DEFAULT_TTL_MS }) {
  const key = buildKey({ fansub, query, category });
  const entry = cache.get(key);
  if (!entry) return null;

  if (Date.now() - entry.timestamp > ttlMs) {
    cache.delete(key);
    return null;
  }

  return entry;
}

export function clearNyaaCache(fansub = null) {
  if (!fansub) {
    cache.clear();
    return;
  }
  const prefix = `${fansub.toLowerCase()}::`;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) {
      cache.delete(key);
    }
  }
}

export async function fetchNyaaFeed({ fansub = "", query = "", category = "1_2", force = false, ttlMs = DEFAULT_TTL_MS }) {
  const key = buildKey({ fansub, query, category });

  if (!force) {
    const cached = getCachedNyaaFeed({ fansub, query, category, ttlMs });
    if (cached) return cached;
    if (inFlight.has(key)) return inFlight.get(key);
  }

  const request = invoke("fetch_nyaa", { query, fansub, category })
    .then((result) => {
      const entry = {
        data: result || [],
        timestamp: Date.now(),
      };
      cache.set(key, entry);
      return entry;
    })
    .finally(() => {
      // Solo limpiar si el mapa sigue apuntando a ESTA promesa: con force:true
      // puede haberse registrado un request mas nuevo para la misma key.
      if (inFlight.get(key) === request) {
        inFlight.delete(key);
      }
    });

  inFlight.set(key, request);
  return request;
}
