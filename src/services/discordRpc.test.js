import { describe, expect, it } from 'vitest';
import { buildDiscordRpcPayload } from './discordRpc';

const mockT = (key, params = {}) => {
  switch (key) {
    case 'discordRpc.episodeOfTotal':
      return `Episodio ${params.ep} de ${params.total}`;
    case 'discordRpc.episodeOnly':
      return `Episodio ${params.ep}`;
    case 'discordRpc.statePaused':
      return `${params.state} · Pausado`;
    case 'discordRpc.localTitle':
      return 'Anime local';
    case 'discordRpc.localState':
      return 'Reproduciendo episodio';
    case 'discordRpc.privacyDetails':
      return 'Viendo anime';
    case 'discordRpc.privacyState':
      return 'En Zoku';
    case 'discordRpc.privacyPaused':
      return 'En Zoku · Pausado';
    default:
      return key;
  }
};

describe('buildDiscordRpcPayload', () => {
  const anime = {
    title: 'Sousou no Frieren',
    title_english: 'Frieren: Beyond Journey’s End',
    episodes: 28,
    coverImage: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/frieren.jpg',
  };

  const playingEp = {
    animeId: '154587',
    isLocal: false,
    epNumber: 14,
    filePath: 'D:/Anime/Frieren/14.mkv',
    status: 'activeFileConfirmed',
  };

  it('clears activity when disabled, idle, or finished', () => {
    expect(
      buildDiscordRpcPayload({ enabled: false, playingEp, anime, t: mockT }),
    ).toEqual({ enabled: false, activity: null });

    expect(
      buildDiscordRpcPayload({ enabled: true, playingEp: null, anime, t: mockT }),
    ).toEqual({ enabled: true, activity: null });

    expect(
      buildDiscordRpcPayload({
        enabled: true,
        playingEp: { ...playingEp, status: 'finished' },
        anime,
        t: mockT,
      }),
    ).toEqual({ enabled: true, activity: null });

    expect(
      buildDiscordRpcPayload({
        enabled: true,
        playingEp,
        anime,
        t: mockT,
        telemetry: { liveTelemetry: { isLive: true, state: 'Stopped' } },
      }),
    ).toEqual({ enabled: true, activity: null });

    expect(
      buildDiscordRpcPayload({
        enabled: true,
        playingEp,
        anime,
        t: mockT,
        telemetry: { liveTelemetry: { isLive: true, state: 'Ended' } },
      }),
    ).toEqual({ enabled: true, activity: null });
  });

  it('builds live watching activity with start and end timestamps', () => {
    const updatedAt = 1_700_000_600_000;
    const payload = buildDiscordRpcPayload({
      enabled: true,
      privacyMode: false,
      playingEp,
      anime,
      titleLanguage: 'english',
      t: mockT,
      telemetry: {
        liveTelemetry: {
          isLive: true,
          state: 'Playing',
          positionMs: 600_000,
          durationMs: 1_440_000,
          playbackRate: 1,
          updatedAt,
        },
      },
    });

    expect(payload).toEqual({
      enabled: true,
      activity: {
        details: 'Frieren: Beyond Journey’s End',
        state: 'Episodio 14 de 28',
        largeImageUrl: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/frieren.jpg',
        largeText: 'Frieren: Beyond Journey’s End',
        smallText: null,
        startTimestampSec: 1_700_000_000,
        endTimestampSec: 1_700_001_440,
      },
    });
  });

  it('omits timestamps and appends paused state when player is paused', () => {
    const payload = buildDiscordRpcPayload({
      enabled: true,
      playingEp,
      anime,
      titleLanguage: 'romaji',
      t: mockT,
      fallbackStartedAtMs: 1_700_000_000_000,
      telemetry: {
        liveTelemetry: {
          isLive: true,
          state: 'Paused',
          positionMs: 300_000,
          durationMs: 1_440_000,
          playbackRate: 1,
          updatedAt: 1_700_000_300_000,
        },
      },
    });

    expect(payload.activity?.details).toBe('Sousou no Frieren');
    expect(payload.activity?.state).toBe('Episodio 14 de 28 · Pausado');
    expect(payload.activity?.startTimestampSec).toBeNull();
    expect(payload.activity?.endTimestampSec).toBeNull();
  });

  it('uses start-only timestamp in estimated mode without live telemetry', () => {
    const payload = buildDiscordRpcPayload({
      enabled: true,
      playingEp,
      anime: { ...anime, episodes: null },
      t: mockT,
      fallbackStartedAtMs: 1_700_000_123_456,
      telemetry: null,
    });

    expect(payload.activity?.state).toBe('Episodio 14');
    expect(payload.activity?.startTimestampSec).toBe(1_700_000_123);
    expect(payload.activity?.endTimestampSec).toBeNull();
  });

  it('never leaks raw filenames for unlinked local files', () => {
    const payload = buildDiscordRpcPayload({
      enabled: true,
      playingEp: {
        isLocal: true,
        epNumber: 3,
        fileName: '[SubsPlease] Secret_Clip_1080p.mkv',
        status: 'trackingLimited',
      },
      t: mockT,
      fallbackStartedAtMs: 1_700_000_000_000,
    });

    expect(payload.activity?.details).toBe('Anime local');
    expect(payload.activity?.state).toBe('Episodio 3');
    expect(payload.activity?.largeImageUrl).toBeNull();
  });

  it('hides title, cover, and timestamps in privacy mode', () => {
    const payload = buildDiscordRpcPayload({
      enabled: true,
      privacyMode: true,
      playingEp,
      anime,
      t: mockT,
      telemetry: {
        liveTelemetry: {
          isLive: true,
          state: 'Playing',
          positionMs: 600_000,
          durationMs: 1_440_000,
          playbackRate: 1,
          updatedAt: 1_700_000_600_000,
        },
      },
    });

    expect(payload).toEqual({
      enabled: true,
      activity: {
        details: 'Viendo anime',
        state: 'En Zoku',
        largeImageUrl: null,
        largeText: 'Zoku',
        smallText: null,
        startTimestampSec: null,
        endTimestampSec: null,
      },
    });
  });

  it('uses totalEpisodes from stored library entries when episodes is absent', () => {
    const storedAnime = {
      title: 'Sousou no Frieren',
      totalEpisodes: 28,
      coverImage: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/frieren.jpg',
    };
    const payload = buildDiscordRpcPayload({
      enabled: true,
      playingEp,
      anime: storedAnime,
      t: mockT,
    });

    expect(payload.activity?.state).toBe('Episodio 14 de 28');
  });
});
