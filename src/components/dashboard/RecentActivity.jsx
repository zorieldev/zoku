import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import i18n from "../../i18n";
import { ORPHAN_ANIME_ID } from "../../constants";
import { useStore } from "../../hooks/useStore";
import { useRecentActivity } from "../../context/StoreContext";
import { usePlayback } from "../../hooks/usePlayback";
import { useLibrary } from "../../context/LibraryContext";
import { formatActivityTimestamp } from "../../utils/dateFormat";
import { getAvailableLinkedFolderMatch } from "../../utils/libraryView";
import { getPreferredAnimeTitle } from "../../utils/animeEntry";
import { useTitleLanguage } from "../../hooks/useTitleLanguage";
import { getActivityRelativePath, isRecentActivityFileReady, normalizeActivityRoot } from "../../utils/recentActivity";
import Pagination from "../ui/Pagination";
import Tooltip from "../ui/Tooltip";
import { FileTextIcon, FolderIcon, ListIcon, PlayIcon } from "../icons";
import styles from "./RecentActivity.module.css";
import dashboardStyles from "../../pages/Dashboard.module.css";

const PAGE_SIZE = 6;
const MAX_VISIBLE_ENTRIES = 12;

function formatGroupedEpisodes(entries) {
  const nums = entries.map((item) => item.episodeNumber).filter((n) => Number.isFinite(n));
  if (nums.length === entries.length) {
    const unique = [...new Set(nums)].sort((a, b) => a - b);
    const min = unique[0];
    const max = unique[unique.length - 1];
    if (min === max) return i18n.t("pages.recentActivity.epSingleCount", { ep: min, count: entries.length });
    if (unique.length === max - min + 1) return i18n.t("pages.recentActivity.epRange", { min, max });
    return i18n.t("pages.recentActivity.epRangeEps", { min, max, count: unique.length, defaultValue: `Episodio ${min} al ${max} (${unique.length} eps)` });
  }
  return i18n.t("pages.recentActivity.newFilesCount", { count: entries.length, defaultValue: `${entries.length} archivos nuevos` });
}

function Poster({ src, isFolder = false }) {
  const [failed, setFailed] = useState(false);
  const FallbackIcon = isFolder ? FolderIcon : FileTextIcon;
  return <div className={`${dashboardStyles.scheduleThumb} ${styles.poster}`}>{src && !failed ? <img src={src} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setFailed(true)} /> : <FallbackIcon size={18} />}</div>;
}

export default function RecentActivity() {
  const { t } = useTranslation();
  const titleLanguage = useTitleLanguage();
  const store = useStore();
  const { data = {}, retryActivity, recoverActivity } = store;
  const recentActivity = useRecentActivity() ?? store.recentActivity;
  const { playEpisode } = usePlayback();
  const { libraryAvailability, syncing } = useLibrary();
  const [, setClockTick] = useState(0);
  const [page, setPage] = useState(1);
  const [launching, setLaunching] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [localError, setLocalError] = useState("");
  const mounted = useRef(false);
  const launchRef = useRef(false);
  const actionRef = useRef(false);
  const descriptionPrefix = useId();
  const root = normalizeActivityRoot(data.folderPath);
  useEffect(() => {
    const timer = setInterval(() => setClockTick((tick) => tick + 1), 60000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const index = useMemo(() => {
    const result = new Map();
    const confirmed = new Map();
    const entries = Object.entries(data.localFiles || {});
    const groups = new Map();
    for (const item of entries) {
      const folderId = item[1]?.malId ?? item[1]?.resolvedMalId;
      if (folderId == null) continue;
      const id = String(folderId);
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(item);
    }
    for (const [id, group] of groups) {
      const anime = data.myAnimes?.[id];
      if (anime) confirmed.set(id, getAvailableLinkedFolderMatch(anime, Object.fromEntries(group)));
    }
    for (const [key, folder] of entries) {
      const folderId = folder?.malId ?? folder?.resolvedMalId;
      const animeId = folderId != null && confirmed.get(String(folderId)) === folder ? folderId : null;
      const files = Array.isArray(folder?.files) ? folder.files : [];
      for (const file of files) {
        const path = getActivityRelativePath(root, file?.path);
        if (path) result.set(path, { file, folder, key, animeId });
      }
    }
    return result;
  }, [root, data.localFiles, data.myAnimes]);

  const rows = useMemo(() => {
    const sorted = (recentActivity?.document?.available || [])
      .filter((entry) => {
        if (normalizeActivityRoot(entry.rootKey) !== root) return false;
        if (libraryAvailability === "available" && !syncing) {
          return index.has(String(entry.relativePath).replace(/\\/g, "/").toLowerCase());
        }
        return true;
      })
      .slice()
      .sort((a, b) => (b.at - a.at) || a.relativePath.localeCompare(b.relativePath));

    const grouped = [];
    const byAnime = new Map();
    const byLocal = new Map();

    for (const entry of sorted) {
      const normalizedPath = String(entry.relativePath).replace(/\\/g, "/").toLowerCase();
      const item = index.get(normalizedPath);
      const fallbackAnimeId = entry.animeId != null && data.myAnimes?.[entry.animeId] ? entry.animeId : null;
      const animeId = item?.animeId ?? fallbackAnimeId;
      const episodeNumber = Number.isFinite(item?.file?.episodeNumber)
        ? item.file.episodeNumber
        : (Number.isFinite(entry.episodeNumber) ? entry.episodeNumber : null);
      const resolved = { entry, item, episodeNumber };

      if (animeId != null) {
        const key = String(animeId);
        const existing = byAnime.get(key);
        if (existing) {
          existing.entries.push(resolved);
          continue;
        }
        const groupRow = { key: `anime:${key}`, animeId, at: entry.at, entries: [resolved] };
        byAnime.set(key, groupRow);
        grouped.push(groupRow);
      } else if (item?.folder) {
        const localGroupId = item.folder.groupId || item.key;
        const localFolderName = item.folder.folderName || item.key;
        const key = `local:${localGroupId}`;
        const existing = byLocal.get(key);
        if (existing) {
          existing.entries.push(resolved);
          continue;
        }
        const groupRow = {
          key,
          animeId: null,
          localFolder: item.folder,
          localKey: item.key,
          localFolderName,
          localGroupId,
          dirName: null,
          at: entry.at,
          entries: [resolved],
        };
        byLocal.set(key, groupRow);
        grouped.push(groupRow);
      } else {
        const rawSlashPath = String(entry.relativePath).replace(/\\/g, "/");
        const slashIdx = normalizedPath.lastIndexOf("/");
        if (slashIdx > 0) {
          const dirKey = `dir:${normalizedPath.slice(0, slashIdx)}`;
          const existing = byLocal.get(dirKey);
          if (existing) {
            existing.entries.push(resolved);
            continue;
          }
          const rawDirPart = rawSlashPath.slice(0, rawSlashPath.lastIndexOf("/"));
          const dirName = rawDirPart.split("/").pop() || rawDirPart;
          const groupRow = {
            key: dirKey,
            animeId: null,
            localFolder: null,
            localKey: null,
            localFolderName: null,
            localGroupId: null,
            dirName,
            at: entry.at,
            entries: [resolved],
          };
          byLocal.set(dirKey, groupRow);
          grouped.push(groupRow);
        } else {
          grouped.push({
            key: entry.relativePath,
            animeId: null,
            localFolder: null,
            localKey: null,
            localFolderName: null,
            localGroupId: null,
            dirName: null,
            at: entry.at,
            entries: [resolved],
          });
        }
      }
    }

    return grouped.slice(0, MAX_VISIBLE_ENTRIES);
  }, [recentActivity?.document?.available, root, libraryAvailability, syncing, index, data.myAnimes]);

  if (!root || !recentActivity) return null;
  const { document, error, pending, busy } = recentActivity;
  if (!error && !pending && !localError && rows.length === 0) return null;

  const loading = !document && !error;
  const totalItems = rows.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const startIndex = (currentPage - 1) * PAGE_SIZE;

  async function runAction(operation) {
    if (actionRef.current) return;
    actionRef.current = true;
    setActionBusy(true);
    setLocalError("");
    try { await operation(); } catch { if (mounted.current) setLocalError(t("pages.recentActivity.updateError")); }
    finally { actionRef.current = false; if (mounted.current) setActionBusy(false); }
  }

  async function launch(item, animeId, episodeNumber) {
    if (launchRef.current) return;
    launchRef.current = true;
    setLaunching(true);
    try {
      const linked = animeId != null && Number.isFinite(episodeNumber);
      await playEpisode({ animeId: linked ? animeId : null, episodeNumber: Number.isFinite(episodeNumber) ? episodeNumber : null,
        filePath: item.file.path, candidateFiles: item.folder.files || [],
        ...(!linked ? { isLocal: true, localFolderName: item.folder.folderName || item.key, localGroupId: item.folder.groupId || item.key } : {}) });
    } catch { if (mounted.current) setLocalError(t("pages.recentActivity.openError")); }
    finally { launchRef.current = false; if (mounted.current) setLaunching(false); }
  }

  const now = new Date();

  function renderRow(row, rowIndex) {
    const isGroup = row.entries.length > 1;
    const primary = row.entries[0];
    const { entry, item, episodeNumber } = primary;
    const animeId = row.animeId;
    const anime = animeId != null ? data.myAnimes[animeId] : null;
    const name = anime
      ? getPreferredAnimeTitle(anime, titleLanguage, anime.titleEnglish || "")
      : "";
    const displayName = name || (isGroup ? (row.localFolderName || row.dirName) : null) || entry.fileName;
    const subtitle = isGroup
      ? formatGroupedEpisodes(row.entries)
      : (Number.isFinite(episodeNumber) ? t("pages.recentActivity.episodeN", { ep: episodeNumber }) : t("pages.recentActivity.localFile"));
    const title = isGroup
      ? `${displayName} · ${subtitle}`
      : (name && Number.isFinite(episodeNumber) ? `${name} · ${t("pages.recentActivity.episodeN", { ep: episodeNumber })}` : entry.fileName);
    const poster = anime?.images?.jpg?.image_url || anime?.coverImage;
    const ready = libraryAvailability === "available" && !syncing && isRecentActivityFileReady(item?.file, item?.folder);
    const status = item?.file?.isDownloading ? t("pages.recentActivity.downloading") : t("pages.recentActivity.unavailable");
    const rawDate = typeof row.at === "string" && /^\d{10,}$/.test(row.at.trim()) ? Number(row.at) : row.at;
    const date = rawDate == null ? null : new Date(rawDate);
    const validDate = date && Number.isFinite(date.getTime());
    const descriptionId = !isGroup && name && name !== entry.fileName ? `${descriptionPrefix}-available-${rowIndex}` : undefined;
    const animeHref = animeId != null ? `/anime/${encodeURIComponent(String(animeId))}` : null;
    const localHref = !animeHref && row.localFolderName
      ? `/anime/${ORPHAN_ANIME_ID}?folder=${encodeURIComponent(row.localFolderName)}${row.localGroupId ? `&groupId=${encodeURIComponent(row.localGroupId)}` : ""}`
      : null;
    const cardHref = animeHref || localHref;
    const isFolderVisual = !poster && (isGroup || Boolean(row.localFolder && !row.localFolder.isRootFile) || Boolean(row.dirName));
    const body = <>
      <Poster key={poster || (isFolderVisual ? "folder" : "fallback")} src={poster} isFolder={isFolderVisual} />
      <div className={dashboardStyles.scheduleInfo}>
        <span className={`${dashboardStyles.scheduleAnimeTitle} ${styles.title}`}>{displayName}</span>
        <span className={dashboardStyles.scheduleSubmeta}>{subtitle}</span>
      </div>
    </>;
    return <li className={`${dashboardStyles.scheduleRow} ${styles.row}`} key={row.key}>
      {cardHref ? (
        <Link
          className={styles.cardBody}
          to={cardHref}
          draggable={false}
          aria-label={animeHref ? t("pages.recentActivity.openDetailsAria", { name: displayName }) : t("pages.recentActivity.openFolderAria", { title: displayName })}
          aria-describedby={descriptionId}
        >
          {body}
        </Link>
      ) : (
        <div className={styles.cardBody}>{body}</div>
      )}
      {descriptionId && <span id={descriptionId} hidden>{entry.fileName}</span>}
      <div className={styles.rail}>
        <div className={styles.dateSlot}>
          <time className={styles.date} dateTime={validDate ? date.toISOString() : undefined}>{formatActivityTimestamp(row.at, now)}</time>
        </div>
        <div className={styles.actions}>
          {isGroup && animeHref ? (
            <Tooltip content={t("pages.recentActivity.viewEpisodesTooltip")}>
              <Link className={`${styles.iconButton} ${styles.navigate}`} to={animeHref} draggable={false} aria-label={t("pages.recentActivity.viewEpisodesAria", { title })}>
                <ListIcon size={15} />
              </Link>
            </Tooltip>
          ) : isGroup && localHref ? (
            <Tooltip content={t("pages.recentActivity.openFolderTooltip")}>
              <Link className={`${styles.iconButton} ${styles.navigate}`} to={localHref} draggable={false} aria-label={t("pages.recentActivity.openFolderAria", { title })}>
                <FolderIcon size={15} />
              </Link>
            </Tooltip>
          ) : !isGroup && ready ? (
            <Tooltip content={t("pages.recentActivity.playTooltip")}>
              <button type="button" className={`${styles.iconButton} ${styles.play}`} disabled={!ready || launching} onClick={() => launch(item, animeId, episodeNumber)} aria-label={t("pages.recentActivity.playAria", { title })}>
                <PlayIcon size={15} />
              </button>
            </Tooltip>
          ) : (
            <span className={styles.unavailableBadge}>{status}</span>
          )}
        </div>
      </div>
    </li>;
  }

  return <section className={dashboardStyles.sectionBlock} aria-labelledby="activity-heading" aria-busy={loading || undefined}>
    <header className={dashboardStyles.sectionHeader} data-tone="cyan">
      <div className={dashboardStyles.sectionTitleRow}>
        <span className={dashboardStyles.sectionWing} aria-hidden="true">[</span>
        <h2 id="activity-heading" className={`${dashboardStyles.sectionTitle} ${styles.heading}`}>{t("pages.recentActivity.heading")}</h2>
        <span className={dashboardStyles.sectionWing} aria-hidden="true">]</span>
      </div>
    </header>
    <div className={styles.body}>
    {error && <div className={styles.error} role="alert"><span>{t("pages.recentActivity.loadSaveError")}</span>
      <button className={styles.button} type="button" disabled={Boolean(busy || actionBusy)} onClick={() => runAction(retryActivity)}>{t("pages.recentActivity.retry")}</button>
      {error.code === "corrupt" && <button className={styles.button} type="button" disabled={Boolean(busy || actionBusy)} onClick={() => runAction(recoverActivity)}>{t("pages.recentActivity.resetActivity")}</button>}</div>}
    {pending && <p className={styles.notice}>{t("pages.recentActivity.pendingNotice")}</p>}
    {localError && <p className={styles.error} role="alert">{localError}</p>}
    {document && libraryAvailability === "unavailable" && <p className={styles.notice}>{t("pages.recentActivity.libraryUnavailableNotice")}</p>}
    {rows.length > 0 && <>
      <ul className={styles.list}>
        {rows.slice(startIndex, startIndex + PAGE_SIZE).map((entry, idx) => renderRow(entry, startIndex + idx))}
      </ul>
      <Pagination
        currentPage={currentPage}
        totalPages={totalPages}
        totalItems={rows.length}
        pageSize={PAGE_SIZE}
        onPageChange={setPage}
        itemLabel={t("pages.recentActivity.paginationItem")}
        ariaLabel={t("pages.recentActivity.paginationAria")}
        compact
      />
    </>}
    </div>
  </section>;
}
