import { invoke } from '@tauri-apps/api/core';
import { getPreferredAnimeTitle } from '../utils/animeEntry';

function isTauriRuntime() {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function formatEpisodeLabel(epNumber) {
  const num = Number(epNumber);
  return Number.isFinite(num) && num >= 0 ? String(num) : null;
}

function resolveCoverUrl(anime) {
  const candidates = [
    anime?.coverImage,
    anime?.images?.jpg?.large_image_url,
    anime?.images?.jpg?.image_url,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed.startsWith('https://')) {
        return trimmed;
      }
    }
  }
  return null;
}

function resolveTimestamps({ liveTelemetry, isPaused, fallbackStartedAtMs }) {
  if (isPaused) {
    return { startTimestampSec: null, endTimestampSec: null };
  }

  if (
    liveTelemetry?.isLive &&
    liveTelemetry.state === 'Playing' &&
    Number.isFinite(liveTelemetry.positionMs) &&
    liveTelemetry.positionMs >= 0 &&
    Number.isFinite(liveTelemetry.durationMs) &&
    liveTelemetry.durationMs > 0 &&
    Number.isFinite(liveTelemetry.updatedAt) &&
    liveTelemetry.updatedAt > 0
  ) {
    const rate =
      Number.isFinite(liveTelemetry.playbackRate) && liveTelemetry.playbackRate > 0
        ? liveTelemetry.playbackRate
        : 1;
    const startTimestampSec = Math.round(
      (liveTelemetry.updatedAt - liveTelemetry.positionMs / rate) / 1000,
    );
    const remainingMs = Math.max(0, liveTelemetry.durationMs - liveTelemetry.positionMs);
    const rawEndSec = Math.round((liveTelemetry.updatedAt + remainingMs / rate) / 1000);
    return {
      startTimestampSec: startTimestampSec > 0 ? startTimestampSec : null,
      endTimestampSec:
        startTimestampSec > 0 && rawEndSec > startTimestampSec ? rawEndSec : null,
    };
  }

  if (Number.isFinite(fallbackStartedAtMs) && fallbackStartedAtMs > 0) {
    return {
      startTimestampSec: Math.floor(fallbackStartedAtMs / 1000),
      endTimestampSec: null,
    };
  }

  return { startTimestampSec: null, endTimestampSec: null };
}

export function buildDiscordRpcPayload({
  enabled,
  privacyMode = false,
  playingEp,
  telemetry = null,
  anime = null,
  titleLanguage = 'romaji',
  t,
  fallbackStartedAtMs = null,
}) {
  if (!enabled || !playingEp || playingEp.status === 'finished') {
    return {
      enabled: Boolean(enabled),
      activity: null,
    };
  }

  const translate = typeof t === 'function' ? t : (key) => key;
  const liveTelemetry = telemetry?.liveTelemetry || null;
  const liveState = liveTelemetry?.state;
  if (liveState === 'Stopped' || liveState === 'Ended') {
    return {
      enabled: true,
      activity: null,
    };
  }
  const isPaused = liveState === 'Paused';

  if (privacyMode) {
    return {
      enabled: true,
      activity: {
        details: translate('discordRpc.privacyDetails'),
        state: isPaused
          ? translate('discordRpc.privacyPaused')
          : translate('discordRpc.privacyState'),
        largeImageUrl: null,
        largeText: 'Zoku',
        smallText: null,
        startTimestampSec: null,
        endTimestampSec: null,
      },
    };
  }

  const epLabel = formatEpisodeLabel(playingEp.epNumber);
  const { startTimestampSec, endTimestampSec } = resolveTimestamps({
    liveTelemetry,
    isPaused,
    fallbackStartedAtMs,
  });

  if (playingEp.isLocal) {
    const baseState = epLabel
      ? translate('discordRpc.episodeOnly', { ep: epLabel })
      : translate('discordRpc.localState');
    const state = isPaused
      ? translate('discordRpc.statePaused', { state: baseState })
      : baseState;

    return {
      enabled: true,
      activity: {
        details: translate('discordRpc.localTitle'),
        state,
        largeImageUrl: null,
        largeText: 'Zoku',
        smallText: null,
        startTimestampSec,
        endTimestampSec,
      },
    };
  }

  const title =
    getPreferredAnimeTitle(anime, titleLanguage, anime?.title) ||
    translate('discordRpc.localTitle');
  const rawTotal = Number(anime?.totalEpisodes) || Number(anime?.episodes);
  const totalEps = Number.isSafeInteger(rawTotal) && rawTotal > 0 ? rawTotal : null;

  let baseState;
  if (epLabel && totalEps) {
    baseState = translate('discordRpc.episodeOfTotal', { ep: epLabel, total: totalEps });
  } else if (epLabel) {
    baseState = translate('discordRpc.episodeOnly', { ep: epLabel });
  } else {
    baseState = translate('discordRpc.localState');
  }

  const state = isPaused
    ? translate('discordRpc.statePaused', { state: baseState })
    : baseState;

  return {
    enabled: true,
    activity: {
      details: title,
      state,
      largeImageUrl: resolveCoverUrl(anime),
      largeText: title,
      smallText: null,
      startTimestampSec,
      endTimestampSec,
    },
  };
}

export async function syncDiscordRpc(payload) {
  if (!isTauriRuntime()) return;
  await invoke('sync_discord_rpc', { payload });
}
