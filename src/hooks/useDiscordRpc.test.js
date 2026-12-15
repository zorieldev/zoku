import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDiscordRpc } from './useDiscordRpc';

const mockState = vi.hoisted(() => ({
  playingEp: null,
  telemetry: null,
  syncDiscordRpc: vi.fn(() => Promise.resolve()),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key, opts) => (opts ? `${key}:${JSON.stringify(opts)}` : key) }),
}));

vi.mock('./useStore', () => ({
  useStore: () => ({
    loading: false,
    data: {
      settings: { discordRpcEnabled: true, discordRpcPrivacyMode: false },
      myAnimes: {
        '154587': { title: 'Frieren', totalEpisodes: 28 },
      },
    },
  }),
}));

vi.mock('./useTitleLanguage', () => ({
  useTitleLanguage: () => 'romaji',
}));

vi.mock('../context/PlaybackContext', () => ({
  useOptionalPlaybackContext: () => ({ playingEp: mockState.playingEp }),
  usePlaybackTelemetry: () => mockState.telemetry,
}));

vi.mock('../services/discordRpc', async () => {
  const actual = await vi.importActual('../services/discordRpc');
  return {
    ...actual,
    syncDiscordRpc: (...args) => mockState.syncDiscordRpc(...args),
  };
});

describe('useDiscordRpc seek debounce', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockState.syncDiscordRpc.mockClear();
    mockState.playingEp = {
      animeId: '154587',
      isLocal: false,
      epNumber: 1,
      filePath: 'D:/Anime/Frieren/01.mkv',
      status: 'activeFileConfirmed',
    };
    mockState.telemetry = {
      liveTelemetry: {
        isLive: true,
        state: 'Playing',
        positionMs: 10_000,
        durationMs: 1_440_000,
        playbackRate: 1,
        updatedAt: 1_700_000_010_000,
      },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires debounced seek update after SEEK_DEBOUNCE_MS even with 1s telemetry ticks', async () => {
    const { rerender } = renderHook(() => useDiscordRpc());
    expect(mockState.syncDiscordRpc).toHaveBeenCalledTimes(1);
    expect(mockState.syncDiscordRpc.mock.calls[0][0].activity.startTimestampSec).toBe(1_700_000_000);

    // Seek forward by +120s
    mockState.telemetry = {
      liveTelemetry: {
        isLive: true,
        state: 'Playing',
        positionMs: 130_000,
        durationMs: 1_440_000,
        playbackRate: 1,
        updatedAt: 1_700_000_011_000,
      },
    };
    rerender();
    expect(mockState.syncDiscordRpc).toHaveBeenCalledTimes(1);

    // Periodic 1s ticks continue arriving without resetting the seek timer
    for (let tick = 1; tick <= 3; tick += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      mockState.telemetry = {
        liveTelemetry: {
          isLive: true,
          state: 'Playing',
          positionMs: 130_000 + tick * 1000,
          durationMs: 1_440_000,
          playbackRate: 1,
          updatedAt: 1_700_000_011_000 + tick * 1000,
        },
      };
      rerender();
    }

    expect(mockState.syncDiscordRpc).toHaveBeenCalledTimes(1);

    // Advancing the remaining 1s reaches SEEK_DEBOUNCE_MS (4000ms) and dispatches
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(mockState.syncDiscordRpc).toHaveBeenCalledTimes(2);
    expect(mockState.syncDiscordRpc.mock.calls[1][0].activity.startTimestampSec).toBe(1_699_999_881);
  });
});
