import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Configuration from './Configuration';
import i18n from '../i18n';
import esLocale from '../locales/es.json';
import enLocale from '../locales/en.json';
import { useStore } from '../hooks/useStore';
import {
  deleteLocalBackup,
  exportBackupFile,
  inspectLocalBackup,
  listBackups,
  openBackupsFolder,
  pickAndInspectBackupFile,
  runScheduledBackupIfDue,
} from '../services/backup';
import { detectDefaultVideoPlayer, detectKnownPlayer, selectFolder, selectPlayerExecutable } from '../services/fileSystem';
import { detectInstalledPlayers } from '../services/playerDiscovery';

vi.mock('../hooks/useStore', () => ({ useStore: vi.fn() }));
vi.mock('../services/backup', () => ({
  listBackups: vi.fn(),
  exportBackupFile: vi.fn(),
  pickAndInspectBackupFile: vi.fn(),
  inspectLocalBackup: vi.fn(),
  deleteLocalBackup: vi.fn(),
  openBackupsFolder: vi.fn(),
  runScheduledBackupIfDue: vi.fn(),
}));
vi.mock('../services/fileSystem', () => ({
  detectDefaultVideoPlayer: vi.fn(),
  detectKnownPlayer: vi.fn(),
  selectFolder: vi.fn(),
  selectPlayerExecutable: vi.fn(),
}));
vi.mock('../services/playerDiscovery', () => ({ detectInstalledPlayers: vi.fn() }));

const guard = vi.hoisted(() => ({ ready: true, registerConfigGuard: () => () => {} }));
vi.mock('../components/core/SettingsExitGuard', () => ({ useSettingsExitGuard: () => guard }));

function collectKeyShapes(node, prefix = '') {
  if (typeof node === 'string') {
    const placeholders = [...node.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
    return [[prefix, placeholders]];
  }
  if (!node || typeof node !== 'object' || Array.isArray(node)) return [];
  return Object.keys(node)
    .sort()
    .flatMap((key) => collectKeyShapes(node[key], prefix ? `${prefix}.${key}` : key));
}

describe('Configuration backups section & i18n parity', () => {
  let store;

  beforeEach(() => {
    vi.clearAllMocks();
    detectDefaultVideoPlayer.mockResolvedValue(null);
    detectInstalledPlayers.mockResolvedValue([]);
    detectKnownPlayer.mockResolvedValue(null);
    selectFolder.mockResolvedValue(null);
    selectPlayerExecutable.mockResolvedValue(null);

    store = {
      data: {
        folderPath: 'D:/Anime',
        myAnimes: { 100: { title: 'Frieren' } },
        settings: {
          uiLanguage: 'es',
          backup: { enabled: true, frequency: 'weekly' },
          torrent: { resolution: '1080p', language: 'en', fansubs: [] },
        },
      },
      setSettings: vi.fn(async (action) => {
        const next = typeof action === 'function' ? action(store.data.settings) : action;
        store.data = { ...store.data, settings: next };
        return next;
      }),
      setFolderPath: vi.fn(),
      setMyAnimes: vi.fn(),
      flushPendingWrites: vi.fn().mockResolvedValue(undefined),
      clearAllData: vi.fn(),
      restoreFromBackup: vi.fn(async () => ({
        safetyBackupId: 'zoku-backup-pre-restore.json',
        summary: { seriesCount: 12 },
        restoredFolderPath: 'Z:/MissingAnime',
        folderPathExists: false,
      })),
      getLatestStoreSnapshot: () => store.data,
    };
    useStore.mockImplementation(() => store);
    listBackups.mockResolvedValue([
      {
        id: 'zoku-backup-2026-12-01_10-00-00-auto-a1b2c3.json',
        fileName: 'zoku-backup-2026-12-01_10-00-00-auto-a1b2c3.json',
        createdAt: '2026-12-01T10:00:00Z',
        createdAtMs: 1_796_119_200_000,
        reason: 'auto',
        appVersion: '1.1.0',
        sizeBytes: 4096,
        summary: {
          seriesCount: 15,
          episodeRatingsCount: 22,
          seriesReviewsCount: 3,
          draftsCount: 0,
          recentActivityCount: 5,
          hasFolderPath: true,
          folderPath: 'D:/Anime',
        },
      },
    ]);
    runScheduledBackupIfDue.mockResolvedValue({ status: 'not_due', backup: null });
    exportBackupFile.mockResolvedValue({
      path: 'C:/Users/Test/Desktop/zoku-backup-2026-12-07.json',
      fileName: 'zoku-backup-2026-12-07.json',
      sizeBytes: 5120,
      createdAt: '2026-12-07T21:00:00Z',
      summary: { seriesCount: 1 },
    });
    deleteLocalBackup.mockResolvedValue(undefined);
    openBackupsFolder.mockResolvedValue(undefined);
  });

  function renderDataSection() {
    const router = createMemoryRouter(
      [{ path: '/configuration', element: <Configuration /> }],
      { initialEntries: ['/configuration?section=data'] },
    );
    return render(<RouterProvider router={router} />);
  }

  it('toggles automatic backups off/on and saves frequency changes', async () => {
    renderDataSection();
    const toggle = await screen.findByRole('switch', { name: 'Respaldos automáticos' });
    expect(toggle).toBeChecked();
    expect(screen.getByRole('radiogroup', { name: 'Frecuencia' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Mensual' })).toHaveAttribute('name', 'backup-frequency');

    fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(screen.queryByRole('radio', { name: 'Mensual' })).not.toBeInTheDocument();
    expect(screen.getByText(/aún puedes guardar o restaurar copias manualmente/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Guardar cambios' }));
    await screen.findByText('Configuración guardada.');
    expect(store.data.settings.backup).toEqual({ enabled: false, frequency: 'weekly' });

    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('radio', { name: 'Mensual' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar cambios' }));
    await screen.findByText('Configuración guardada.');
    expect(store.data.settings.backup).toEqual({ enabled: true, frequency: 'monthly' });
    expect(runScheduledBackupIfDue).toHaveBeenCalledTimes(1);
  });

  it('exports a manual backup file and opens the backups folder', async () => {
    renderDataSection();
    await screen.findByText('Respaldos de Zoku');

    fireEvent.click(screen.getByRole('button', { name: 'Guardar respaldo…' }));
    await screen.findByText(/C:\/Users\/Test\/Desktop\/zoku-backup-2026-12-07\.json/);
    expect(exportBackupFile).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Abrir carpeta' }));
    expect(openBackupsFolder).toHaveBeenCalledTimes(1);
  });

  it('previews an external backup with missing folder warning and restores cleanly', async () => {
    pickAndInspectBackupFile.mockResolvedValue({
      source: 'external',
      backupId: null,
      filePath: 'D:/USB/zoku-backup.json',
      fileName: 'zoku-backup.json',
      createdAt: '2026-11-30T15:00:00Z',
      createdAtMs: 1_796_050_800_000,
      reason: 'manual',
      appVersion: '1.1.0',
      sizeBytes: 8192,
      folderPathExists: false,
      summary: {
        seriesCount: 12,
        episodeRatingsCount: 30,
        seriesReviewsCount: 4,
        draftsCount: 2,
        recentActivityCount: 7,
        hasFolderPath: true,
        folderPath: 'Z:/MissingAnime',
      },
    });

    renderDataSection();
    await screen.findByText('Respaldos de Zoku');

    fireEvent.click(screen.getByRole('button', { name: 'Restaurar desde archivo…' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('zoku-backup.json')).toBeInTheDocument();
    expect(within(dialog).getByText(/Z:\/MissingAnime/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Incluye 2 borradores/)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Restaurar datos' }));
    await waitFor(() => expect(store.restoreFromBackup).toHaveBeenCalledWith({
      kind: 'external',
      path: 'D:/USB/zoku-backup.json',
    }));
    await screen.findByText(/Respaldo restaurado \(12 series\)/);
  });

  it('restores and deletes local backups from the list', async () => {
    inspectLocalBackup.mockResolvedValue({
      source: 'local',
      backupId: 'zoku-backup-2026-12-01_10-00-00-auto-a1b2c3.json',
      filePath: null,
      fileName: 'zoku-backup-2026-12-01_10-00-00-auto-a1b2c3.json',
      createdAt: '2026-12-01T10:00:00Z',
      createdAtMs: 1_796_119_200_000,
      reason: 'auto',
      appVersion: '1.1.0',
      sizeBytes: 4096,
      folderPathExists: true,
      summary: {
        seriesCount: 15,
        episodeRatingsCount: 22,
        seriesReviewsCount: 3,
        draftsCount: 0,
        recentActivityCount: 5,
        hasFolderPath: true,
        folderPath: 'D:/Anime',
      },
    });

    renderDataSection();
    const restoreBtn = await screen.findByRole('button', { name: /Restaurar copia .* \(Automático\)/ });
    fireEvent.click(restoreBtn);
    const restoreDialog = await screen.findByRole('dialog');
    expect(
      within(restoreDialog).queryByText('zoku-backup-2026-12-01_10-00-00-auto-a1b2c3.json'),
    ).not.toBeInTheDocument();
    fireEvent.click(within(restoreDialog).getByRole('button', { name: 'Restaurar datos' }));

    await waitFor(() => expect(store.restoreFromBackup).toHaveBeenCalledWith({
      kind: 'local',
      backupId: 'zoku-backup-2026-12-01_10-00-00-auto-a1b2c3.json',
    }));

    fireEvent.click(screen.getByRole('button', { name: /Eliminar copia local .* \(Automático\)/ }));
    const deleteDialog = await screen.findByRole('dialog');
    fireEvent.click(within(deleteDialog).getByRole('button', { name: 'Eliminar copia' }));
    await waitFor(() =>
      expect(deleteLocalBackup).toHaveBeenCalledWith('zoku-backup-2026-12-01_10-00-00-auto-a1b2c3.json'),
    );
  });

  it('allows restoring from file when loadError is active and re-translates feedback dynamically', async () => {
    await i18n.changeLanguage('es');
    store.loadError = 'No se pudieron cargar los datos guardados.';
    pickAndInspectBackupFile.mockResolvedValue({
      source: 'external',
      backupId: null,
      filePath: 'D:/Recovery/zoku-backup.json',
      fileName: 'zoku-backup.json',
      createdAt: '2026-12-01T10:00:00Z',
      createdAtMs: 1_796_119_200_000,
      reason: 'manual',
      appVersion: '1.1.0',
      sizeBytes: 4096,
      folderPathExists: true,
      summary: {
        seriesCount: 7,
        episodeRatingsCount: 10,
        seriesReviewsCount: 2,
        draftsCount: 0,
        recentActivityCount: 3,
        hasFolderPath: true,
        folderPath: 'D:/Anime',
      },
    });
    store.restoreFromBackup.mockResolvedValueOnce({
      safetyBackupId: null,
      summary: { seriesCount: 7 },
      restoredFolderPath: 'D:/Anime',
      folderPathExists: true,
      restoredSettings: { uiLanguage: 'es', backup: { enabled: true, frequency: 'weekly' } },
    });

    const router = createMemoryRouter(
      [{ path: '/configuration', element: <Configuration /> }],
      { initialEntries: ['/configuration?section=general'] },
    );
    render(<RouterProvider router={router} />);

    const alertBanner = await screen.findByRole('alert');
    const recoverBtn = within(alertBanner).getByRole('button', { name: 'Restaurar desde archivo…' });
    expect(recoverBtn).toBeEnabled();

    fireEvent.click(recoverBtn);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restaurar datos' }));

    await screen.findByText('Respaldo restaurado (7 series).');
    await act(async () => {
      await i18n.changeLanguage('en');
    });
    expect(screen.getByText('Backup restored (7 series).')).toBeInTheDocument();
    await act(async () => {
      await i18n.changeLanguage('es');
    });
  });

  it('strips Windows extended path prefixes and toggles Show playback bar positively', async () => {
    store.data.folderPath = '//?/D:/ANIMES';
    const dataRouter = createMemoryRouter(
      [{ path: '/configuration', element: <Configuration /> }],
      { initialEntries: ['/configuration?section=data'] },
    );
    const { unmount } = render(<RouterProvider router={dataRouter} />);
    await screen.findByText('D:/ANIMES');
    expect(screen.queryByText('//?/D:/ANIMES')).not.toBeInTheDocument();
    unmount();

    const pbRouter = createMemoryRouter(
      [{ path: '/configuration', element: <Configuration /> }],
      { initialEntries: ['/configuration?section=playback'] },
    );
    render(<RouterProvider router={pbRouter} />);
    const showBarSwitch = await screen.findByRole('switch', { name: 'Mostrar barra de reproducción' });
    expect(showBarSwitch).toBeChecked();
    fireEvent.click(showBarSwitch);
    expect(showBarSwitch).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Guardar cambios' }));
    await screen.findByText('Configuración guardada.');
    expect(store.data.settings.playbackStatusBarHidden).toBe(true);
  });

  it('maintains 100% ES/EN key and placeholder parity for backup translations', () => {
    expect(collectKeyShapes(esLocale.config.data.backups)).toEqual(
      collectKeyShapes(enLocale.config.data.backups),
    );
    expect(esLocale.config.validation.backupFrequency).toBeTypeOf('string');
    expect(enLocale.config.validation.backupFrequency).toBeTypeOf('string');
  });
});
