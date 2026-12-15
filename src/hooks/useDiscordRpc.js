import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from './useStore';
import { useTitleLanguage } from './useTitleLanguage';
import {
  useOptionalPlaybackContext,
  usePlaybackTelemetry,
} from '../context/PlaybackContext';
import { buildDiscordRpcPayload, syncDiscordRpc } from '../services/discordRpc';

const TIMESTAMP_DRIFT_TOLERANCE_SEC = 3;
const SEEK_DEBOUNCE_MS = 4000;

function getStructuralSignature(payload) {
  const act = payload.activity;
  if (!payload.enabled || !act) {
    return `${Boolean(payload.enabled)}|none`;
  }
  return JSON.stringify([
    true,
    act.details,
    act.state,
    act.largeImageUrl || null,
    act.largeText || null,
    act.smallText || null,
    act.startTimestampSec !== null,
    act.endTimestampSec !== null,
  ]);
}

function hasTimestampShift(previousActivity, nextActivity) {
  if (!previousActivity || !nextActivity) return false;
  const prevStart = previousActivity.startTimestampSec ?? 0;
  const nextStart = nextActivity.startTimestampSec ?? 0;
  const prevEnd = previousActivity.endTimestampSec ?? 0;
  const nextEnd = nextActivity.endTimestampSec ?? 0;
  return (
    Math.abs(nextStart - prevStart) > TIMESTAMP_DRIFT_TOLERANCE_SEC ||
    Math.abs(nextEnd - prevEnd) > TIMESTAMP_DRIFT_TOLERANCE_SEC
  );
}

export function useDiscordRpc() {
  const { t } = useTranslation();
  const titleLanguage = useTitleLanguage();
  const { data, loading } = useStore();
  const playback = useOptionalPlaybackContext();
  const telemetry = usePlaybackTelemetry();

  const playingEp = playback?.playingEp || null;
  const enabled = data?.settings?.discordRpcEnabled !== false;
  const privacyMode = Boolean(data?.settings?.discordRpcPrivacyMode);
  const anime = playingEp?.animeId
    ? data?.myAnimes?.[String(playingEp.animeId)] || null
    : null;

  const sessionStartRef = useRef({ key: null, startedAtMs: null });
  const lastSentRef = useRef({ structuralKey: null, activity: null });
  const debounceTimerRef = useRef(null);
  const pendingSeekRef = useRef(null);

  const sessionKey = playingEp
    ? `${playingEp.animeId || 'local'}:${playingEp.filePath || ''}:${playingEp.epNumber ?? ''}`
    : null;

  if (sessionStartRef.current.key !== sessionKey) {
    sessionStartRef.current = {
      key: sessionKey,
      startedAtMs: sessionKey ? Date.now() : null,
    };
  }

  useEffect(() => {
    if (loading) return;

    const payload = buildDiscordRpcPayload({
      enabled,
      privacyMode,
      playingEp,
      telemetry,
      anime,
      titleLanguage,
      t,
      fallbackStartedAtMs: sessionStartRef.current.startedAtMs,
    });

    const structuralKey = getStructuralSignature(payload);
    const prev = lastSentRef.current;

    const dispatch = (targetPayload, targetStructuralKey) => {
      lastSentRef.current = {
        structuralKey: targetStructuralKey,
        activity: targetPayload.activity,
      };
      syncDiscordRpc(targetPayload).catch((error) => {
        console.warn('[DiscordRPC] Error sincronizando presencia:', error);
      });
    };

    if (structuralKey !== prev.structuralKey) {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      pendingSeekRef.current = null;
      dispatch(payload, structuralKey);
      return;
    }

    if (
      payload.enabled &&
      payload.activity &&
      hasTimestampShift(prev.activity, payload.activity)
    ) {
      const needsRearm =
        debounceTimerRef.current === null ||
        (pendingSeekRef.current !== null &&
          hasTimestampShift(pendingSeekRef.current.payload.activity, payload.activity));
      pendingSeekRef.current = { payload, structuralKey };
      if (needsRearm) {
        if (debounceTimerRef.current !== null) {
          window.clearTimeout(debounceTimerRef.current);
        }
        debounceTimerRef.current = window.setTimeout(() => {
          debounceTimerRef.current = null;
          const target = pendingSeekRef.current;
          pendingSeekRef.current = null;
          if (target) {
            dispatch(target.payload, target.structuralKey);
          }
        }, SEEK_DEBOUNCE_MS);
      }
    } else if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
      pendingSeekRef.current = null;
    } else {
      pendingSeekRef.current = null;
    }
  }, [loading, enabled, privacyMode, playingEp, telemetry, anime, titleLanguage, t]);

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      pendingSeekRef.current = null;
      if (lastSentRef.current.activity) {
        lastSentRef.current = { structuralKey: null, activity: null };
        void syncDiscordRpc({ enabled: false, activity: null }).catch(() => {});
      }
    };
  }, []);
}
