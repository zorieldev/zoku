import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import { useRecentAnimeContext } from "../../context/RecentAnimeContext";
import { useAnimeMetadataSync } from "../../hooks/useAnimeMetadataSync";
import { useTorrentAliasLearning } from "../../hooks/useTorrentAliasLearning";
import { useAiringReminders } from "../../hooks/useAiringReminders";
import { useDiscordRpc } from "../../hooks/useDiscordRpc";
import { useStore } from "../../hooks/useStore";
import { useRatings } from "../../context/RatingContext";
import { getAutostartStatus, setAutostartConfig } from "../../services/autostart";

export function GlobalSync() {
  const { i18n } = useTranslation();
  const { allAiringAnime } = useRecentAnimeContext();
  const { data, loading } = useStore();
  const { totalUnreadCount } = useRatings();
  const reconciledAutostartRef = useRef(false);
  const lastTrayBadgeRef = useRef(null);

  useAnimeMetadataSync();
  useTorrentAliasLearning(allAiringAnime);
  useAiringReminders(allAiringAnime);
  useDiscordRpc();

  useEffect(() => {
    if (loading || typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
      return;
    }
    const count = Number.isFinite(totalUnreadCount) && totalUnreadCount > 0 ? totalUnreadCount : 0;
    const language = i18n.language || "es";
    const key = `${count}:${language}`;
    if (lastTrayBadgeRef.current === key) return;
    lastTrayBadgeRef.current = key;

    void invoke("set_tray_unread_count", { count, language }).catch((error) => {
      console.warn("[Tray] No se pudo actualizar el indicador de notificaciones:", error);
    });
  }, [loading, totalUnreadCount, i18n.language]);

  useEffect(() => {
    if (import.meta.env.DEV || loading || reconciledAutostartRef.current) return;
    if (data?.settings?.startWithWindows !== true) return;
    reconciledAutostartRef.current = true;

    const desiredMinimized = data.settings.startMinimized !== false;
    void getAutostartStatus()
      .then((status) => {
        if (!status?.supported || !status.enabled || status.disabledBySystem) return null;
        if (!status.executableMatches || status.minimized !== desiredMinimized) {
          return setAutostartConfig({ enabled: true, minimized: desiredMinimized });
        }
        return null;
      })
      .catch((error) => {
        console.warn("[Autostart] No se pudo reconciliar el inicio automático:", error);
      });
  }, [loading, data?.settings?.startWithWindows, data?.settings?.startMinimized]);

  return null;
}
