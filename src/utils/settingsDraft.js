import i18n, { normalizeUiLanguage } from '../i18n';
import { normalizeTitleLanguage } from './animeEntry';
import { buildPlayerConfig, isValidPlayerConfig } from './playerDetection';
import { DEFAULT_DIARY_CRITERIA } from './ratings';
import { normalizeCompletionCleanupPrompt } from './completionCleanup';
import { normalizeBackupSettings } from './backupConfig';

const BAR_KEYS = ['showInfo', 'showNotes', 'showHistory', 'showProgressBar', 'showTimer'];
const LEGACY_BAR_KEYS = ['hideInfo', 'hideNotes', 'hideHistory', 'hideTopProgressBar', 'hideTimer'];
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Los campos editables planos mantienen preferencias ajenas y datos vivos de biblioteca fuera del borrador.
export function projectSettings(settings = {}) {
  const backup = normalizeBackupSettings(settings.backup);
  return {
    uiLanguage: normalizeUiLanguage(settings.uiLanguage),
    titleLanguage: normalizeTitleLanguage(settings.titleLanguage),
    closeBehavior: settings.closeBehavior === 'exit' ? 'exit' : 'tray',
    startWithWindows: Boolean(settings.startWithWindows),
    startMinimized: settings.startMinimized !== false,
    discordRpcEnabled: settings.discordRpcEnabled !== false,
    discordRpcPrivacyMode: Boolean(settings.discordRpcPrivacyMode),
    watchMarkingMode: settings.watchMarkingMode === 'manual' ? 'manual' : 'automatic',
    completionCleanupPrompt: normalizeCompletionCleanupPrompt(settings.completionCleanupPrompt),
    groupHistoryEpisodes: settings.groupHistoryEpisodes !== false,
    rememberViewAndSort: settings.libraryPreferences?.rememberViewAndSort !== false,
    playerConfig: isValidPlayerConfig(settings.playerConfig) ? buildPlayerConfig(settings.playerConfig) : null,
    playbackStatusBarHidden: Boolean(settings.playbackStatusBarHidden),
    enableEpisodeRatings: settings.enableEpisodeRatings !== false,
    deleteToTrash: settings.deleteToTrash !== false,
    watchProgressPercent: settings.watchProgressPercent ?? 80,
    telemetryPortMode: settings.telemetryPortMode || 'default',
    customTelemetryPort: String(settings.customTelemetryPort || ''),
    resolution: settings.torrent?.resolution ?? '1080p',
    language: settings.torrent?.language || 'en',
    fansubs: settings.torrent?.fansubs || [],
    diaryMode: settings.diaryConfig?.mode || 'criteria',
    ratingStep: [0.1, 0.5, 1].includes(settings.diaryConfig?.ratingStep) ? settings.diaryConfig.ratingStep : 0.5,
    diaryCriteria: settings.diaryConfig?.criteria || DEFAULT_DIARY_CRITERIA,
    mutedRatingAnimeIds: settings.mutedRatingAnimeIds || [],
    backupEnabled: backup.enabled,
    backupFrequency: backup.frequency,
    ...Object.fromEntries(BAR_KEYS.map((key, index) => [key,
      settings.playbackBarConfig?.[key] !== false && !settings.playbackBarConfig?.[LEGACY_BAR_KEYS[index]],
    ])),
  };
}

export function getSettingsPatch(baseline, draft) {
  return Object.fromEntries(Object.entries(draft).filter(([key, value]) => !equal(value, baseline[key])));
}

export function reconcileSettingsDraft(baseline, draft, nextBaseline) {
  return { ...nextBaseline, ...getSettingsPatch(baseline, draft) };
}

export function applySettingsPatch(settings, patch, folderPath) {
  const next = { ...settings };
  const torrentKeys = ['resolution', 'language', 'fansubs'];
  const diaryKeys = ['diaryMode', 'diaryCriteria', 'ratingStep'];
  const backupKeys = ['backupEnabled', 'backupFrequency'];
  const nestedKeys = [...torrentKeys, ...diaryKeys, ...backupKeys, ...BAR_KEYS, 'rememberViewAndSort'];
  Object.entries(patch).forEach(([key, value]) => {
    if (!nestedKeys.includes(key)) next[key] = value;
  });
  torrentKeys.forEach((key) => {
    if (key in patch) next.torrent = { ...next.torrent, [key]: patch[key] };
  });
  BAR_KEYS.forEach((key, index) => {
    if (key in patch) {
      next.playbackBarConfig = { ...next.playbackBarConfig, [key]: patch[key], [LEGACY_BAR_KEYS[index]]: false };
    }
  });
  if ('diaryMode' in patch || 'diaryCriteria' in patch || 'ratingStep' in patch) {
    next.diaryConfig = { ...next.diaryConfig,
      ...('diaryMode' in patch ? { mode: patch.diaryMode } : {}),
      ...('ratingStep' in patch ? { ratingStep: patch.ratingStep } : {}),
      ...('diaryCriteria' in patch ? { criteria: patch.diaryCriteria.map((c) => ({ ...c, name: c.name.trim() })) } : {}),
    };
  }
  if ('rememberViewAndSort' in patch) {
    next.libraryPreferences = { ...next.libraryPreferences, rememberViewAndSort: patch.rememberViewAndSort };
  }
  if ('backupEnabled' in patch || 'backupFrequency' in patch) {
    const currentBackup = normalizeBackupSettings(settings.backup);
    next.backup = {
      enabled: 'backupEnabled' in patch ? Boolean(patch.backupEnabled) : currentBackup.enabled,
      frequency: 'backupFrequency' in patch ? patch.backupFrequency : currentBackup.frequency,
    };
  }
  if ('playerConfig' in patch) {
    next.player = patch.playerConfig?.key || '';
    if (next.onboardingComplete) next.onboardingDismissed = true;
    next.onboardingComplete = Boolean(folderPath) && isValidPlayerConfig(patch.playerConfig);
  }
  return next;
}

export function validateSettingsDraft(draft) {
  if (draft.ratingStep !== undefined && ![0.1, 0.5, 1].includes(draft.ratingStep)) {
    return { section: 'diary', field: 'ratingStep', message: i18n.t('config.validation.ratingStep') };
  }
  if (draft.completionCleanupPrompt !== undefined &&
    !['all', 'manual', 'never'].includes(draft.completionCleanupPrompt)) {
    return { section: 'library', field: 'completionCleanupPrompt', message: i18n.t('config.validation.completionCleanup') };
  }
  if (draft.telemetryPortMode === 'custom' &&
    (!/^\d+$/.test(draft.customTelemetryPort) || Number(draft.customTelemetryPort) < 1 || Number(draft.customTelemetryPort) > 65535)) {
    return { section: 'playback', field: 'customTelemetryPort', message: i18n.t('config.validation.telemetryPort') };
  }
  if (draft.playerConfig && !isValidPlayerConfig(draft.playerConfig)) {
    return { section: 'playback', field: 'playerConfig', message: i18n.t('config.validation.playerExecutable') };
  }
  if (draft.backupFrequency !== undefined && !['weekly', 'monthly'].includes(draft.backupFrequency)) {
    return { section: 'data', field: 'backupFrequency', message: i18n.t('config.validation.backupFrequency') };
  }
  const names = (draft.diaryCriteria || []).map((criterion) => criterion.name.trim().toLocaleLowerCase());
  if ((draft.diaryMode === 'criteria' && names.length === 0) || names.some((name) => !name) || new Set(names).size !== names.length) {
    return { section: 'diary', field: 'diaryCriteria', message: i18n.t('config.validation.diaryCriteria') };
  }
  return null;
}
