export const DEFAULT_BACKUP_SETTINGS = Object.freeze({
  enabled: true,
  frequency: 'weekly',
});

export const BACKUP_RETENTION = Object.freeze({
  weekly: 8,
  monthly: 12,
  safety: 5,
});

export function normalizeBackupSettings(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_BACKUP_SETTINGS };
  }
  const rawFrequency = raw.frequency;
  const enabled = raw.enabled !== false && rawFrequency !== 'off';
  const frequency = rawFrequency === 'monthly' ? 'monthly' : 'weekly';
  return { enabled, frequency };
}

export function getAutoRetentionLimit(frequency) {
  return frequency === 'monthly' ? BACKUP_RETENTION.monthly : BACKUP_RETENTION.weekly;
}

export function formatBackupBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
}

export function formatBackupTimestamp(iso, language) {
  if (!iso) return '';
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso.slice(0, 10);
  try {
    return new Intl.DateTimeFormat(language === 'en' ? 'en-US' : 'es-AR', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  } catch {
    return iso.slice(0, 10);
  }
}

export function formatDisplayPath(rawPath) {
  if (!rawPath) return '';
  const text = String(rawPath);
  if (/^(?:\\\\\?\\UNC\\|\/\/\?\/UNC\/)/i.test(text)) {
    return `${text.startsWith('//') ? '//' : '\\\\'}${text.slice(8)}`;
  }
  if (text.startsWith('\\\\?\\') || text.startsWith('//?/')) {
    return text.slice(4);
  }
  return text;
}
