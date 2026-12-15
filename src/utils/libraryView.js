import { normalizeFolderIdentity, getFolderKind } from "./folderIdentity";
import { getPreferredAnimeTitle } from "./animeEntry";
import { calculateUserStatus } from "./animeStatus";
import { extractEpisodeNumber } from "./fileParsing";
import { findAnimeFolderCandidates } from "../services/fileSystem";

function normalizeFileCount(folder) {
  return Array.isArray(folder?.files) ? folder.files.length : 0;
}

function isRejectedSuggestion(anime, folder) {
  const rejectedFolderName = normalizeFolderIdentity(anime?.rejectedSuggestion?.folderName);
  const folderName = normalizeFolderIdentity(folder?.folderName);
  return Boolean(rejectedFolderName) && rejectedFolderName === folderName;
}

export function getBestFolderMatch(anime, localFiles, localFilesIndex = null) {
  if (!anime || anime.autoLinkDisabled || !localFiles) return null;
  const resolvedAnimeId = anime?.malId ?? anime?.mal_id ?? anime?.resolvedMalId ?? null;
  if (resolvedAnimeId === null || resolvedAnimeId === undefined || resolvedAnimeId === "") return null;

  if (localFilesIndex) {
    const indexed = localFilesIndex[String(resolvedAnimeId)];
    if (indexed && !isRejectedSuggestion(anime, indexed)) {
      return indexed;
    }
  }

  const directMatch = Object.values(localFiles || {}).find(
    (folder) =>
      String(folder?.resolvedMalId || folder?.malId || "") === String(resolvedAnimeId) &&
      !isRejectedSuggestion(anime, folder),
  );

  if (directMatch) return directMatch;

  const candidates = findAnimeFolderCandidates(anime, localFiles, { onlyWithFiles: true });
  const candidate = candidates?.find(
    ([, folder]) => normalizeFolderIdentity(anime?.rejectedSuggestion?.folderName) !== normalizeFolderIdentity(folder.folderName),
  );

  return candidate?.[1] || null;
}

export function getLinkedFolderMatch(anime, localFiles, _localFilesIndex = null) {
  if (!anime || anime.autoLinkDisabled || !anime.folderName || !localFiles) return null;
  const id = anime.malId ?? anime.mal_id ?? anime.resolvedMalId;
  if (id == null || id === "") return null;
  const targetName = normalizeFolderIdentity(anime.folderName);
  if (!targetName) return null;
  const matches = (folder) => Boolean(folder && folder.isLinked && !folder.isTracking &&
    (!anime.linkedFolderKind || getFolderKind(folder) === anime.linkedFolderKind) && normalizeFolderIdentity(folder.folderName) === targetName && String(folder.malId ?? folder.resolvedMalId ?? "") === String(id) &&
    !isRejectedSuggestion(anime, folder));
  const exact = localFiles[anime.folderName];
  if (Object.hasOwn(localFiles, anime.folderName) && matches(exact)) return exact;
  let match = null;
  for (const folder of Object.values(localFiles)) {
    if (!matches(folder)) continue;
    if (match) return null;
    match = folder;
  }
  return match;
}

export function getAvailableLinkedFolderMatch(anime, localFiles, localFilesIndex = null, options = {}) {
  if (options.libraryAvailability && options.libraryAvailability !== "available") return null;
  const folder = getLinkedFolderMatch(anime, localFiles, localFilesIndex);
  return folder && !folder.isMissing && !folder.isAmbiguous ? folder : null;
}

function getLibraryStatus(anime, folderMatch, confirmedFolder) {
  const fileCount = normalizeFileCount(folderMatch);

  if (confirmedFolder && (fileCount > 0 || confirmedFolder.isMissing)) return "LINKED";
  if (folderMatch?.isSuggested) return "SUGGESTED";
  if (confirmedFolder || !folderMatch) return "NO_FILES";
  if (folderMatch) return "UNLINKED";
  return "NO_FILES";
}

export function buildLibraryViewModel(myAnimes = {}, localFiles = {}, localFilesIndex = null, options = {}) {
  const animeEntries = Object.values(myAnimes || {})
    .map((anime) => {
      const hasPersistedLink = Boolean(!anime?.autoLinkDisabled && normalizeFolderIdentity(anime?.folderName));
      const confirmedFolder = getLinkedFolderMatch(anime, localFiles, localFilesIndex);
      const folderMatch = hasPersistedLink ? confirmedFolder : getBestFolderMatch(anime, localFiles, localFilesIndex);
      const computedStatus = calculateUserStatus(anime);
      const libraryStatus = hasPersistedLink ? "LINKED" : getLibraryStatus(anime, folderMatch, confirmedFolder);
      const fileCount = options.libraryAvailability && options.libraryAvailability !== "available" ? 0 : normalizeFileCount(folderMatch);
      const hasFiles = (!options.libraryAvailability || options.libraryAvailability === "available") &&
        !confirmedFolder?.isMissing && !confirmedFolder?.isAmbiguous && normalizeFileCount(confirmedFolder) > 0;
      const watchedEpisodes = Array.isArray(anime?.watchedEpisodes)
        ? [...new Set(anime.watchedEpisodes.filter((ep) => Number.isSafeInteger(ep) && ep >= 0))]
        : [];
      const watchedCount = watchedEpisodes.length;
      const rawTotal = Number(anime?.totalEpisodes) || Number(anime?.episodes) || 0;
      const totalEpisodes = Number.isSafeInteger(rawTotal) && rawTotal > 0 ? rawTotal : 0;
      const progressPercent = totalEpisodes > 0
        ? Math.min(100, Math.round((watchedCount / totalEpisodes) * 100))
        : 0;
      const maxWatched = watchedEpisodes.length > 0 ? Math.max(...watchedEpisodes) : 0;
      const nextEpisode = maxWatched + 1;
      const playableFiles = hasFiles
        ? confirmedFolder.files.filter((file) => file && !file.isDownloading && file.path)
        : [];
      const nextEpisodeFile =
        hasFiles && computedStatus !== "COMPLETED" && computedStatus !== "DROPPED"
          ? playableFiles.find((file) => {
              const ep = Number.isFinite(file.episodeNumber)
                ? file.episodeNumber
                : extractEpisodeNumber(file.name, [
                    anime?.title || "",
                    anime?.title_english,
                    ...(anime?.synonyms || []),
                    anime?.folderName,
                  ]);
              return ep === nextEpisode;
            }) || null
          : null;
      const canOpenFolder = Boolean(
        hasPersistedLink &&
        confirmedFolder &&
        !confirmedFolder.isMissing &&
        !confirmedFolder.isAmbiguous &&
        !confirmedFolder.isRootFile &&
        confirmedFolder.physicalPath &&
        (!options.libraryAvailability || options.libraryAvailability === "available"),
      );

      return {
        malId: anime.malId,
        anime,
        computedStatus,
        libraryStatus,
        hasFiles,
        isLinked: hasPersistedLink,
        isSuggested: Boolean(folderMatch?.isSuggested),
        isTrackingOnly: libraryStatus === "NO_FILES",
        fileCount,
        watchedCount,
        totalEpisodes,
        progressPercent,
        nextEpisode,
        nextEpisodeFile,
        candidateFiles: playableFiles,
        canOpenFolder,
        resolvedFolderName: anime.autoLinkDisabled ? null : folderMatch?.folderName || anime.folderName || null,
        folderMatch,
        isMissing: options.libraryAvailability === "available" && hasPersistedLink && (!confirmedFolder || Boolean(confirmedFolder.isMissing)),
        sortTitle: String(getPreferredAnimeTitle(anime, options.titleLanguage, "")).toLowerCase(),
      };
    })
    .sort((first, second) => first.sortTitle.localeCompare(second.sortTitle));

  const localEntries = Object.entries(localFiles || {})
    .filter(([, folder]) => {
      if (options.libraryAvailability && options.libraryAvailability !== "available") return false;
      if (!folder || folder.isTracking || folder.isLinked) return false;
      if (normalizeFileCount(folder) === 0) return false;
      return true;
    })
    .map(([name, folder]) => ({
      ...folder,
      groupId: folder.groupId || name,
      name: folder.folderName || name,
      fileCount: normalizeFileCount(folder),
    }))
    .sort((first, second) => first.name.localeCompare(second.name));

  return {
    animeEntries,
    localEntries,
  };
}
