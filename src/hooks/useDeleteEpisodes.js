import { useState, useCallback, useEffect, useRef } from "react";
import i18n from "../i18n";
import { deleteVirtualFolderFiles, deleteEmptyFolder } from "../services/fileSystem";
import { calculateUserStatus } from "../utils/animeStatus";
import { normalizeTrackedPath, getRemainingTrackedFiles, getRemainingAnimeFiles } from "../utils/deletionFiles";
import { isVideoFileName } from "../utils/fileParsing";

export { normalizeTrackedPath, getRemainingTrackedFiles } from "../utils/deletionFiles";

function getFullyDeletedEpisodeNumbers(deletableEpisodeEntries, episodeNumbers, remainingTargetedFiles) {
  const remainingPaths = new Set(remainingTargetedFiles.map((file) => normalizeTrackedPath(file.path)).filter(Boolean));

  return episodeNumbers.filter((epNum) => {
    const files = deletableEpisodeEntries.find((entry) => entry.epNum === epNum)?.files || [];
    return files.length > 0 && files.every((file) => !remainingPaths.has(normalizeTrackedPath(file.path)));
  });
}

const alwaysAvailable = () => true;

const STATUS_LABELS = new Set(['WATCHING', 'PLAN_TO_WATCH', 'PAUSED']);

export function useDeleteEpisodes({
  folderPath,
  deletableEpisodeEntries,
  animeFilesDataFiles,
  anime = null,
  animeId = null,
  linkedFolder = null,
  deleteToTrash = true,
  onUnlinkFolder = null,
  performSync,
  showInfoModal,
  showToast,
  setConfirmModal,
  setSelectedDeleteEpisodes,
  closeDeleteSelectionMode,
  isLibraryAvailable = alwaysAvailable,
  scopeKey = null,
  onAllEpisodesDeleted = null,
}) {
  const [isDeletingFiles, setIsDeletingFiles] = useState(false);
  const lockRef = useRef(false);
  const mountedRef = useRef(true);
  const requestRef = useRef(0);
  const scopeRef = useRef({ key: scopeKey, revision: 0 });
  if (scopeRef.current.key !== scopeKey) scopeRef.current = { key: scopeKey, revision: scopeRef.current.revision + 1 };
  const latestRef = useRef(null);
  const modalScopeRef = useRef(scopeKey);
  latestRef.current = { folderPath, deletableEpisodeEntries, deleteToTrash, isLibraryAvailable };
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  useEffect(() => {
    if (modalScopeRef.current === scopeKey) return;
    modalScopeRef.current = scopeKey;
    const request = requestRef.current;
    setConfirmModal((current) => current?._deleteRequest === request ? null : current);
  }, [scopeKey, setConfirmModal]);

  const requestDeleteEpisodes = useCallback((episodeNumbers, options = {}) => {
    if (!folderPath) {
      showInfoModal(i18n.t('pages.deleteEpisodes.libraryUnavailableTitle'), i18n.t('pages.deleteEpisodes.libraryUnavailableMessage'));
      return;
    }
    const normalizedEpisodes = [...new Set((episodeNumbers || []).filter(Number.isFinite))].sort((a, b) => a - b);
    const allowedPaths = Array.isArray(options.filePaths) && options.filePaths.length > 0
      ? new Set(options.filePaths.map(normalizeTrackedPath).filter(Boolean))
      : null;
    const matchedEpisodesSet = new Set();
    const selectFiles = (entries) => {
      const seen = new Set();
      return (entries || []).filter((entry) => options.mode === 'all' || normalizedEpisodes.includes(entry.epNum))
        .flatMap((entry) =>
          (entry.files || []).filter((file) => {
            const path = normalizeTrackedPath(file.path);
            if (!path || !isVideoFileName(file.path) || file.isDownloading || seen.has(path)) return false;
            if (allowedPaths && !allowedPaths.has(path)) return false;
            seen.add(path);
            matchedEpisodesSet.add(entry.epNum);
            return true;
          }),
        );
    };
    const filesToDelete = selectFiles(deletableEpisodeEntries).map((file) => ({ ...file }));
    if (!filesToDelete.length) {
      showInfoModal(i18n.t('pages.deleteEpisodes.noFilesTitle'), i18n.t('pages.deleteEpisodes.noFilesMessage'));
      return;
    }
    const targetEpisodes =
      matchedEpisodesSet.size > 0
        ? [...matchedEpisodesSet].filter(Number.isFinite).sort((a, b) => a - b)
        : normalizedEpisodes;
    const signature = (files) => files.map((file) => normalizeTrackedPath(file.path)).sort().join('\n');
    const fileSignature = signature(filesToDelete);
    const scope = { key: scopeKey, revision: scopeRef.current.revision, request: ++requestRef.current };
    let unlinkAllowed = false;
    const expectedUnlinkedKey = (() => {
      try { const parts = JSON.parse(scope.key); if (!Array.isArray(parts) || parts.length !== 5) return null; parts[4] = ''; return JSON.stringify(parts); } catch { return null; }
    })();
    const isCurrent = () => mountedRef.current && requestRef.current === scope.request &&
      ((scopeRef.current.key === scope.key && scopeRef.current.revision === scope.revision) ||
       (unlinkAllowed && expectedUnlinkedKey && scopeRef.current.key === expectedUnlinkedKey && scopeRef.current.revision === scope.revision + 1)) &&
      latestRef.current.isLibraryAvailable(folderPath);
    const hasSubfolder = Boolean(linkedFolder?.physicalPath && !linkedFolder?.isRootFile);
    const isAllMode = options.mode === 'all';
    const isSingleCopyMode = Boolean(allowedPaths && allowedPaths.size === 1 && targetEpisodes.length === 1);
    const calculatedStatus = anime ? calculateUserStatus(anime) : null;
    const activeStatusLabel = calculatedStatus && !['COMPLETED', 'DROPPED'].includes(calculatedStatus)
      ? (STATUS_LABELS.has(calculatedStatus) ? i18n.t(`pages.animeDetails.sidebar.statuses.${calculatedStatus}`) : i18n.t('pages.deleteEpisodes.inProgressFallback'))
      : null;
    const count = filesToDelete.length;
    const verb = count === 1
      ? i18n.t(deleteToTrash ? 'pages.deleteEpisodes.trashSingle' : 'pages.deleteEpisodes.permSingle')
      : i18n.t(deleteToTrash ? 'pages.deleteEpisodes.trashPlural' : 'pages.deleteEpisodes.permPlural');
    setConfirmModal({
      _deleteRequest: scope.request,
      title: isAllMode
        ? i18n.t('pages.deleteEpisodes.titleAll')
        : isSingleCopyMode
          ? i18n.t('pages.deleteEpisodes.titleSingleCopy', { ep: targetEpisodes[0] })
          : targetEpisodes.length === 1
            ? i18n.t('pages.deleteEpisodes.titleSingle', { ep: targetEpisodes[0] })
            : i18n.t('pages.deleteEpisodes.titlePlural', { count: targetEpisodes.length }),
      warningBanner: activeStatusLabel ? i18n.t('pages.deleteEpisodes.inProgressWarning', { status: activeStatusLabel }) : null,
      kicker: i18n.t(deleteToTrash ? 'pages.deleteEpisodes.kickerTrash' : 'pages.deleteEpisodes.kickerPerm'),
      message: i18n.t('pages.deleteEpisodes.message', {
        verb,
        count,
        fileWord: i18n.t('pages.deleteEpisodes.file', { count }),
        subfolderSuffix: isAllMode && hasSubfolder ? i18n.t('pages.deleteEpisodes.subfolderSuffix') : '',
      }),
      files: filesToDelete.map((file) => file.name || file.path), variant: 'danger',
      dangerNote: deleteToTrash ? false : i18n.t('pages.deleteEpisodes.dangerNote'),
      safeNote: null,
      confirmLabel: i18n.t(isAllMode ? 'pages.deleteEpisodes.confirmAllBtn' : 'pages.deleteEpisodes.confirmBtn'),
      loadingLabel: i18n.t(deleteToTrash ? 'pages.deleteEpisodes.loadingTrash' : 'pages.deleteEpisodes.loadingPerm'),
      onCancel: () => {
        if (!lockRef.current && mountedRef.current && requestRef.current === scope.request) {
          setConfirmModal((current) => current?._deleteRequest === scope.request ? null : current);
        }
      },
      onConfirm: async () => {
        if (lockRef.current) return;
        if (!isCurrent()) {
          if (mountedRef.current && scopeRef.current.key === scope.key && scopeRef.current.revision === scope.revision && requestRef.current === scope.request) {
            setConfirmModal(null); showToast(i18n.t('pages.completionCleanup.libraryUnavailable'), 'warn');
          }
          return;
        }
        if (latestRef.current.folderPath !== folderPath || latestRef.current.deleteToTrash !== deleteToTrash ||
            signature(selectFiles(latestRef.current.deletableEpisodeEntries)) !== fileSignature) {
          setConfirmModal(null); showToast(i18n.t('pages.deleteEpisodes.filesChangedWarn'), 'warn'); return;
        }
        lockRef.current = true;
        setIsDeletingFiles(true);
        try {
          const result = await deleteVirtualFolderFiles(filesToDelete, folderPath, { toTrash: deleteToTrash, shouldContinue: isCurrent });
          if (!isCurrent()) return;
          if (result.aborted) { setConfirmModal(null); showToast(i18n.t('pages.deleteEpisodes.abortedWarn'), 'warn'); return; }
          let unlinked = false;
          let nextMyAnimes = null;
          const nextLocalFiles = await performSync();
          if (!isCurrent()) return;
          if (nextLocalFiles == null) { setConfirmModal(null); showInfoModal(i18n.t('pages.deleteEpisodes.verifyTitle'), i18n.t('pages.deleteEpisodes.rescanFail')); return; }
          const remaining = getRemainingTrackedFiles(nextLocalFiles, filesToDelete);
          if (remaining.length || result.failed > 0) {
            const removed = getFullyDeletedEpisodeNumbers(deletableEpisodeEntries, normalizedEpisodes, remaining);
            if (result.deleted > 0 && removed.length) setSelectedDeleteEpisodes((prev) => prev.filter((ep) => !removed.includes(ep)));
            setConfirmModal(null);
            const names = remaining.map((file) => file.name || file.path).join('\n- ');
            showInfoModal(
              i18n.t(result.deleted ? 'pages.deleteEpisodes.partialTitle' : 'pages.deleteEpisodes.deleteFailTitle'),
              result.errors?.[0]?.error || (names ? i18n.t('pages.deleteEpisodes.partialList', { names }) : i18n.t('pages.deleteEpisodes.partialGeneric')),
            );
            return;
          }
          let remainingAnimeFiles = getRemainingAnimeFiles(nextLocalFiles, animeFilesDataFiles, linkedFolder, anime);
          if (!remainingAnimeFiles.length && onUnlinkFolder) {
            try { unlinkAllowed = true; nextMyAnimes = await onUnlinkFolder(); } catch {
              if (isCurrent()) { setConfirmModal(null); showInfoModal(i18n.t('pages.deleteEpisodes.unlinkSaveTitle'), i18n.t('pages.deleteEpisodes.unlinkSaveMsg')); }
              return;
            }
            if (!isCurrent()) return;
            if (!nextMyAnimes) { setConfirmModal(null); showInfoModal(i18n.t('pages.deleteEpisodes.unlinkSaveTitle'), i18n.t('pages.deleteEpisodes.unlinkSaveMsg')); return; }
            unlinked = true;
            const rescan = await performSync(nextMyAnimes);
            if (!isCurrent()) return;
            if (rescan == null || getRemainingTrackedFiles(rescan, filesToDelete).length) { setConfirmModal(null); showInfoModal(i18n.t('pages.deleteEpisodes.verifyTitle'), i18n.t('pages.deleteEpisodes.unlinkVerifyMsg')); return; }
            remainingAnimeFiles = getRemainingAnimeFiles(rescan, animeFilesDataFiles, linkedFolder, anime);
          }
          let emptyFolderCleanupResult = null;
          if (!remainingAnimeFiles.length && hasSubfolder && unlinked) {
            emptyFolderCleanupResult = await deleteEmptyFolder(linkedFolder.physicalPath, folderPath, {
              toTrash: deleteToTrash,
              allowSubtitleResiduals: true,
            });
            if (!isCurrent()) return;
          }
          if (isAllMode && onAllEpisodesDeleted && !remainingAnimeFiles.some((file) => isVideoFileName(file.path) || file.isDownloading)) {
            const saved = await onAllEpisodesDeleted({ animeId: String(animeId ?? anime?.malId ?? anime?.mal_id ?? ''), completionId: anime?.completionCleanup?.id, folderPath });
            if (!isCurrent()) return;
            if (saved === false) { setConfirmModal(null); return; }
          }
          setConfirmModal(null);
          setSelectedDeleteEpisodes((prev) => prev.filter((ep) => !normalizedEpisodes.includes(ep)));
          if (!remainingAnimeFiles.length) {
            closeDeleteSelectionMode();
            if (emptyFolderCleanupResult?.code === 'FOLDER_HAS_OTHER_FILES') {
              showToast(i18n.t('pages.deleteEpisodes.folderKeptOtherFiles'), 'warn');
            } else {
              showToast(i18n.t('pages.deleteEpisodes.noRemainingFiles'), 'info');
            }
          }
          else showToast(i18n.t(deleteToTrash ? 'pages.deleteEpisodes.movedTrashToast' : 'pages.deleteEpisodes.deletedDiskToast', { count: result.deleted }), 'success');
        } catch {
          if (isCurrent()) { setConfirmModal(null); showInfoModal(i18n.t('pages.deleteEpisodes.deleteFailTitle'), i18n.t('pages.deleteEpisodes.deleteFailMsg')); }
        } finally {
          lockRef.current = false;
          if (mountedRef.current) setIsDeletingFiles(false);
        }
      },
    });
  }, [anime, animeId, animeFilesDataFiles, closeDeleteSelectionMode, deleteToTrash, folderPath, deletableEpisodeEntries, linkedFolder, onUnlinkFolder, onAllEpisodesDeleted, performSync, scopeKey, setConfirmModal, setSelectedDeleteEpisodes, showInfoModal, showToast]);

  return { requestDeleteEpisodes, isDeletingFiles };
}
