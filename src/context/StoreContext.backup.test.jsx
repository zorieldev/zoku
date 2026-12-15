import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider } from './StoreContext';
import { RatingProvider, useRatings } from './RatingContext';
import { useStore } from '../hooks/useStore';
import { resetStoreCache } from '../services/store';
import { ratingDraftKey } from '../services/ratingDrafts';
import { emptyRecentActivity } from '../utils/recentActivity';

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke, isTauri: () => false }));

let storeApi;
let ratingsApi;

function Probe() {
  storeApi = useStore();
  ratingsApi = useRatings();
  return null;
}

describe('StoreContext backup & restore integration', () => {
  let diskStore;
  let diskDrafts;
  let diskActivity;
  let restoredSnapshot;
  let failRestore;
  let failPreClear;

  beforeEach(async () => {
    await resetStoreCache();
    storeApi = undefined;
    ratingsApi = undefined;
    failRestore = false;
    failPreClear = false;
    native.invoke.mockReset();

    diskStore = {
      folderPath: 'D:/Anime',
      myAnimes: {
        '1': { id: 1, title: 'Current Show', episodesWatched: 3 },
      },
      localFiles: {},
      inboxItems: [],
      settings: {
        uiLanguage: 'es',
        backup: { enabled: true, frequency: 'weekly' },
      },
    };
    diskDrafts = {
      version: 1,
      records: [
        {
          animeId: '1',
          kind: 'series',
          target: 'review',
          baseline: { review: '' },
          snapshot: { review: 'Borrador actual' },
        },
      ],
    };
    diskActivity = {
      ...emptyRecentActivity(),
      opened: [
        {
          rootKey: 'd:/anime',
          relativePath: 'current/ep01.mkv',
          fileName: 'ep01.mkv',
          at: 1_700_000_000_000,
          animeId: '1',
          episodeNumber: 1,
        },
      ],
    };

    restoredSnapshot = {
      store: {
        folderPath: 'E:/BackupAnime',
        myAnimes: {
          '99': { id: 99, title: 'Restored Show', episodesWatched: 12 },
        },
        localFiles: {},
        inboxItems: [],
        settings: {
          uiLanguage: 'es',
          backup: { enabled: true, frequency: 'monthly' },
        },
      },
      drafts: {
        version: 1,
        records: [
          {
            animeId: '99',
            kind: 'series',
            target: 'review',
            baseline: { review: '' },
            snapshot: { review: 'Borrador restaurado' },
          },
        ],
      },
      activity: {
        ...emptyRecentActivity(),
        opened: [
          {
            rootKey: 'e:/backupanime',
            relativePath: 'restored/ep12.mkv',
            fileName: 'ep12.mkv',
            at: 1_700_000_100_000,
            animeId: '99',
            episodeNumber: 12,
          },
        ],
      },
    };

    native.invoke.mockImplementation(async (command, args) => {
      if (command === 'prepare_settings_store') return structuredClone(diskStore);
      if (command === 'persist_app_store') {
        diskStore = structuredClone(args.document);
        return undefined;
      }
      if (command === 'load_rating_drafts') return structuredClone(diskDrafts);
      if (command === 'persist_rating_drafts') {
        diskDrafts = structuredClone(args.document);
        return undefined;
      }
      if (command === 'load_recent_activity') return structuredClone(diskActivity);
      if (command === 'commit_recent_activity') {
        diskActivity = structuredClone(args.document);
        return undefined;
      }
      if (command === 'ensure_library_scope') {
        return { rootPath: args?.path || '' };
      }
      if (command === 'clear_seasonal_cache') return undefined;
      if (command === 'stop_player_tracking') return undefined;
      if (command === 'run_scheduled_backup_if_due') {
        return { status: 'not_due', backup: null };
      }
      if (command === 'create_backup') {
        if (failPreClear) throw { code: 'io', message: 'disk full' };
        return { id: `zoku-${args.reason}.json` };
      }
      if (command === 'restore_backup') {
        if (failRestore) throw { code: 'checksum_mismatch', message: 'tampered' };
        diskStore = structuredClone(restoredSnapshot.store);
        diskDrafts = structuredClone(restoredSnapshot.drafts);
        diskActivity = structuredClone(restoredSnapshot.activity);
        return {
          safetyBackupId: 'zoku-backup-pre-restore.json',
          summary: {
            seriesCount: 1,
            episodeRatingsCount: 0,
            seriesReviewsCount: 0,
            draftsCount: 1,
            recentActivityCount: 1,
            hasFolderPath: true,
            folderPath: 'E:/BackupAnime',
          },
          restoredFolderPath: 'E:/BackupAnime',
          folderPathExists: false,
        };
      }
      return undefined;
    });
  });

  afterEach(async () => {
    cleanup();
    await resetStoreCache();
    vi.useRealTimers();
  });

  async function mountProviders() {
    render(
      <StoreProvider>
        <RatingProvider>
          <Probe />
        </RatingProvider>
      </StoreProvider>,
    );
    await waitFor(() => expect(storeApi?.loading).toBe(false));
    await waitFor(() => expect(ratingsApi?.draftService.getSnapshot().ready).toBe(true));
  }

  it('rehydrates store, rating drafts, and recent activity cleanly on restore without stale autosave', async () => {
    await mountProviders();

    // Mutación pendiente con autosave de 100ms antes de restaurar
    await act(async () => {
      await storeApi.setMyAnimes((prev) => ({
        ...prev,
        '2': { id: 2, title: 'Pending Unflushed Show', episodesWatched: 1 },
      }));
    });

    let restorePromise;
    let concurrentWriteError;
    await act(async () => {
      restorePromise = storeApi.restoreFromBackup({
        kind: 'local',
        backupId: 'zoku-backup-1.json',
      });
      concurrentWriteError = storeApi.setMyAnimes((prev) => prev).catch((err) => err);
    });

    expect(await concurrentWriteError).toMatchObject({ code: 'busy' });
    let restoreResult;
    await act(async () => {
      restoreResult = await restorePromise;
    });

    expect(restoreResult).toMatchObject({
      safetyBackupId: 'zoku-backup-pre-restore.json',
      folderPathExists: false,
      restoredFolderPath: 'E:/BackupAnime',
    });
    expect(storeApi.data.myAnimes).toEqual(restoredSnapshot.store.myAnimes);
    expect(storeApi.data.settings.backup).toEqual({ enabled: true, frequency: 'monthly' });
    expect(storeApi.data.folderPath).toBe('E:/BackupAnime');
    expect(ratingsApi.draftService.get(ratingDraftKey('1', 'series', 'review'))).toBeNull();
    expect(ratingsApi.draftService.get(ratingDraftKey('99', 'series', 'review'))?.snapshot).toEqual({
      review: 'Borrador restaurado',
    });
    expect(diskActivity.opened[0].animeId).toBe('99');
    expect(native.invoke).not.toHaveBeenCalledWith('stop_player_tracking');

    // Esperar más de 100ms para confirmar que ningún autosave atrasado reescribe el estado previo.
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(diskStore.myAnimes).toEqual(restoredSnapshot.store.myAnimes);
  });

  it('keeps in-memory state and unlocks drafts when restore_backup fails', async () => {
    await mountProviders();
    failRestore = true;

    await expect(
      act(async () => {
        await storeApi.restoreFromBackup({ kind: 'external', path: 'D:/bad.json' });
      }),
    ).rejects.toMatchObject({ code: 'checksum_mismatch' });

    expect(storeApi.data.myAnimes['1'].title).toBe('Current Show');
    expect(ratingsApi.draftService.getSnapshot().resetting).toBe(false);
    expect(ratingsApi.draftService.get(ratingDraftKey('1', 'series', 'review'))?.snapshot).toEqual({
      review: 'Borrador actual',
    });
  });

  it('creates a best-effort pre-clear backup before wiping data and proceeds even if backup fails', async () => {
    await mountProviders();
    failPreClear = true;

    await act(async () => {
      await storeApi.clearAllData();
    });

    expect(native.invoke).toHaveBeenCalledWith('create_backup', { reason: 'pre-clear' });
    expect(storeApi.data.myAnimes).toEqual({});
  });

  it('triggers scheduled backup check once after hydration settles', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await mountProviders();

    expect(native.invoke).not.toHaveBeenCalledWith('run_scheduled_backup_if_due');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });

    expect(native.invoke).toHaveBeenCalledWith('run_scheduled_backup_if_due');
  });

  it('keeps loading false during restore and executes registerDataRestore participants in order', async () => {
    const events = [];
    const seenLoadingValues = [];

    function LifecycleProbe() {
      const api = useStore();
      seenLoadingValues.push(api.loading);
      return null;
    }

    render(
      <StoreProvider>
        <RatingProvider>
          <Probe />
          <LifecycleProbe />
        </RatingProvider>
      </StoreProvider>,
    );
    await waitFor(() => expect(storeApi?.loading).toBe(false));
    seenLoadingValues.length = 0;

    const unregister = storeApi.registerDataRestore(async () => {
      events.push('prepare');
      return {
        abort: () => events.push('abort'),
        reload: async () => {
          events.push('reload');
        },
      };
    });

    await act(async () => {
      await storeApi.restoreFromBackup({ kind: 'local', backupId: 'zoku-backup-1.json' });
    });

    unregister();
    expect(events).toEqual(['prepare', 'reload']);
    expect(seenLoadingValues).not.toContain(true);
  });
});
