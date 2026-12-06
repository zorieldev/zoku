const REDUNDANT_LOCAL_FILE_FIELDS = ['animeData', 'resolvedAnimeData', 'suggestedAnimeData'];

/**
 * Omite copias incrustadas del catálogo dentro de `localFiles` al persistir `zoku-data.json`.
 * Conserva todos los IDs (`malId`, `resolvedMalId`, `suggestedMalId`) para rehidratar en RAM.
 */
export function stripLocalFilesForPersistence(localFiles) {
  if (!localFiles || typeof localFiles !== 'object' || Array.isArray(localFiles)) {
    return localFiles;
  }

  let changed = false;
  const stripped = {};

  for (const [key, folder] of Object.entries(localFiles)) {
    if (!folder || typeof folder !== 'object' || Array.isArray(folder)) {
      stripped[key] = folder;
      continue;
    }

    const hasRedundant = REDUNDANT_LOCAL_FILE_FIELDS.some((field) => field in folder);
    if (!hasRedundant) {
      stripped[key] = folder;
      continue;
    }

    changed = true;
    const copy = { ...folder };
    for (const field of REDUNDANT_LOCAL_FILE_FIELDS) {
      delete copy[field];
    }
    stripped[key] = copy;
  }

  return changed ? stripped : localFiles;
}

function lookupAnimeById(myAnimes, id) {
  if (!myAnimes || id === null || id === undefined) return null;
  const key = String(id);
  if (key in myAnimes) return myAnimes[key];
  const numeric = Number(id);
  if (Number.isFinite(numeric) && numeric in myAnimes) return myAnimes[numeric];
  return null;
}

/**
 * Rehidrata por referencia `animeData`, `resolvedAnimeData` y `suggestedAnimeData`
 * desde `myAnimes` en memoria al cargar el store, sin duplicar datos en disco.
 */
export function hydrateLocalFilesFromAnimes(localFiles, myAnimes) {
  if (!localFiles || typeof localFiles !== 'object' || Array.isArray(localFiles)) {
    return localFiles || {};
  }
  if (!myAnimes || typeof myAnimes !== 'object') {
    return localFiles;
  }

  let changed = false;
  const hydrated = {};

  for (const [key, folder] of Object.entries(localFiles)) {
    if (!folder || typeof folder !== 'object' || Array.isArray(folder)) {
      hydrated[key] = folder;
      continue;
    }

    const nextAnimeData =
      folder.animeData ?? (folder.malId != null ? lookupAnimeById(myAnimes, folder.malId) : null);
    const nextResolvedAnimeData =
      folder.resolvedAnimeData ??
      (folder.resolvedMalId != null ? lookupAnimeById(myAnimes, folder.resolvedMalId) : null);
    const nextSuggestedAnimeData =
      folder.suggestedAnimeData ??
      (folder.suggestedMalId != null ? lookupAnimeById(myAnimes, folder.suggestedMalId) : null);

    const animeDataChanged =
      nextAnimeData != null
        ? nextAnimeData !== folder.animeData
        : 'animeData' in folder && folder.animeData !== null;
    const resolvedAnimeDataChanged =
      nextResolvedAnimeData != null
        ? nextResolvedAnimeData !== folder.resolvedAnimeData
        : 'resolvedAnimeData' in folder && folder.resolvedAnimeData !== null;
    const suggestedAnimeDataChanged =
      nextSuggestedAnimeData != null
        ? nextSuggestedAnimeData !== folder.suggestedAnimeData
        : 'suggestedAnimeData' in folder && folder.suggestedAnimeData !== null;

    if (!animeDataChanged && !resolvedAnimeDataChanged && !suggestedAnimeDataChanged) {
      hydrated[key] = folder;
      continue;
    }

    changed = true;
    hydrated[key] = {
      ...folder,
      ...(nextAnimeData != null || 'animeData' in folder ? { animeData: nextAnimeData } : {}),
      ...(nextResolvedAnimeData != null || 'resolvedAnimeData' in folder
        ? { resolvedAnimeData: nextResolvedAnimeData }
        : {}),
      ...(nextSuggestedAnimeData != null || 'suggestedAnimeData' in folder
        ? { suggestedAnimeData: nextSuggestedAnimeData }
        : {}),
    };
  }

  return changed ? hydrated : localFiles;
}
