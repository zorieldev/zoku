import { invoke } from '@tauri-apps/api/core';

function hasTauriRuntime() {
  return typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);
}

/**
 * Servicio dedicado para persistir `seasonalCache` fuera de `zoku-data.json`
 * (`seasonal-cache.json` atómico en AppData).
 */
export async function loadSeasonalCache() {
  if (!hasTauriRuntime()) return null;
  try {
    const cache = await invoke('load_seasonal_cache');
    if (cache && typeof cache === 'object' && Array.isArray(cache.data)) {
      return cache;
    }
    return null;
  } catch (error) {
    console.warn('[SeasonalCache] No se pudo cargar caché estacional:', error);
    return null;
  }
}

export async function persistSeasonalCache(cache) {
  if (!hasTauriRuntime()) return false;
  if (!cache || typeof cache !== 'object' || !Array.isArray(cache.data)) return false;
  try {
    await invoke('persist_seasonal_cache', { cache });
    return true;
  } catch (error) {
    console.warn('[SeasonalCache] No se pudo guardar caché estacional:', error);
    return false;
  }
}

export async function clearSeasonalCache() {
  if (!hasTauriRuntime()) return false;
  try {
    await invoke('clear_seasonal_cache');
    return true;
  } catch (error) {
    console.warn('[SeasonalCache] No se pudo limpiar caché estacional:', error);
    return false;
  }
}
