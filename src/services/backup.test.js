import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockInvoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: mockInvoke }));

import i18n from '../i18n';
import {
  createBackup,
  deleteLocalBackup,
  exportBackupFile,
  inspectLocalBackup,
  listBackups,
  normalizeBackupError,
  openBackupsFolder,
  pickAndInspectBackupFile,
  restoreBackup,
  runScheduledBackupIfDue,
} from './backup';

describe('backup service', () => {
  beforeEach(() => {
    mockInvoke.mockReset();
  });

  it('invokes every Tauri backup command with expected arguments', async () => {
    mockInvoke.mockResolvedValue([]);
    await listBackups();
    expect(mockInvoke).toHaveBeenCalledWith('list_backups');

    mockInvoke.mockResolvedValue({ id: 'b1.json' });
    await createBackup('pre-clear');
    expect(mockInvoke).toHaveBeenCalledWith('create_backup', { reason: 'pre-clear' });

    await runScheduledBackupIfDue();
    expect(mockInvoke).toHaveBeenCalledWith('run_scheduled_backup_if_due');

    await exportBackupFile();
    expect(mockInvoke).toHaveBeenCalledWith('export_backup_file');

    await inspectLocalBackup('b1.json');
    expect(mockInvoke).toHaveBeenCalledWith('inspect_local_backup', { backupId: 'b1.json' });

    await pickAndInspectBackupFile();
    expect(mockInvoke).toHaveBeenCalledWith('pick_and_inspect_backup_file');

    const source = { kind: 'external', path: 'D:/Backups/zoku.json' };
    await restoreBackup(source);
    expect(mockInvoke).toHaveBeenCalledWith('restore_backup', { source });

    await deleteLocalBackup('b1.json');
    expect(mockInvoke).toHaveBeenCalledWith('delete_local_backup', { backupId: 'b1.json' });

    await openBackupsFolder();
    expect(mockInvoke).toHaveBeenCalledWith('open_backups_folder');
  });

  it('normalizes structured backend error codes into localized i18n messages', async () => {
    await i18n.changeLanguage('es');
    mockInvoke.mockRejectedValueOnce({ code: 'checksum_mismatch', message: 'raw' });

    await expect(pickAndInspectBackupFile()).rejects.toEqual({
      code: 'checksum_mismatch',
      message: i18n.t('config.data.backups.errors.checksum_mismatch'),
    });

    expect(normalizeBackupError(new Error('boom'))).toEqual({
      code: 'unknown',
      message: i18n.t('config.data.backups.errors.unknown'),
    });
  });
});
