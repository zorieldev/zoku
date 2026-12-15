import { invoke } from '@tauri-apps/api/core';
import i18n from '../i18n';

const KNOWN_BACKUP_ERROR_CODES = new Set([
  'invalid_format',
  'unsupported_version',
  'checksum_mismatch',
  'invalid_payload',
  'not_found',
  'size_limit',
  'io',
  'safety_backup_failed',
  'busy',
]);

/**
 * Normaliza errores del backend de respaldos a `{ code, message }` localizado.
 * @param {unknown} error
 * @returns {{ code: string, message: string }}
 */
export function normalizeBackupError(error) {
  const rawCode = typeof error?.code === 'string' ? error.code : '';
  const code = KNOWN_BACKUP_ERROR_CODES.has(rawCode) ? rawCode : 'unknown';
  return {
    code,
    message: i18n.t(`config.data.backups.errors.${code}`),
  };
}

async function runBackupCommand(command, args) {
  try {
    return args === undefined ? await invoke(command) : await invoke(command, args);
  } catch (error) {
    throw normalizeBackupError(error);
  }
}

export function listBackups() {
  return runBackupCommand('list_backups');
}

export function createBackup(reason) {
  return runBackupCommand('create_backup', { reason });
}

export function runScheduledBackupIfDue() {
  return runBackupCommand('run_scheduled_backup_if_due');
}

export function exportBackupFile() {
  return runBackupCommand('export_backup_file');
}

export function inspectLocalBackup(backupId) {
  return runBackupCommand('inspect_local_backup', { backupId });
}

export function pickAndInspectBackupFile() {
  return runBackupCommand('pick_and_inspect_backup_file');
}

export function restoreBackup(source) {
  return runBackupCommand('restore_backup', { source });
}

export function deleteLocalBackup(backupId) {
  return runBackupCommand('delete_local_backup', { backupId });
}

export function openBackupsFolder() {
  return runBackupCommand('open_backups_folder');
}
