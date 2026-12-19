import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useTranslation } from "react-i18next";
import { useStore } from "./useStore";
import { useTitleLanguage } from "./useTitleLanguage";
import { getPreferredAnimeTitle } from "../utils/animeEntry";
import { mergeAiringMetadata } from "../utils/recentEpisodes";
import { isAnimeActivelyAiring } from "../utils/airingStatus";

function isTauriRuntime() {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function buildAiringReminderPayloads({
  myAnimes = {},
  allAiringAnime = [],
  airingReminders = {},
  titleLanguage = "romaji",
  formatBody,
}) {
  if (!airingReminders || typeof airingReminders !== "object") return [];

  const airingById = new Map();
  for (const item of allAiringAnime || []) {
    const keys = [item?.malId, item?.mal_id, item?.anilistId]
      .filter((v) => v !== null && v !== undefined && v !== "")
      .map(String);
    for (const key of keys) {
      if (!airingById.has(key)) airingById.set(key, item);
    }
  }

  const payloads = [];
  for (const [rawId, reminder] of Object.entries(airingReminders)) {
    if (!reminder?.enabled) continue;
    const animeId = String(rawId);
    const stored = myAnimes?.[animeId];
    if (!stored) continue;
    if (String(stored.userStatus || "").toUpperCase() === "DROPPED") continue;

    const apiCandidate =
      airingById.get(animeId) ||
      (stored.anilistId ? airingById.get(String(stored.anilistId)) : null) ||
      null;
    const merged = apiCandidate ? mergeAiringMetadata(apiCandidate, stored) : stored;

    if (!isAnimeActivelyAiring(merged)) continue;

    const nextAiring = merged?.nextAiringEpisode;
    const episode = Number(nextAiring?.episode);
    const airingAtSec = Number(nextAiring?.airingAt);
    if (!Number.isSafeInteger(episode) || episode <= 0) continue;
    if (!Number.isFinite(airingAtSec) || airingAtSec <= 0) continue;

    const lastNotified = Number(reminder.lastNotifiedEpisode || 0);
    if (episode <= lastNotified) continue;

    const title = getPreferredAnimeTitle(merged, titleLanguage, merged.title || "");
    if (!title) continue;

    const body = typeof formatBody === "function" ? formatBody(episode) : `Episode ${episode}`;
    payloads.push({
      animeId,
      title,
      body,
      episode,
      airingAtMs: Math.round(airingAtSec * 1000),
    });
  }

  return payloads;
}

export function useAiringReminders(allAiringAnime = []) {
  const { t } = useTranslation();
  const titleLanguage = useTitleLanguage();
  const { data, loading, setSettings } = useStore();
  const airingReminders = data?.settings?.airingReminders;
  const [listenerReady, setListenerReady] = useState(() => !isTauriRuntime());

  const payloads = useMemo(
    () =>
      buildAiringReminderPayloads({
        myAnimes: data?.myAnimes,
        allAiringAnime,
        airingReminders,
        titleLanguage,
        formatBody: (ep) => t("pages.notifications.airingReminderBody", { ep }),
      }),
    [data?.myAnimes, allAiringAnime, airingReminders, titleLanguage, t],
  );

  useEffect(() => {
    if (loading || !listenerReady || !isTauriRuntime()) return;
    invoke("sync_airing_reminders", { reminders: payloads }).catch((error) => {
      console.warn("[AiringReminders] Error sincronizando recordatorios:", error);
    });
  }, [loading, listenerReady, payloads]);

  useEffect(() => {
    if (!isTauriRuntime()) return undefined;
    let disposed = false;
    let unlistenFn = null;

    listen("airing-reminder-fired", (event) => {
      if (disposed) return;
      const animeId = String(event?.payload?.animeId || "");
      const episode = Number(event?.payload?.episode);
      if (!animeId || !Number.isSafeInteger(episode) || episode <= 0) return;

      void Promise.resolve(
        setSettings((prev) => {
          const currentMap = prev?.airingReminders || {};
          const current = currentMap[animeId];
          if (!current) return prev;
          if (Number(current.lastNotifiedEpisode || 0) >= episode) return prev;
          return {
            ...prev,
            airingReminders: {
              ...currentMap,
              [animeId]: {
                ...current,
                lastNotifiedEpisode: episode,
              },
            },
          };
        }),
      ).catch((error) => {
        console.warn("[AiringReminders] Error guardando episodio notificado:", error);
      });
    })
      .then((unlisten) => {
        if (disposed) {
          unlisten();
          return;
        }
        unlistenFn = unlisten;
        setListenerReady(true);
      })
      .catch((error) => {
        console.warn("[AiringReminders] Error suscribiendo evento:", error);
        if (!disposed) {
          setListenerReady(true);
        }
      });

    return () => {
      disposed = true;
      unlistenFn?.();
    };
  }, [setSettings]);
}
