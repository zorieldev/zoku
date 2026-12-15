import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAiringReminders } from './useAiringReminders';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(() => Promise.resolve()),
  listen: vi.fn(),
  setSettings: vi.fn(() => Promise.resolve()),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args) => mocks.invoke(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args) => mocks.listen(...args),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key, opts) => (opts ? `${key}:${JSON.stringify(opts)}` : key) }),
}));

vi.mock('./useStore', () => ({
  useStore: () => ({
    loading: false,
    setSettings: mocks.setSettings,
    data: {
      myAnimes: {
        '100': {
          title: 'Show',
          status: 'Currently Airing',
          nextAiringEpisode: { episode: 5, airingAt: 1_800_000_000 },
        },
      },
      settings: {
        airingReminders: { '100': { enabled: true, lastNotifiedEpisode: 4 } },
      },
    },
  }),
}));

vi.mock('./useTitleLanguage', () => ({
  useTitleLanguage: () => 'romaji',
}));

describe('useAiringReminders startup race', () => {
  beforeEach(() => {
    mocks.invoke.mockClear();
    mocks.listen.mockReset();
    mocks.setSettings.mockClear();
    window.__TAURI_INTERNALS__ = {};
  });

  afterEach(() => {
    delete window.__TAURI_INTERNALS__;
  });

  it('waits until listen resolves before invoking sync_airing_reminders and catches setSettings errors', async () => {
    let resolveListen;
    let eventHandler;
    mocks.listen.mockImplementation((_event, cb) => {
      eventHandler = cb;
      return new Promise((resolve) => {
        resolveListen = resolve;
      });
    });

    renderHook(() => useAiringReminders([]));

    expect(mocks.listen).toHaveBeenCalledWith('airing-reminder-fired', expect.any(Function));
    expect(mocks.invoke).not.toHaveBeenCalled();

    await act(async () => {
      resolveListen(() => {});
      await Promise.resolve();
    });

    expect(mocks.invoke).toHaveBeenCalledWith('sync_airing_reminders', {
      reminders: [
        expect.objectContaining({
          animeId: '100',
          episode: 5,
        }),
      ],
    });

    mocks.setSettings.mockRejectedValueOnce(new Error('busy'));
    await act(async () => {
      eventHandler({ payload: { animeId: '100', episode: 5 } });
      await Promise.resolve();
    });
    expect(mocks.setSettings).toHaveBeenCalledTimes(1);
  });
});
