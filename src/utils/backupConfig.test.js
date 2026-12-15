import { describe, expect, it } from 'vitest';
import {
  BACKUP_RETENTION,
  DEFAULT_BACKUP_SETTINGS,
  formatBackupBytes,
  formatBackupTimestamp,
  formatDisplayPath,
  getAutoRetentionLimit,
  normalizeBackupSettings,
} from './backupConfig';

describe('backupConfig', () => {
  it('defaults to enabled weekly backups when settings are absent or malformed', () => {
    expect(normalizeBackupSettings(undefined)).toEqual(DEFAULT_BACKUP_SETTINGS);
    expect(normalizeBackupSettings(null)).toEqual(DEFAULT_BACKUP_SETTINGS);
    expect(normalizeBackupSettings('bad')).toEqual(DEFAULT_BACKUP_SETTINGS);
  });

  it('normalizes legacy off frequency and explicit enabled/frequency combinations', () => {
    expect(normalizeBackupSettings({ frequency: 'off' })).toEqual({
      enabled: false,
      frequency: 'weekly',
    });
    expect(normalizeBackupSettings({ enabled: false, frequency: 'monthly' })).toEqual({
      enabled: false,
      frequency: 'monthly',
    });
    expect(normalizeBackupSettings({ enabled: true, frequency: 'monthly' })).toEqual({
      enabled: true,
      frequency: 'monthly',
    });
    expect(normalizeBackupSettings({ enabled: true, frequency: 'invalid' })).toEqual({
      enabled: true,
      frequency: 'weekly',
    });
  });

  it('returns retention caps and formats byte sizes cleanly', () => {
    expect(getAutoRetentionLimit('weekly')).toBe(BACKUP_RETENTION.weekly);
    expect(getAutoRetentionLimit('monthly')).toBe(BACKUP_RETENTION.monthly);
    expect(formatBackupBytes(0)).toBe('0 B');
    expect(formatBackupBytes(512)).toBe('512 B');
    expect(formatBackupBytes(2560)).toBe('2.5 KB');
    expect(formatBackupBytes(45 * 1024)).toBe('45 KB');
    expect(formatBackupBytes(3.5 * 1024 * 1024)).toBe('3.5 MB');
    expect(formatBackupTimestamp('', 'es')).toBe('');
    expect(formatBackupTimestamp('not-a-date', 'es')).toBe('not-a-date');
    expect(formatBackupTimestamp('2026-12-07T23:55:00Z', 'en')).toMatch(/2026/);
    expect(formatDisplayPath('')).toBe('');
    expect(formatDisplayPath('//?/D:/ANIMES')).toBe('D:/ANIMES');
    expect(formatDisplayPath('\\\\?\\C:\\Program Files\\mpc.exe')).toBe('C:\\Program Files\\mpc.exe');
    expect(formatDisplayPath('\\\\?\\UNC\\nas\\anime')).toBe('\\\\nas\\anime');
    expect(formatDisplayPath('//?/UNC/nas/anime')).toBe('//nas/anime');
    expect(formatDisplayPath('D:/Anime')).toBe('D:/Anime');
  });
});
