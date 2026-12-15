import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { getVersion } from '@tauri-apps/api/app';
import { openUrl } from '@tauri-apps/plugin-opener';
import { useStore } from '../hooks/useStore';
import { setUiLanguage } from '../i18n';
import { useOptionalUpdater } from '../context/UpdaterContext';
import { useSettingsExitGuard } from '../components/core/SettingsExitGuard';
import { SettingsGroup, SettingRow, SettingsSegmented, SettingsSwitch } from '../components/configuration/SettingsControls';
import ConfirmModal from '../components/ui/ConfirmModal';
import FansubOnboardingModal from '../components/ui/FansubOnboardingModal';
import MalXmlExportModal from '../components/configuration/MalXmlExportModal';
import BackupRestoreModal from '../components/configuration/BackupRestoreModal';
import ExternalPlayerSelect from '../components/ui/ExternalPlayerSelect';
import { ContextualGuide, GuideHelpTrigger } from '../components/ui/ContextualGuide';
import { detectDefaultVideoPlayer, detectKnownPlayer, selectFolder, selectPlayerExecutable } from '../services/fileSystem';
import { getAutostartStatus, setAutostartConfig } from '../services/autostart';
import { detectInstalledPlayers } from '../services/playerDiscovery';
import {
  buildInstalledOtherPlayerOptions,
  buildPlayerConfig,
  getDetectedOtherPlayerOption,
  getInitialPlayerSelection,
  getPlayerKeyFromProcessName,
  isSupportedTelemetryPlayer,
  normalizePlayerKey,
} from '../utils/playerDetection';
import { SUPPORTED_RESOLUTIONS } from '../constants';
import { getRecommendedDiaryCriteria } from '../utils/ratings';
import { applySettingsPatch, getSettingsPatch, projectSettings, reconcileSettingsDraft, validateSettingsDraft } from '../utils/settingsDraft';
import {
  applyConfirmedMalIdsToMyAnimes,
  buildMalExportFilename,
  buildMalExportSnapshot,
  normalizeMalScoreRounding,
  serializeMalExportXml,
  summarizeMalExportableAnimes,
} from '../utils/malXmlExport';
import { fetchConfirmedMalIdsByAniListIds } from '../services/api';
import { exportMalXmlFile } from '../services/malXmlExport';
import {
  deleteLocalBackup,
  exportBackupFile,
  inspectLocalBackup,
  listBackups,
  openBackupsFolder,
  pickAndInspectBackupFile,
  runScheduledBackupIfDue,
} from '../services/backup';
import {
  BACKUP_RETENTION,
  formatBackupBytes,
  formatBackupTimestamp,
  formatDisplayPath,
  getAutoRetentionLimit,
} from '../utils/backupConfig';
import {
  AlertCircleIcon,
  CloseIcon,
  DownloadIcon,
  FolderIcon,
  LinkIcon,
  RefreshIcon,
  RevertIcon,
  SaveIcon,
  StarIcon,
  TrashIcon,
} from '../components/icons';
import { Tooltip } from '../components/ui/Tooltip';
import styles from './Configuration.module.css';

const SECTION_KEYS = ['general', 'library', 'playback', 'torrents', 'diary', 'data', 'about'];
const GUIDE_SECTIONS = new Set(['library', 'playback', 'torrents']);
const WATCH_PERCENTS = [50, 70, 80, 90];
const RATING_STEPS = [0.1, 0.5, 1];
const MAL_IMPORT_URL = 'https://myanimelist.net/import.php';
const ANILIST_IMPORT_URL = 'https://anilist.co/settings/import';
const ZOKU_GITHUB_URL = 'https://github.com/Zorieldev/zoku';
const ZOKU_LICENSE_URL = 'https://github.com/Zorieldev/zoku/blob/main/LICENSE';
const ZOKU_X_URL = 'https://x.com/zorieldev';
const ANILIST_HOME_URL = 'https://anilist.co/';
const NYAA_HOME_URL = 'https://nyaa.si/';
const isConfigPath = (path) => path.replace(/\/$/, '') === '/configuration';

const getBackupErrorKey = (err) =>
  typeof err?.code === 'string' && err.code
    ? `config.data.backups.errors.${err.code}`
    : 'config.data.backups.errors.unknown';

const withAutostartBaseline = (projected, status) => {
  if (!status?.supported) return projected;
  const effectiveEnabled = Boolean(status.enabled && !status.disabledBySystem);
  const effectiveMinimized = status.enabled
    ? Boolean(status.minimized)
    : projected.startMinimized;
  if (
    projected.startWithWindows === effectiveEnabled &&
    projected.startMinimized === effectiveMinimized
  ) {
    return projected;
  }
  return {
    ...projected,
    startWithWindows: effectiveEnabled,
    startMinimized: effectiveMinimized,
  };
};

const Configuration = () => {
  const { t, i18n } = useTranslation();
  const {
    data,
    setSettings,
    setMyAnimes,
    setFolderPath,
    flushPendingWrites,
    clearAllData,
    restoreFromBackup,
    getLatestStoreSnapshot,
    loading,
    loadError,
    reloadStore,
  } = useStore();
  const navigate = useNavigate();
  const location = useLocation();
  const updater = useOptionalUpdater();
  const guard = useSettingsExitGuard();
  const registerConfigGuard = guard.registerConfigGuard;
  const [state, setState] = useState(() => {
    const baseline = projectSettings(data.settings);
    return { baseline, draft: baseline };
  });
  const stateRef = useRef(state);
  stateRef.current = state;
  const dataRef = useRef(data);
  dataRef.current = data;
  const [isSaving, setIsSaving] = useState(false);
  const savePromise = useRef(null);
  const [exitPending, setExitPending] = useState(false);
  const [isResolvingPlayer, setIsResolvingPlayer] = useState(false);
  const [isChangingFolder, setIsChangingFolder] = useState(false);
  const [isClearing, setIsClearing] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [isCheckingMalIds, setIsCheckingMalIds] = useState(false);
  const [malIdCheckFeedback, setMalIdCheckFeedback] = useState(null);
  const [exportSavedResult, setExportSavedResult] = useState(null);
  const [showExportModal, setShowExportModal] = useState(false);
  const [exportModalError, setExportModalError] = useState('');
  const [exportFeedback, setExportFeedback] = useState(null);
  const [showClearModal, setShowClearModal] = useState(false);
  const [showFansubModal, setShowFansubModal] = useState(false);
  const [backups, setBackups] = useState([]);
  const [backupsLoading, setBackupsLoading] = useState(false);
  const [backupsErrorKey, setBackupsErrorKey] = useState('');
  const [isExportingBackup, setIsExportingBackup] = useState(false);
  const [isPickingBackup, setIsPickingBackup] = useState(false);
  const [isInspectingBackupId, setIsInspectingBackupId] = useState('');
  const [isRestoringBackup, setIsRestoringBackup] = useState(false);
  const [isDeletingBackup, setIsDeletingBackup] = useState(false);
  const [backupFeedback, setBackupFeedback] = useState(null);
  const [restoreInspection, setRestoreInspection] = useState(null);
  const [restoreModalErrorKey, setRestoreModalErrorKey] = useState('');
  const [deleteBackupTarget, setDeleteBackupTarget] = useState(null);
  const [openGuideSection, setOpenGuideSection] = useState(null);
  const [autostartStatus, setAutostartStatus] = useState(null);
  const autostartStatusRef = useRef(null);
  autostartStatusRef.current = autostartStatus;
  const [playerKey, setPlayerKey] = useState(() => getInitialPlayerSelection(data.settings));
  const [installedPlayers, setInstalledPlayers] = useState([]);
  const [isScanningPlayers, setIsScanningPlayers] = useState(false);
  const [sessionOtherPlayer, setSessionOtherPlayer] = useState(() => getDetectedOtherPlayerOption(projectSettings(data.settings).playerConfig));
  const [playerHintKey, setPlayerHintKey] = useState('');
  const [portRecovery, setPortRecovery] = useState(false);
  const [error, setError] = useState('');
  const [noticeKey, setNoticeKey] = useState('');
  const [newCriterionName, setNewCriterionName] = useState('');
  const [appVersion, setAppVersion] = useState(null);
  const [appVersionStatus, setAppVersionStatus] = useState('idle');
  const [openingAboutUrl, setOpeningAboutUrl] = useState('');
  const [aboutLinkError, setAboutLinkError] = useState(null);
  const headingRef = useRef(null);
  const focusedLocation = useRef(null);
  const playerRequest = useRef(0);
  const installedScanRequest = useRef(0);
  const backupsRequest = useRef(0);
  const autostartRequest = useRef(0);
  const alive = useRef(true);
  const clearing = useRef(false);
  const exportingRef = useRef(false);
  const checkingMalIdsRef = useRef(false);
  const exportingBackupRef = useRef(false);
  const pickingBackupRef = useRef(false);
  const inspectingBackupRef = useRef(false);
  const restoringBackupRef = useRef(false);
  const deletingBackupRef = useRef(false);
  const draft = state.draft;
  const isDirty = Object.keys(getSettingsPatch(state.baseline, draft)).length > 0;

  const sections = useMemo(() => SECTION_KEYS.map((key) => ({
    key,
    title: t(`config.sections.${key}.title`),
    description: t(`config.sections.${key}.description`),
  })), [t]);

  const querySection = new URLSearchParams(location.search).get('section');
  const hashSection = location.hash === '#ratings' ? 'diary' : location.hash === '#playback' ? 'playback' : null;
  const section = sections.find((item) => item.key === (hashSection || querySection)) || sections[0];
  const validation = validateSettingsDraft(draft);
  const invalidTelemetryPort = Boolean(validation?.field === 'customTelemetryPort');
  const busy =
    isSaving ||
    isResolvingPlayer ||
    isChangingFolder ||
    isClearing ||
    isExporting ||
    isCheckingMalIds ||
    isExportingBackup ||
    isPickingBackup ||
    Boolean(isInspectingBackupId) ||
    isRestoringBackup ||
    isDeletingBackup;
  const recoveryDisabled = Boolean(loading) || !guard.ready || exitPending || busy;
  const disabled = Boolean(loadError) || recoveryDisabled;

  useEffect(() => {
    if (invalidTelemetryPort && playerKey !== 'mpc') setPortRecovery(true);
  }, [invalidTelemetryPort, playerKey]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      playerRequest.current += 1;
      installedScanRequest.current += 1;
      backupsRequest.current += 1;
      autostartRequest.current += 1;
    };
  }, []);

  const loadBackupsList = useCallback(async () => {
    const requestId = ++backupsRequest.current;
    setBackupsLoading(true);
    setBackupsErrorKey('');
    try {
      const items = await listBackups();
      if (!alive.current || requestId !== backupsRequest.current) return;
      setBackups(Array.isArray(items) ? items : []);
    } catch (listErr) {
      if (!alive.current || requestId !== backupsRequest.current) return;
      setBackupsErrorKey(listErr?.code ? getBackupErrorKey(listErr) : 'config.data.backups.listError');
    } finally {
      if (alive.current && requestId === backupsRequest.current) {
        setBackupsLoading(false);
      }
    }
  }, []);

  const scanInstalledPlayers = useCallback(async (showSpinner = false) => {
    const requestId = ++installedScanRequest.current;
    if (showSpinner) setIsScanningPlayers(true);
    try {
      const detected = await detectInstalledPlayers();
      if (!alive.current || requestId !== installedScanRequest.current) return;
      if (detected.length > 0 || showSpinner) {
        setInstalledPlayers(detected);
      }
      if (showSpinner) {
        setPlayerHintKey('config.playback.refreshDoneHint');
      }
    } catch (scanError) {
      console.error('[Configuration] Error escaneando reproductores instalados:', scanError);
      if (showSpinner && alive.current && requestId === installedScanRequest.current) {
        setPlayerHintKey('config.playback.refreshErrorHint');
      }
    } finally {
      if (alive.current && requestId === installedScanRequest.current) {
        setIsScanningPlayers(false);
      }
    }
  }, []);

  useEffect(() => {
    if (section.key === 'playback') {
      void scanInstalledPlayers(false);
    }
  }, [section.key, scanInstalledPlayers]);

  useEffect(() => {
    if (section.key === 'data') {
      void loadBackupsList();
    }
  }, [section.key, loadBackupsList]);

  useEffect(() => {
    if (section.key !== 'general') return;
    const requestId = ++autostartRequest.current;
    void getAutostartStatus()
      .then((status) => {
        if (!alive.current || requestId !== autostartRequest.current) return;
        autostartStatusRef.current = status;
        setAutostartStatus(status);
        if (!status?.supported) return;
        setState((previous) => {
          const nextBaseline = withAutostartBaseline(previous.baseline, status);
          if (nextBaseline === previous.baseline) {
            return previous;
          }
          return {
            baseline: nextBaseline,
            draft: reconcileSettingsDraft(previous.baseline, previous.draft, nextBaseline),
          };
        });
      })
      .catch(() => {});
  }, [section.key]);

  useEffect(() => {
    if (section.key !== 'about' || appVersionStatus !== 'idle') return undefined;
    let active = true;
    Promise.resolve(getVersion())
      .then((version) => {
        if (!active) return;
        const normalized = typeof version === 'string' ? version.trim() : '';
        if (normalized) {
          setAppVersion(normalized);
          setAppVersionStatus('ready');
        } else {
          setAppVersionStatus('unavailable');
        }
      })
      .catch((versionError) => {
        console.error('[Configuration] No se pudo obtener la versión de la aplicación:', versionError);
        if (active) setAppVersionStatus('unavailable');
      });
    return () => {
      active = false;
    };
  }, [section.key, appVersionStatus]);

  useEffect(() => {
    if (section.key !== 'about') {
      setAboutLinkError(null);
    }
  }, [section.key]);

  useEffect(() => {
    const nextBaseline = withAutostartBaseline(
      projectSettings(data.settings),
      autostartStatusRef.current,
    );
    setState((previous) => ({
      baseline: nextBaseline,
      draft: reconcileSettingsDraft(previous.baseline, previous.draft, nextBaseline),
    }));
  }, [data.settings]);

  useEffect(() => {
    if (isResolvingPlayer) return;
    if (draft.playerConfig) {
      const nextKey = normalizePlayerKey(
        draft.playerConfig.key || getPlayerKeyFromProcessName(draft.playerConfig.processName),
      );
      setPlayerKey(nextKey);
      const otherOpt = getDetectedOtherPlayerOption(draft.playerConfig);
      if (otherOpt) setSessionOtherPlayer(otherOpt);
      return;
    }
    const hasPlayerPatch = 'playerConfig' in getSettingsPatch(state.baseline, draft);
    const initialKey = getInitialPlayerSelection(data.settings);
    setPlayerKey(!hasPlayerPatch && isSupportedTelemetryPlayer(initialKey) ? initialKey : 'other');
  }, [draft, state.baseline, data.settings, isResolvingPlayer]);

  useEffect(() => {
    if (guard.transitionPending || focusedLocation.current === location.key) return;
    focusedLocation.current = location.key;
    if (location.hash === '#ratings') {
      const heading = document.getElementById('ratings');
      heading?.focus({ preventScroll: true });
      heading?.scrollIntoView?.({ block: 'start', behavior: 'auto' });
    }
    else if (location.hash === '#playback') document.getElementById('player-select')?.focus();
  }, [location.hash, location.key, guard.transitionPending]);

  const change = (key, value) => {
    if (disabled) return;
    setState((previous) => ({ ...previous, draft: { ...previous.draft, [key]: value } }));
    setError('');
    setNoticeKey('');
  };

  const chooseSection = (key, focus = false) => {
    const params = new URLSearchParams(location.search);
    params.set('section', key);
    navigate({ pathname: location.pathname, search: `?${params}`, hash: '' }, { replace: true, preventScrollReset: true });
    if (focus) requestAnimationFrame(() => headingRef.current?.focus());
  };

  const discard = useCallback(() => {
    playerRequest.current += 1;
    setIsResolvingPlayer(false);
    const baseline = withAutostartBaseline(
      projectSettings(dataRef.current.settings),
      autostartStatusRef.current,
    );
    const nextState = { baseline, draft: baseline };
    stateRef.current = nextState;
    setState(nextState);
    setSessionOtherPlayer(getDetectedOtherPlayerOption(baseline.playerConfig));
    setPlayerHintKey('');
    setError('');
    setNoticeKey('config.messages.discarded');
    setShowFansubModal(false);
    setNewCriterionName('');
  }, []);

  const save = useCallback(() => {
    if (savePromise.current) return savePromise.current;
    const snapshot = stateRef.current;
    const invalid = validateSettingsDraft(snapshot.draft);
    if (invalid) {
      setError(invalid.message);
      return Promise.resolve(false);
    }
    const patch = getSettingsPatch(snapshot.baseline, snapshot.draft);
    if (!Object.keys(patch).length) return Promise.resolve(true);
    setIsSaving(true);
    setError('');
    setNoticeKey('');
    savePromise.current = (async () => {
      try {
        let updatedAutostart = null;
        let effectivePatch = patch;
        if ('startWithWindows' in patch || 'startMinimized' in patch) {
          const nextEnabled =
            'startWithWindows' in patch
              ? Boolean(patch.startWithWindows)
              : Boolean(snapshot.baseline.startWithWindows);
          const nextMinimized =
            'startMinimized' in patch
              ? Boolean(patch.startMinimized)
              : Boolean(snapshot.baseline.startMinimized);
          try {
            updatedAutostart = await setAutostartConfig({
              enabled: nextEnabled,
              minimized: nextMinimized,
            });
          } catch {
            if (alive.current) setError(t('config.general.autostartSaveError'));
            return false;
          }
          effectivePatch = {
            ...patch,
            startWithWindows: nextEnabled,
            startMinimized: nextMinimized,
          };
        }
        let persisted;
        try {
          await setSettings((latest) => {
            persisted = applySettingsPatch(latest, effectivePatch, dataRef.current.folderPath);
            return persisted;
          });
        } catch (settingsErr) {
          if (updatedAutostart) {
            await setAutostartConfig({
              enabled: Boolean(snapshot.baseline.startWithWindows),
              minimized: Boolean(snapshot.baseline.startMinimized),
            }).catch(() => {});
          }
          throw settingsErr;
        }
        if (!alive.current) return true;
        if (updatedAutostart) {
          autostartStatusRef.current = updatedAutostart;
          setAutostartStatus(updatedAutostart);
        }
        if ('uiLanguage' in patch) {
          await setUiLanguage(persisted?.uiLanguage);
        }
        const baseline = withAutostartBaseline(
          projectSettings(persisted),
          updatedAutostart || autostartStatusRef.current,
        );
        const nextState = { baseline, draft: baseline };
        stateRef.current = nextState;
        setState(nextState);
        setSessionOtherPlayer(getDetectedOtherPlayerOption(baseline.playerConfig));
        setNoticeKey('config.messages.saved');
        if (('backupEnabled' in patch || 'backupFrequency' in patch) && persisted?.backup?.enabled) {
          void runScheduledBackupIfDue()
            .then((result) => {
              if (alive.current && result?.status === 'created') {
                void loadBackupsList();
              }
            })
            .catch(() => {});
        }
        return true;
      } catch {
        if (alive.current) setError(t('config.messages.saveError'));
        return false;
      } finally {
        savePromise.current = null;
        if (alive.current) setIsSaving(false);
      }
    })();
    return savePromise.current;
  }, [setSettings, t, loadBackupsList]);

  const guardRef = useRef(null);
  guardRef.current = {
    isDirty: () => Object.keys(getSettingsPatch(stateRef.current.baseline, stateRef.current.draft)).length > 0,
    save,
    discard,
    setExitPending,
    isBusy: () =>
      busy ||
      showFansubModal ||
      showClearModal ||
      showExportModal ||
      Boolean(restoreInspection) ||
      Boolean(deleteBackupTarget),
  };
  useEffect(() => registerConfigGuard({
    blocksNavigation: (nextLocation) => !isConfigPath(nextLocation.pathname),
    isDirty: () => guardRef.current.isDirty(),
    save: () => guardRef.current.save(),
    discard: () => guardRef.current.discard(),
    setExitPending: (pending) => guardRef.current.setExitPending(pending),
    isBusy: () => guardRef.current.isBusy(),
  }), [registerConfigGuard]);

  const resolvePlayer = async (key, manual = false, detectDefault = false) => {
    if (disabled) return;
    const requestId = ++playerRequest.current;
    setIsResolvingPlayer(true);
    setPlayerHintKey('config.playback.searchingHint');
    const current = () => alive.current && requestId === playerRequest.current;
    try {
      let result;
      if (!manual && isSupportedTelemetryPlayer(key)) result = await detectKnownPlayer(key);
      if (detectDefault) result = await detectDefaultVideoPlayer();
      if (!current()) return;
      if (!result?.executablePath) {
        const path = await selectPlayerExecutable();
        if (!current()) return;
        if (!path) { setPlayerHintKey('config.playback.selectionCancelledHint'); return; }
        result = { key, executablePath: path, source: 'manual' };
      }
      const config = buildPlayerConfig({ ...result, source: result.source || 'detected' });
      setState((previous) => ({ ...previous, draft: { ...previous.draft, playerConfig: config } }));
      setPlayerKey(config.key);
      const otherOpt = getDetectedOtherPlayerOption(config);
      if (otherOpt) setSessionOtherPlayer(otherOpt);
      setPlayerHintKey('config.playback.playerSelectedHint');
      setError('');
      setNoticeKey('');
    } catch {
      if (current()) setPlayerHintKey('config.playback.playerErrorHint');
    } finally { if (current()) setIsResolvingPlayer(false); }
  };

  const changeFolder = async () => {
    if (disabled) return;
    setIsChangingFolder(true);
    setError('');
    try {
      const path = await selectFolder();
      if (!alive.current || !path) return;
      await setFolderPath(path);
      if (alive.current) setNoticeKey('config.library.folderUpdated');
    } catch {
      if (alive.current) setError(t('config.library.folderError'));
    } finally { if (alive.current) setIsChangingFolder(false); }
  };

  const clearData = async () => {
    if (clearing.current) return;
    clearing.current = true;
    setIsClearing(true);
    try {
      await clearAllData();
      discard();
      setShowClearModal(false);
      navigate('/');
    } catch (cause) {
      clearing.current = false;
      setShowClearModal(false);
      setError(cause?.code === 'partial_reset'
        ? cause.completed?.main === true
          ? cause.message
          : t('config.data.partialResetError')
        : t('config.data.clearError'));
    } finally { if (alive.current) setIsClearing(false); }
  };

  const addCriterion = () => {
    const name = newCriterionName.trim();
    if (!name) return;
    if (draft.diaryCriteria.some((criterion) => criterion.name.trim().toLocaleLowerCase() === name.toLocaleLowerCase())) {
      setError(t('config.diary.duplicateCriterionError'));
      return;
    }
    change('diaryCriteria', [...draft.diaryCriteria, { id: `crit_${Date.now()}`, name }]);
    setNewCriterionName('');
  };

  const playerHint = playerHintKey ? t(playerHintKey) : '';
  const notice = noticeKey ? t(noticeKey) : '';
  const resolutionOptions = (!SUPPORTED_RESOLUTIONS.includes(draft.resolution) && draft.resolution
    ? [draft.resolution, ...SUPPORTED_RESOLUTIONS]
    : SUPPORTED_RESOLUTIONS
  ).map((resolution) => ({ value: resolution, label: resolution || t('config.torrents.resolutionNone') }));

  const hasFolder = Boolean(data.folderPath);
  const hasPlayer = Boolean(draft.playerConfig?.executablePath);
  const isTelemetryOption = isSupportedTelemetryPlayer(playerKey);
  const hasTelemetry = hasPlayer && isTelemetryOption;
  const currentOtherOption = getDetectedOtherPlayerOption(draft.playerConfig);
  const otherPlayerOptions = useMemo(() => {
    const base = buildInstalledOtherPlayerOptions(installedPlayers, draft.playerConfig);
    if (
      sessionOtherPlayer &&
      !base.some((item) => item.key === sessionOtherPlayer.key)
    ) {
      return [...base, sessionOtherPlayer];
    }
    return base;
  }, [installedPlayers, draft.playerConfig, sessionOtherPlayer]);
  const selectedPlayerOptionValue = isTelemetryOption
    ? playerKey
    : currentOtherOption
      ? currentOtherOption.key
      : 'other';

  const handlePlayerSelectChange = (selectedKey) => {
    if (disabled) return;
    const pickedOther = otherPlayerOptions.find((item) => item.key === selectedKey);
    if (pickedOther) {
      if (
        draft.playerConfig &&
        !isSupportedTelemetryPlayer(playerKey) &&
        draft.playerConfig.executablePath === pickedOther.playerConfig.executablePath
      ) {
        return;
      }
      setState((previous) => ({
        ...previous,
        draft: { ...previous.draft, playerConfig: pickedOther.playerConfig },
      }));
      setPlayerKey(pickedOther.playerConfig.key);
      setPlayerHintKey('config.playback.playerSelectedHint');
      setError('');
      setNoticeKey('');
      return;
    }
    void resolvePlayer(selectedKey, selectedKey === 'other');
  };
  const librarySeriesCount = Object.keys(data.myAnimes || {}).length;
  const exportSummary = useMemo(() => summarizeMalExportableAnimes(data.myAnimes), [data.myAnimes]);
  const latestAutoBackup = useMemo(
    () => backups.find((item) => item.reason === 'auto') || null,
    [backups],
  );
  const autoRetentionCap = getAutoRetentionLimit(draft.backupFrequency);

  const handleSaveBackupFile = async () => {
    if (disabled || exportingBackupRef.current) return;
    exportingBackupRef.current = true;
    setIsExportingBackup(true);
    setBackupFeedback(null);
    try {
      await flushPendingWrites?.().catch(() => {});
      const result = await exportBackupFile();
      if (!alive.current || !result) return;
      setBackupFeedback({
        tone: 'success',
        key: 'config.data.backups.saveSuccess',
        params: { path: formatDisplayPath(result.path) },
      });
    } catch (saveErr) {
      if (alive.current) {
        setBackupFeedback({
          tone: 'error',
          key: getBackupErrorKey(saveErr),
        });
      }
    } finally {
      exportingBackupRef.current = false;
      if (alive.current) setIsExportingBackup(false);
    }
  };

  const handlePickBackupFile = async (allowOnLoadError = false) => {
    const isBlocked = allowOnLoadError ? recoveryDisabled : disabled;
    if (isBlocked || pickingBackupRef.current) return;
    pickingBackupRef.current = true;
    setIsPickingBackup(true);
    setBackupFeedback(null);
    setRestoreModalErrorKey('');
    try {
      const inspection = await pickAndInspectBackupFile();
      if (!alive.current || !inspection) return;
      setRestoreInspection(inspection);
    } catch (pickErr) {
      if (alive.current) {
        setBackupFeedback({
          tone: 'error',
          key: getBackupErrorKey(pickErr),
        });
      }
    } finally {
      pickingBackupRef.current = false;
      if (alive.current) setIsPickingBackup(false);
    }
  };

  const handleInspectLocalBackup = async (backupId) => {
    if (disabled || !backupId || inspectingBackupRef.current) return;
    inspectingBackupRef.current = true;
    setIsInspectingBackupId(backupId);
    setBackupFeedback(null);
    setRestoreModalErrorKey('');
    try {
      const inspection = await inspectLocalBackup(backupId);
      if (!alive.current) return;
      setRestoreInspection(inspection);
    } catch (inspectErr) {
      if (alive.current) {
        setBackupFeedback({
          tone: 'error',
          key: getBackupErrorKey(inspectErr),
        });
      }
    } finally {
      inspectingBackupRef.current = false;
      if (alive.current) setIsInspectingBackupId('');
    }
  };

  const handleOpenBackupsFolder = async () => {
    if (disabled) return;
    try {
      await openBackupsFolder();
    } catch (openErr) {
      if (alive.current) {
        setBackupFeedback({
          tone: 'error',
          key: getBackupErrorKey(openErr),
        });
      }
    }
  };

  const handleConfirmRestoreBackup = async () => {
    if (
      !restoreInspection ||
      restoringBackupRef.current ||
      typeof restoreFromBackup !== 'function'
    ) {
      return;
    }
    const source =
      restoreInspection.source === 'external'
        ? { kind: 'external', path: restoreInspection.filePath }
        : { kind: 'local', backupId: restoreInspection.backupId };

    restoringBackupRef.current = true;
    setIsRestoringBackup(true);
    setRestoreModalErrorKey('');
    try {
      const result = await restoreFromBackup(source);
      if (!alive.current) return;
      const restoredSettings =
        result?.restoredSettings ?? getLatestStoreSnapshot?.()?.settings ?? dataRef.current.settings;
      const restoredBaseline = projectSettings(restoredSettings);
      const nextState = { baseline: restoredBaseline, draft: restoredBaseline };
      stateRef.current = nextState;
      setState(nextState);
      setSessionOtherPlayer(getDetectedOtherPlayerOption(restoredBaseline.playerConfig));
      setPlayerHintKey('');
      setNewCriterionName('');
      setError('');
      setNoticeKey('');
      setRestoreInspection(null);
      setRestoreModalErrorKey('');
      const count = result?.summary?.seriesCount ?? 0;
      const missingFolder = Boolean(result?.restoredFolderPath && !result?.folderPathExists);
      setBackupFeedback({
        tone: missingFolder ? 'warning' : 'success',
        key: missingFolder
          ? 'config.data.backups.restoreSuccessWithMissingFolder'
          : 'config.data.backups.restoreSuccess',
        params: missingFolder
          ? { count, path: formatDisplayPath(result.restoredFolderPath) }
          : { count },
      });
      void loadBackupsList();
    } catch (restoreErr) {
      if (alive.current) {
        setRestoreModalErrorKey(getBackupErrorKey(restoreErr));
      }
    } finally {
      restoringBackupRef.current = false;
      if (alive.current) setIsRestoringBackup(false);
    }
  };

  const handleConfirmDeleteBackup = async () => {
    if (!deleteBackupTarget || deletingBackupRef.current) return;
    deletingBackupRef.current = true;
    setIsDeletingBackup(true);
    try {
      await deleteLocalBackup(deleteBackupTarget.id);
      if (!alive.current) return;
      setDeleteBackupTarget(null);
      void loadBackupsList();
    } catch (delErr) {
      if (alive.current) {
        setDeleteBackupTarget(null);
        setBackupFeedback({
          tone: 'error',
          key: getBackupErrorKey(delErr),
        });
      }
    } finally {
      deletingBackupRef.current = false;
      if (alive.current) setIsDeletingBackup(false);
    }
  };

  const handleOpenExportModal = () => {
    if (disabled || exportSummary.totalCount === 0) return;
    setExportModalError('');
    setMalIdCheckFeedback(null);
    setExportSavedResult(null);
    setShowExportModal(true);
  };

  const handleRefreshSkippedMalIds = async (skippedItems) => {
    if (disabled || checkingMalIdsRef.current || typeof setMyAnimes !== 'function') return;
    const anilistIds = [...new Set((skippedItems || []).map((item) => item.anilistId).filter(Boolean))];
    if (anilistIds.length === 0) return;

    checkingMalIdsRef.current = true;
    setIsCheckingMalIds(true);
    setMalIdCheckFeedback(null);

    try {
      const { results, partial } = await fetchConfirmedMalIdsByAniListIds(anilistIds);
      if (!alive.current) return;

      let outcome = { resolvedCount: 0, stillMissingCount: 0, changed: false };
      await setMyAnimes((previous) => {
        outcome = applyConfirmedMalIdsToMyAnimes(previous, results);
        return outcome.nextMyAnimes;
      });
      if (!alive.current) return;

      if (partial) {
        setMalIdCheckFeedback({
          tone: outcome.resolvedCount > 0 ? 'status' : 'error',
          message: t('config.data.exportCheckIdsPartial', { resolved: outcome.resolvedCount }),
        });
      } else if (outcome.resolvedCount > 0) {
        setMalIdCheckFeedback({
          tone: 'status',
          message: t('config.data.exportCheckIdsResolved', { count: outcome.resolvedCount }),
        });
      } else {
        setMalIdCheckFeedback({
          tone: 'status',
          message: t('config.data.exportCheckIdsNoneFound'),
        });
      }
    } catch (checkErr) {
      console.error('[Configuration] Error verificando IDs MAL en AniList:', checkErr);
      if (alive.current) {
        setMalIdCheckFeedback({
          tone: 'error',
          message: t('config.data.exportCheckIdsError'),
        });
      }
    } finally {
      checkingMalIdsRef.current = false;
      if (alive.current) setIsCheckingMalIds(false);
    }
  };

  const handleOpenImportPage = async (url) => {
    try {
      await openUrl(url);
    } catch (openErr) {
      console.error('[Configuration] No se pudo abrir el importador externo:', openErr);
    }
  };

  const handleOpenAboutLink = async (url, group = 'links') => {
    if (openingAboutUrl) return;
    setOpeningAboutUrl(url);
    setAboutLinkError(null);
    try {
      await openUrl(url);
    } catch (openErr) {
      console.error('[Configuration] No se pudo abrir el enlace externo:', openErr);
      if (alive.current) {
        setAboutLinkError({ group, message: t('config.about.openLinkError') });
      }
    } finally {
      if (alive.current) {
        setOpeningAboutUrl('');
      }
    }
  };

  const handleConfirmMalExport = async (plan, options = {}) => {
    if (disabled || exportingRef.current) return;
    const xml = serializeMalExportXml(plan);
    if (!xml || plan.exportedCount === 0) {
      setExportModalError(t('config.data.exportPreviewNoExportableHint'));
      return;
    }

    exportingRef.current = true;
    setIsExporting(true);
    setExportModalError('');
    setExportFeedback(null);
    setError('');
    setNoticeKey('');

    try {
      const response = await exportMalXmlFile({
        defaultFileName: buildMalExportFilename(),
        xmlContent: xml,
      });
      if (!alive.current || response?.status !== 'saved') return;

      const exportedAt = new Date().toISOString();
      const scope = options?.scope;
      const shouldUpdateLastExport = scope === 'all' || scope === 'sinceLastExport';
      const normalizedRounding = normalizeMalScoreRounding(options?.scoreRounding);
      try {
        await setSettings((latest) => {
          const nextSnapshot = shouldUpdateLastExport
            ? buildMalExportSnapshot(plan, latest?.lastMalXmlExportSnapshot, {
                merge: scope === 'sinceLastExport',
                myAnimes: data.myAnimes,
              })
            : null;
          return {
            ...latest,
            malXmlScoreRounding: normalizedRounding,
            ...(shouldUpdateLastExport ? { lastMalXmlExportAt: exportedAt } : {}),
            ...(nextSnapshot ? { lastMalXmlExportSnapshot: nextSnapshot } : {}),
          };
        });
      } catch (persistError) {
        console.error('[Configuration] No se pudo guardar preferencias de exportación XML:', persistError);
      }
      if (!alive.current) return;

      const displayExportPath = formatDisplayPath(response.path);
      const savedText = t('config.data.exportSavedBase', {
        count: plan.exportedCount,
        path: displayExportPath,
      });
      const savedMessage = plan.skippedCount > 0
        ? t('config.data.exportSavedWithSkippedSummary', {
            savedText,
            skippedText: t('config.data.exportSkippedCount', { count: plan.skippedCount }),
          })
        : t('config.data.exportSavedSummary', { text: savedText });

      setExportSavedResult({
        exportedCount: plan.exportedCount,
        skippedCount: plan.skippedCount,
        path: displayExportPath,
      });
      setExportFeedback({ tone: 'success', message: savedMessage });
    } catch (exportErr) {
      console.error('[Configuration] Error exportando XML:', exportErr);
      if (alive.current) {
        setExportModalError(t('config.data.exportError'));
      }
    } finally {
      exportingRef.current = false;
      if (alive.current) setIsExporting(false);
    }
  };

  const playerStatusText = !hasPlayer
    ? t('config.playback.statusUnconfigured')
    : hasTelemetry
      ? t('config.playback.statusTelemetry')
      : t('config.playback.statusTimer');
  const playerStatusTone = !hasPlayer ? 'warn' : hasTelemetry ? 'good' : 'default';

  const activeGuide = openGuideSection === section.key ? section.key : null;

  return (
    <div className={styles.container}>
      {loading && <p className={styles.notice} role="status">{t('config.loadingPreferences')}</p>}
      {loadError && (
        <div className={styles.error} role="alert">
          <span>{t('config.loadError')}</span>
          <button type="button" className={styles.btnGhost} onClick={reloadStore}>{t('config.retryLoad')}</button>
          <button
            type="button"
            className={styles.btnSecondary}
            onClick={() => void handlePickBackupFile(true)}
            disabled={recoveryDisabled}
            aria-busy={isPickingBackup ? 'true' : undefined}
          >
            <RevertIcon size={16} aria-hidden="true" />
            <span>
              {isPickingBackup
                ? t('config.data.backups.pickingFileButton')
                : t('config.data.backups.restoreFileButton')}
            </span>
          </button>
        </div>
      )}
      {!guard.ready && (
        <div className={styles.notice} role={guard.error ? 'alert' : 'status'}>
          {guard.error ? (
            <>
              <span>{t('config.guardError')}</span>
              <button type="button" className={styles.btnGhost} onClick={guard.retry}>{t('common.retry')}</button>
            </>
          ) : (
            t('config.preparing')
          )}
        </div>
      )}
      {error && (
        <div className={styles.error} role="alert">
          <AlertCircleIcon size={16} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}
      {notice && <p className={styles.notice} role="status">{notice}</p>}
      {backupFeedback && (section.key !== 'data' || loadError) && (
        <p
          className={styles.backupFeedback}
          data-placement="top"
          data-tone={backupFeedback.tone}
          role={backupFeedback.tone === 'error' ? 'alert' : 'status'}
        >
          {t(backupFeedback.key, backupFeedback.params)}
        </p>
      )}

      <div className={styles.workspace}>
        <aside className={styles.sidebarCol}>
          <h1 className={styles.pageTitle}>{t('config.title')}</h1>
          <nav className={styles.menu} aria-label={t('config.navAria')}>
            {sections.map(({ key, title }) => {
              const needsAttention = (key === 'library' && !hasFolder) || (key === 'playback' && !hasPlayer);
              return (
                <button
                  key={key}
                  type="button"
                  className={styles.menuBtn}
                  aria-current={section.key === key ? 'page' : undefined}
                  onClick={() => chooseSection(key, true)}
                >
                  <span>{title}</span>
                  {needsAttention && (
                    <>
                      <span className={styles.navAttentionDot} aria-hidden="true" />
                      <span className={styles.visuallyHidden}> — {t('config.navNeedsSetup')}</span>
                    </>
                  )}
                </button>
              );
            })}
          </nav>
        </aside>

        <section className={styles.panel} aria-labelledby="config-section-title">
          <header className={styles.sectionHeader}>
            <div className={styles.sectionHeaderTop}>
              <h2 id="config-section-title" ref={headingRef} tabIndex={-1} className={styles.monumentalTitle}>
                {section.title}
              </h2>
              {GUIDE_SECTIONS.has(section.key) && (
                <GuideHelpTrigger
                  label={t('guides.common.openGuideAria')}
                  isActive={activeGuide === section.key}
                  onClick={() => setOpenGuideSection((prev) => (prev === section.key ? null : section.key))}
                />
              )}
            </div>
            <p className={styles.monumentalSub}>{section.description}</p>
          </header>

          {activeGuide === 'library' && (
            <div className={styles.guideWrap}>
              <ContextualGuide
                kicker={t('guides.library.kicker')}
                title={t('guides.library.title')}
                items={[
                  { title: t('guides.library.step1Title'), detail: t('guides.library.step1Desc') },
                  { title: t('guides.library.step2Title'), detail: t('guides.library.step2Desc') },
                  { title: t('guides.library.step3Title'), detail: t('guides.library.step3Desc') },
                ]}
                onClose={() => setOpenGuideSection(null)}
              />
            </div>
          )}

          {activeGuide === 'playback' && (
            <div className={styles.guideWrap}>
              <ContextualGuide
                kicker={t('guides.playback.kicker')}
                title={t('guides.playback.title')}
                items={[
                  { title: t('guides.playback.step1Title'), detail: t('guides.playback.step1Desc') },
                  { title: t('guides.playback.step2Title'), detail: t('guides.playback.step2Desc') },
                  { title: t('guides.playback.step3Title'), detail: t('guides.playback.step3Desc') },
                ]}
                links={[
                  { label: t('guides.playback.mpvLink'), url: 'https://mpv.io/installation/', domain: 'mpv.io' },
                  { label: t('guides.playback.mpcLink'), url: 'https://github.com/clsid2/mpc-hc/releases', domain: 'github.com' },
                ]}
                onClose={() => setOpenGuideSection(null)}
              />
            </div>
          )}

          {activeGuide === 'torrents' && (
            <div className={styles.guideWrap}>
              <ContextualGuide
                kicker={t('guides.torrents.kicker')}
                title={t('guides.torrents.title')}
                items={[
                  { title: t('guides.torrents.step1Title'), detail: t('guides.torrents.step1Desc') },
                  { title: t('guides.torrents.step2Title'), detail: t('guides.torrents.step2Desc') },
                  { title: t('guides.torrents.step3Title'), detail: t('guides.torrents.step3Desc') },
                ]}
                links={[
                  { label: t('guides.torrents.qbittorrentLink'), url: 'https://www.qbittorrent.org/download', domain: 'qbittorrent.org' },
                ]}
                onClose={() => setOpenGuideSection(null)}
              />
            </div>
          )}

          {section.key === 'about' ? (
            <div className={styles.settings}>
              <SettingsGroup
                title={t('config.about.appTitle')}
                description={t('config.about.appSummary')}
              >
                <div className={styles.dataSummaryStrip}>
                  <div className={styles.dataMetric}>
                    <span className={styles.statLabel}>{t('config.about.versionLabel')}</span>
                    <strong className={styles.aboutVersionValue}>
                      {appVersionStatus === 'ready'
                        ? `v${appVersion}`
                        : appVersionStatus === 'unavailable'
                          ? t('config.about.versionUnavailable')
                          : t('config.about.versionLoading')}
                    </strong>
                  </div>
                  <div className={styles.dataMetric}>
                    <span className={styles.statLabel}>{t('config.about.authorLabel')}</span>
                    <span className={styles.aboutMetricValue}>Zorieldev</span>
                  </div>
                  <div className={styles.dataMetric}>
                    <span className={styles.statLabel}>{t('config.about.licenseLabel')}</span>
                    <span className={styles.aboutMetricValue}>GPL-3.0</span>
                  </div>
                </div>
                <p className={styles.aboutCopyright}>{t('config.about.copyrightLine')}</p>
              </SettingsGroup>

              <SettingsGroup
                title={t('config.about.updatesTitle')}
                description={t('config.about.updatesDesc')}
                statusText={
                  updater?.status === 'available'
                    ? t('config.about.updatesStatusAvailable', { version: updater.availableUpdate?.version })
                    : updater?.status === 'up-to-date'
                      ? t('config.about.updatesStatusUpToDate')
                      : updater?.status === 'checking'
                        ? t('config.about.updatesStatusChecking')
                        : undefined
                }
                statusTone={
                  updater?.status === 'available'
                    ? 'warn'
                    : updater?.status === 'up-to-date'
                      ? 'good'
                      : undefined
                }
              >
                <div className={styles.updateRow}>
                  <p
                    className={styles.updateSummary}
                    role={updater && updater.status !== 'idle' && updater.status !== 'error' ? 'status' : undefined}
                  >
                    {updater?.status === 'available'
                      ? t('config.about.updatesAvailableSummary', { version: updater.availableUpdate?.version })
                      : updater?.status === 'up-to-date'
                        ? t('config.about.updatesUpToDateSummary')
                        : updater?.status === 'checking'
                          ? t('config.about.updatesCheckingSummary')
                          : t('config.about.updatesIdleSummary')}
                  </p>
                  <div className={styles.buttonRow}>
                    <button
                      type="button"
                      className={styles.btnSecondary}
                      onClick={() => void updater?.checkNow()}
                      disabled={!updater || updater.status === 'checking'}
                    >
                      <RefreshIcon size={15} aria-hidden="true" />
                      <span>
                        {updater?.status === 'checking'
                          ? t('config.about.updatesCheckingButton')
                          : t('config.about.updatesCheckButton')}
                      </span>
                    </button>
                    {updater?.availableUpdate && (
                      <button
                        type="button"
                        className={styles.primaryButton}
                        onClick={updater.openUpdateModal}
                      >
                        <DownloadIcon size={15} aria-hidden="true" />
                        <span>{t('config.about.updatesOpenButton')}</span>
                      </button>
                    )}
                  </div>
                </div>
                {updater?.status === 'error' && updater.errorMessage && (
                  <p className={styles.exportError} role="alert">
                    {updater.errorMessage}
                  </p>
                )}
              </SettingsGroup>

              <SettingsGroup
                title={t('config.about.linksTitle')}
                description={t('config.about.linksDesc')}
              >
                <div className={styles.buttonRow}>
                  <button
                    type="button"
                    className={styles.btnSecondary}
                    onClick={() => handleOpenAboutLink(ZOKU_GITHUB_URL, 'links')}
                    disabled={openingAboutUrl === ZOKU_GITHUB_URL}
                  >
                    <LinkIcon size={15} aria-hidden="true" />
                    <span>{t('config.about.githubButton')}</span>
                  </button>
                  <button
                    type="button"
                    className={styles.btnGhost}
                    onClick={() => handleOpenAboutLink(ZOKU_X_URL, 'links')}
                    disabled={openingAboutUrl === ZOKU_X_URL}
                  >
                    <LinkIcon size={15} aria-hidden="true" />
                    <span>{t('config.about.xButton')}</span>
                  </button>
                  <button
                    type="button"
                    className={styles.btnGhost}
                    onClick={() => handleOpenAboutLink(ZOKU_LICENSE_URL, 'links')}
                    disabled={openingAboutUrl === ZOKU_LICENSE_URL}
                  >
                    <LinkIcon size={15} aria-hidden="true" />
                    <span>{t('config.about.licenseButton')}</span>
                  </button>
                </div>
                {aboutLinkError?.group === 'links' && (
                  <p className={styles.exportError} role="alert">
                    {aboutLinkError.message}
                  </p>
                )}
              </SettingsGroup>

              <SettingsGroup
                title={t('config.about.attributionsTitle')}
                description={t('config.about.attributionsDesc')}
              >
                <ul className={styles.attributionList}>
                  <li className={styles.attributionItem}>
                    <div className={styles.attributionCopy}>
                      <span className={styles.attributionName}>AniList</span>
                      <p className={styles.attributionDesc}>{t('config.about.anilistDesc')}</p>
                    </div>
                    <button
                      type="button"
                      className={styles.btnGhost}
                      aria-label={t('config.about.openExternalAria', { name: 'AniList' })}
                      onClick={() => handleOpenAboutLink(ANILIST_HOME_URL, 'attributions')}
                      disabled={openingAboutUrl === ANILIST_HOME_URL}
                    >
                      <LinkIcon size={15} aria-hidden="true" />
                      <span>{t('config.about.visitButton')}</span>
                    </button>
                  </li>
                  <li className={styles.attributionItem}>
                    <div className={styles.attributionCopy}>
                      <span className={styles.attributionName}>Nyaa</span>
                      <p className={styles.attributionDesc}>{t('config.about.nyaaDesc')}</p>
                    </div>
                    <button
                      type="button"
                      className={styles.btnGhost}
                      aria-label={t('config.about.openExternalAria', { name: 'Nyaa' })}
                      onClick={() => handleOpenAboutLink(NYAA_HOME_URL, 'attributions')}
                      disabled={openingAboutUrl === NYAA_HOME_URL}
                    >
                      <LinkIcon size={15} aria-hidden="true" />
                      <span>{t('config.about.visitButton')}</span>
                    </button>
                  </li>
                  <li className={styles.attributionItem}>
                    <div className={styles.attributionCopy}>
                      <span className={styles.attributionName}>{t('config.about.stackName')}</span>
                      <p className={styles.attributionDesc}>{t('config.about.stackDesc')}</p>
                    </div>
                  </li>
                </ul>
                {aboutLinkError?.group === 'attributions' && (
                  <p className={styles.exportError} role="alert">
                    {aboutLinkError.message}
                  </p>
                )}
                <p className={styles.groupFootNote}>{t('config.about.disclaimer')}</p>
              </SettingsGroup>
            </div>
          ) : (
          <fieldset className={styles.settings} disabled={disabled} aria-busy={busy}>
            <legend className={styles.visuallyHidden}>{t('config.fieldsetLegend', { section: section.title })}</legend>

            {section.key === 'general' && (
              <>
                <SettingsGroup title={t('config.general.cardAppearance')}>
                  <SettingRow
                    id="ui-language"
                    labelId="ui-language-label"
                    title={t('config.general.uiLanguageTitle')}
                    description={t('config.general.uiLanguageDesc')}
                  >
                    <SettingsSegmented
                      id="ui-language"
                      value={draft.uiLanguage}
                      onChange={(value) => change('uiLanguage', value)}
                      options={[
                        { value: 'es', label: t('config.general.uiLanguageEs') },
                        { value: 'en', label: t('config.general.uiLanguageEn') },
                      ]}
                    />
                  </SettingRow>

                  <SettingRow
                    id="title-language"
                    labelId="title-language-label"
                    title={t('config.general.titleLanguageTitle')}
                    description={t('config.general.titleLanguageDesc')}
                    note={(
                      <span className={styles.exampleHint}>
                        {t('config.general.titleLanguageExampleLabel')}{' '}
                        <strong>
                          {draft.titleLanguage === 'english' ? 'Attack on Titan' : 'Shingeki no Kyojin'}
                        </strong>
                      </span>
                    )}
                  >
                    <SettingsSegmented
                      id="title-language"
                      value={draft.titleLanguage}
                      onChange={(value) => change('titleLanguage', value)}
                      options={[
                        { value: 'romaji', label: t('welcome.titleLang.romaji') },
                        { value: 'english', label: t('welcome.titleLang.english') },
                      ]}
                    />
                  </SettingRow>

                  <SettingsSwitch
                    id="group-history-episodes"
                    title={t('config.general.groupHistoryTitle')}
                    description={t('config.general.groupHistoryDesc')}
                    checked={draft.groupHistoryEpisodes}
                    onChange={(value) => change('groupHistoryEpisodes', value)}
                  />
                </SettingsGroup>

                <SettingsGroup title={t('config.general.cardSystem')}>
                  <SettingRow
                    id="close-behavior"
                    labelId="close-behavior-label"
                    title={t('config.general.closeBehaviorTitle')}
                    description={t('config.general.closeBehaviorDesc')}
                    note={<span>{t('config.general.closeHelp')}</span>}
                  >
                    <SettingsSegmented
                      id="close-behavior"
                      value={draft.closeBehavior}
                      onChange={(value) => change('closeBehavior', value)}
                      options={[
                        { value: 'tray', label: t('config.general.closeTray') },
                        { value: 'exit', label: t('config.general.closeExit') },
                      ]}
                    />
                  </SettingRow>

                  <SettingsSwitch
                    id="start-with-windows"
                    title={t('config.general.startWithWindowsTitle')}
                    description={
                      autostartStatus?.disabledBySystem
                        ? t('config.general.autostartDisabledBySystem')
                        : t('config.general.startWithWindowsDesc')
                    }
                    descriptionTone={autostartStatus?.disabledBySystem ? 'warn' : 'default'}
                    checked={draft.startWithWindows}
                    onChange={(value) => change('startWithWindows', value)}
                  />

                  {draft.startWithWindows && (
                    <div className={styles.subGroup}>
                      <SettingsSwitch
                        id="start-minimized"
                        title={t('config.general.startMinimizedTitle')}
                        description={t('config.general.startMinimizedDesc')}
                        checked={draft.startMinimized}
                        onChange={(value) => change('startMinimized', value)}
                      />
                    </div>
                  )}
                </SettingsGroup>

                <SettingsGroup title={t('config.general.cardIntegrations')}>
                  <SettingsSwitch
                    id="discord-rpc-enabled"
                    title={t('config.general.discordRpcTitle')}
                    description={t('config.general.discordRpcDesc')}
                    checked={draft.discordRpcEnabled}
                    onChange={(value) => change('discordRpcEnabled', value)}
                  />

                  {draft.discordRpcEnabled && (
                    <div className={styles.subGroup}>
                      <SettingsSwitch
                        id="discord-rpc-privacy"
                        title={t('config.general.discordRpcPrivacyTitle')}
                        description={t('config.general.discordRpcPrivacyDesc')}
                        checked={draft.discordRpcPrivacyMode}
                        onChange={(value) => change('discordRpcPrivacyMode', value)}
                      />
                    </div>
                  )}
                </SettingsGroup>
              </>
            )}

            {section.key === 'library' && (
              <>
                <SettingsGroup
                  title={t('config.library.folderTitle')}
                  description={t('config.library.folderDesc')}
                  statusText={hasFolder ? t('config.library.statusActive') : t('config.library.statusPending')}
                  statusTone={hasFolder ? 'good' : 'warn'}
                >
                  <div className={styles.monoStrip}>
                    <div className={styles.stripLead}>
                      <FolderIcon size={16} className={styles.pathIcon} aria-hidden="true" />
                      <span className={styles.pathValue} data-empty={hasFolder ? 'false' : 'true'}>
                        {formatDisplayPath(data.folderPath) || t('config.library.noFolder')}
                      </span>
                    </div>
                    <button type="button" className={styles.btnSecondary} onClick={changeFolder}>
                      {isChangingFolder
                        ? t('config.library.changingFolder')
                        : hasFolder
                          ? t('config.library.changeFolder')
                          : t('config.library.selectFolder')}
                    </button>
                  </div>
                  <p className={styles.groupFootNote}>{t('config.library.folderImmediateHelp')}</p>
                </SettingsGroup>

                <SettingsGroup title={t('config.library.cardBehavior')}>
                  <SettingsSwitch
                    id="remember-library"
                    title={t('config.library.rememberViewTitle')}
                    description={draft.rememberViewAndSort ? t('config.library.rememberViewDesc') : t('config.library.rememberViewOffHelp')}
                    checked={draft.rememberViewAndSort}
                    onChange={(value) => change('rememberViewAndSort', value)}
                  />
                  <SettingsSwitch
                    id="delete-to-trash"
                    title={t('config.library.trashTitle')}
                    description={draft.deleteToTrash ? t('config.library.trashDesc') : t('config.library.trashOffHelp')}
                    descriptionTone={draft.deleteToTrash ? 'default' : 'warn'}
                    checked={draft.deleteToTrash}
                    onChange={(value) => change('deleteToTrash', value)}
                  />
                  <SettingsSwitch
                    id="completion-cleanup"
                    title={t('config.library.completionCleanupTitle')}
                    description={
                      draft.completionCleanupPrompt !== 'never'
                        ? t('config.library.completionCleanupDesc')
                        : t('config.library.completionCleanupOffHelp')
                    }
                    checked={draft.completionCleanupPrompt !== 'never'}
                    onChange={(checked) => change('completionCleanupPrompt', checked ? 'all' : 'never')}
                  />
                </SettingsGroup>
              </>
            )}

            {section.key === 'playback' && (
              <>
                <SettingsGroup
                  id="playback"
                  title={t('config.playback.playerTitle')}
                  description={t('config.playback.playerDesc')}
                  statusText={playerStatusText}
                  statusTone={playerStatusTone}
                  headerAction={
                    <Tooltip content={isScanningPlayers ? t('config.playback.searching') : t('config.playback.refreshPlayers')}>
                      <button
                        type="button"
                        className={styles.refreshActionBtn}
                        aria-label={t('config.playback.refreshPlayers')}
                        aria-disabled={disabled || isScanningPlayers}
                        onClick={() => {
                          if (!disabled && !isScanningPlayers) void scanInstalledPlayers(true);
                        }}
                      >
                        <RefreshIcon size={15} className={isScanningPlayers ? styles.spin : undefined} />
                      </button>
                    </Tooltip>
                  }
                >
                  <SettingRow
                    id="player-select"
                    title={t('config.playback.playerLabel')}
                    description={
                      playerKey === 'mpv'
                        ? t('config.playback.mpvHelp')
                        : playerKey === 'mpc'
                          ? t('config.playback.mpcHelp')
                          : t('config.playback.otherHelp')
                    }
                  >
                    <ExternalPlayerSelect
                      id="player-select"
                      describedBy="player-select-description"
                      value={selectedPlayerOptionValue}
                      otherPlayers={otherPlayerOptions}
                      disabled={disabled}
                      onChange={handlePlayerSelectChange}
                    />
                  </SettingRow>

                  <div className={styles.playerBox}>
                    <div className={styles.monoStrip}>
                      <span className={styles.pathValue} data-empty={hasPlayer ? 'false' : 'true'}>
                        {formatDisplayPath(draft.playerConfig?.executablePath) || t('config.playback.noExecutable')}
                      </span>
                    </div>
                    <div className={styles.buttonRow}>
                      {isTelemetryOption ? (
                        <>
                          <button type="button" className={styles.btnSecondary} onClick={() => void resolvePlayer(playerKey)}>
                            {isResolvingPlayer ? t('config.playback.searching') : t('config.playback.detectPlayer')}
                          </button>
                          <button type="button" className={styles.btnGhost} onClick={() => void resolvePlayer('other', true)}>
                            {draft.playerConfig ? t('config.playback.changeExecutable') : t('config.playback.pickExecutable')}
                          </button>
                          {!draft.playerConfig && (
                            <button type="button" className={styles.btnGhost} onClick={() => void resolvePlayer('other', false, true)}>
                              {t('config.playback.detectDefault')}
                            </button>
                          )}
                        </>
                      ) : (
                        <>
                          <button type="button" className={styles.btnSecondary} onClick={() => void resolvePlayer('other', false, true)}>
                            {isResolvingPlayer ? t('config.playback.searching') : t('config.playback.detectDefault')}
                          </button>
                          <button type="button" className={styles.btnGhost} onClick={() => void resolvePlayer('other', true)}>
                            {draft.playerConfig ? t('config.playback.changeExecutable') : t('config.playback.pickExecutable')}
                          </button>
                        </>
                      )}
                      {draft.playerConfig && (
                        <button
                          type="button"
                          className={styles.btnDangerGhost}
                          onClick={() => {
                            change('playerConfig', null);
                            setSessionOtherPlayer(null);
                            setPlayerHintKey('');
                          }}
                        >
                          {t('config.playback.removePlayer')}
                        </button>
                      )}
                    </div>
                    <p className={styles.statusHint} role="status">
                      {playerHint || (!draft.playerConfig ? t('config.playback.needPlayerHint') : t('config.playback.playerPendingSaveHint'))}
                    </p>
                  </div>

                  {(playerKey === 'mpc' || invalidTelemetryPort || portRecovery) && (
                    <details className={styles.advanced} open={invalidTelemetryPort || portRecovery || undefined}>
                      <summary>{playerKey === 'mpc' ? t('config.playback.mpcTelemetrySummary') : t('config.playback.mpcSavedPortSummary')}</summary>
                      <p className={styles.mpcCopy}>
                        {t('config.playback.mpcInstructionsPrefix')} <strong>{t('config.playback.mpcInstructionsPath')}</strong>
                        {t('config.playback.mpcInstructionsMiddle')} <strong>13579</strong>.
                      </p>
                      <SettingRow
                        id="telemetry-port-mode"
                        labelId="telemetry-port-mode-label"
                        title={t('config.playback.telemetryPortModeTitle')}
                        description={t('config.playback.telemetryPortModeDesc')}
                      >
                        <SettingsSegmented
                          id="telemetry-port-mode"
                          value={draft.telemetryPortMode}
                          onChange={(value) => change('telemetryPortMode', value)}
                          options={[
                            { value: 'default', label: t('config.playback.telemetryPortDefault') },
                            { value: 'custom', label: t('config.playback.telemetryPortCustom') },
                          ]}
                        />
                      </SettingRow>
                      {draft.telemetryPortMode === 'custom' && (
                        <SettingRow
                          id="custom-telemetry-port"
                          title={t('config.playback.customTelemetryPortTitle')}
                          description={t('config.playback.customTelemetryPortDesc')}
                        >
                          <input
                            id="custom-telemetry-port"
                            className={styles.numberInput}
                            aria-describedby="custom-telemetry-port-description"
                            type="number"
                            min="1"
                            max="65535"
                            step="1"
                            value={draft.customTelemetryPort}
                            aria-invalid={invalidTelemetryPort}
                            onChange={(event) => change('customTelemetryPort', event.target.value)}
                          />
                        </SettingRow>
                      )}
                      <p className={styles.groupFootNote}>{t('config.playback.mpcFallbackHelp')}</p>
                    </details>
                  )}
                </SettingsGroup>

                <SettingsGroup title={t('config.playback.cardTracking')}>
                  <SettingRow
                    id="watch-marking"
                    labelId="watch-marking-label"
                    title={t('config.playback.watchMarkingTitle')}
                    description={t('config.playback.watchMarkingDesc')}
                  >
                    <SettingsSegmented
                      id="watch-marking"
                      value={draft.watchMarkingMode}
                      onChange={(value) => change('watchMarkingMode', value)}
                      options={[
                        { value: 'automatic', label: t('config.playback.watchAutomatic') },
                        { value: 'manual', label: t('config.playback.watchManual') },
                      ]}
                    />
                  </SettingRow>

                  {draft.watchMarkingMode === 'automatic' && (
                    <SettingRow
                      id="watch-percent"
                      labelId="watch-percent-label"
                      title={t('config.playback.watchPercentTitle')}
                      description={t('config.playback.watchPercentDesc')}
                    >
                      <SettingsSegmented
                        id="watch-percent"
                        compact
                        value={draft.watchProgressPercent}
                        onChange={(value) => change('watchProgressPercent', Number(value))}
                        options={WATCH_PERCENTS.map((percent) => ({
                          value: percent,
                          label: percent === 80 ? t('config.playback.recommendedPercent', { percent }) : `${percent}%`,
                          recommended: percent === 80,
                        }))}
                      />
                    </SettingRow>
                  )}
                </SettingsGroup>

                <SettingsGroup title={t('config.playback.barContentTitle')}>
                  <SettingsSwitch
                    id="playback-status-bar-visible"
                    title={t('config.playback.showBarTitle')}
                    description={t('config.playback.showBarDesc')}
                    checked={!draft.playbackStatusBarHidden}
                    onChange={(show) => change('playbackStatusBarHidden', !show)}
                  />
                  {!draft.playbackStatusBarHidden && (
                    <div className={styles.subGroup}>
                      {[
                        ['showNotes', t('config.playback.barShowNotesTitle'), t('config.playback.barShowNotesDesc')],
                        ['showHistory', t('config.playback.barShowHistoryTitle'), t('config.playback.barShowHistoryDesc')],
                        ['showProgressBar', t('config.playback.barShowProgressBarTitle'), t('config.playback.barShowProgressBarDesc')],
                        ['showTimer', t('config.playback.barShowTimerTitle'), t('config.playback.barShowTimerDesc')],
                      ].map(([key, title, description]) => (
                        <SettingsSwitch
                          key={key}
                          id={`bar-${key}`}
                          title={title}
                          description={description}
                          checked={draft[key]}
                          onChange={(value) => change(key, value)}
                        />
                      ))}
                    </div>
                  )}
                </SettingsGroup>
              </>
            )}

            {section.key === 'torrents' && (
              <>
                <SettingsGroup title={t('config.torrents.cardSearch')}>
                  <SettingRow
                    id="torrent-resolution"
                    labelId="torrent-resolution-label"
                    title={t('config.torrents.resolutionTitle')}
                    description={t('config.torrents.resolutionDesc')}
                    note={draft.resolution === '' ? <span className={styles.warnHint}>{t('config.torrents.resolutionNoneHint')}</span> : null}
                  >
                    <SettingsSegmented
                      id="torrent-resolution"
                      value={draft.resolution}
                      onChange={(value) => change('resolution', value)}
                      options={resolutionOptions}
                    />
                  </SettingRow>

                  <SettingRow
                    id="torrent-language"
                    labelId="torrent-language-label"
                    title={t('config.torrents.languageTitle')}
                    description={t('config.torrents.languageDesc')}
                  >
                    <SettingsSegmented
                      id="torrent-language"
                      value={draft.language}
                      onChange={(value) => change('language', value)}
                      options={[
                        { value: 'es', label: t('config.torrents.langEs') },
                        { value: 'en', label: t('config.torrents.langEn') },
                      ]}
                    />
                  </SettingRow>
                </SettingsGroup>

                <SettingsGroup
                  title={t('config.torrents.fansubsTitle')}
                  description={t('config.torrents.fansubsDesc')}
                  headerAction={(
                    <button type="button" className={styles.btnSecondary} onClick={() => setShowFansubModal(true)}>
                      {t('config.torrents.manageFansubs')}
                    </button>
                  )}
                >
                  {draft.fansubs.length ? (
                    <ul className={styles.fansubList}>
                      {draft.fansubs.map((fansub) => (
                        <li key={fansub.name} className={styles.fansubItem}>
                          <div className={styles.fansubIdentity}>
                            <span className={styles.fansubName}>{fansub.name}</span>
                            {fansub.principal && (
                              <span className={styles.principalTag}>
                                <StarIcon size={11} aria-hidden="true" />
                                <span>{t('config.torrents.principalBadge')}</span>
                              </span>
                            )}
                          </div>
                          <span className={styles.listMeta}>
                            {fansub.language === 'es' ? t('config.torrents.langEs') : t('config.torrents.langEn')}
                            {' · '}
                            {fansub.nyaaCategory === '1_3' || fansub.useResolutionFilter === false
                              ? t('config.torrents.noResolutionFilter')
                              : t('config.torrents.withResolutionFilter')}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className={styles.emptyState}>{t('config.torrents.noFansubs')}</p>
                  )}
                </SettingsGroup>

                <SettingsGroup title={t('config.torrents.qbTitle')}>
                  <div className={styles.qbNoteOpen}>
                    <p className={styles.qbSummary}>{t('config.torrents.qbSummary')}</p>
                    <code className={styles.qbPath}>{t('config.torrents.qbPath')}</code>
                    <ul className={styles.qbBenefits}>
                      <li>{t('config.torrents.qbBenefitLive')}</li>
                      <li>{t('config.torrents.qbBenefitSafePlay')}</li>
                      <li>{t('config.torrents.qbBenefitSafeDelete')}</li>
                    </ul>
                  </div>
                </SettingsGroup>
              </>
            )}

            {section.key === 'diary' && (
              <>
                <SettingsGroup
                  headingId="ratings"
                  title={t('config.diary.ratingsHeading')}
                >
                  <SettingRow
                    id="rating-step"
                    labelId="rating-step-label"
                    title={t('config.diary.ratingStepTitle')}
                    description={t('config.diary.ratingStepDesc')}
                  >
                    <SettingsSegmented
                      id="rating-step"
                      compact
                      value={draft.ratingStep}
                      onChange={(value) => change('ratingStep', Number(value))}
                      options={RATING_STEPS.map((step) => ({
                        value: step,
                        label: step === 1 ? '1.0' : String(step),
                      }))}
                    />
                  </SettingRow>

                  <SettingRow
                    id="diary-mode"
                    labelId="diary-mode-label"
                    title={t('config.diary.diaryModeTitle')}
                    description={t('config.diary.diaryModeDesc')}
                  >
                    <SettingsSegmented
                      id="diary-mode"
                      value={draft.diaryMode}
                      onChange={(value) => change('diaryMode', value)}
                      options={[
                        { value: 'criteria', label: t('config.diary.modeCriteria') },
                        { value: 'simple', label: t('config.diary.modeSimple') },
                      ]}
                    />
                  </SettingRow>
                </SettingsGroup>

                {(draft.diaryMode === 'criteria' || validation?.field === 'diaryCriteria') && (
                  <SettingsGroup
                    title={t('config.diary.criteriaTitle')}
                    description={t('config.diary.criteriaDesc')}
                    headerAction={(
                      <button
                        type="button"
                        className={styles.btnGhost}
                        onClick={() => change('diaryCriteria', getRecommendedDiaryCriteria(draft.uiLanguage))}
                      >
                        {t('config.diary.resetCriteria')}
                      </button>
                    )}
                  >
                    <div className={styles.criteriaList}>
                      {(() => {
                        const counts = new Map();
                        draft.diaryCriteria.forEach((item) => {
                          const normalized = item.name.trim().toLocaleLowerCase();
                          if (normalized) counts.set(normalized, (counts.get(normalized) || 0) + 1);
                        });
                        return draft.diaryCriteria.map((criterion, index) => {
                          const trimmed = criterion.name.trim();
                          const normalized = trimmed.toLocaleLowerCase();
                          const rowError = !trimmed
                            ? t('config.diary.emptyCriterionError')
                            : (counts.get(normalized) || 0) > 1
                              ? t('config.diary.duplicateCriterionError')
                              : '';
                          const errorId = `criterion-${criterion.id}-error`;
                          return (
                            <div key={criterion.id} className={styles.criterionGroup}>
                              <div className={styles.criterion}>
                                <span className={styles.criterionIndex} aria-hidden="true">
                                  {String(index + 1).padStart(2, '0')}
                                </span>
                                <label className={styles.visuallyHidden} htmlFor={`criterion-${criterion.id}`}>
                                  {t('config.diary.criterionLabel', { index: index + 1 })}
                                </label>
                                <input
                                  id={`criterion-${criterion.id}`}
                                  className={styles.textInput}
                                  value={criterion.name}
                                  aria-invalid={rowError ? true : undefined}
                                  aria-describedby={rowError ? errorId : undefined}
                                  onChange={(event) => change(
                                    'diaryCriteria',
                                    draft.diaryCriteria.map((item) => item.id === criterion.id ? { ...item, name: event.target.value } : item),
                                  )}
                                />
                                <button
                                  type="button"
                                  className={styles.iconActionBtn}
                                  disabled={draft.diaryCriteria.length <= 1}
                                  aria-label={t('config.diary.removeCriterion', { name: criterion.name || index + 1 })}
                                  onClick={() => change('diaryCriteria', draft.diaryCriteria.filter((item) => item.id !== criterion.id))}
                                >
                                  <CloseIcon size={15} aria-hidden="true" />
                                </button>
                              </div>
                              {rowError && (
                                <p id={errorId} className={styles.criterionError} role="status">
                                  {rowError}
                                </p>
                              )}
                            </div>
                          );
                        });
                      })()}
                    </div>

                    <div className={styles.addCriterionRow}>
                      <label htmlFor="new-criterion" className={styles.inputLabel}>
                        {t('config.diary.newCriterionLabel')}
                      </label>
                      <div className={styles.addCriterionControls}>
                        <input
                          id="new-criterion"
                          className={styles.textInput}
                          placeholder={t('config.diary.newCriterionPlaceholder')}
                          value={newCriterionName}
                          onChange={(event) => setNewCriterionName(event.target.value)}
                          onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addCriterion(); } }}
                        />
                        <button
                          type="button"
                          className={styles.btnSecondary}
                          onClick={addCriterion}
                          disabled={!newCriterionName.trim()}
                        >
                          {t('config.diary.addCriterion')}
                        </button>
                      </div>
                    </div>
                  </SettingsGroup>
                )}
              </>
            )}

            {section.key === 'data' && (
              <>
                <SettingsGroup
                  title={t('config.data.storageTitle')}
                  description={t('config.data.storageDesc')}
                >
                  <div className={styles.dataSummaryStrip}>
                    <div className={styles.dataMetric}>
                      <span className={styles.statLabel}>{t('config.data.seriesMetricLabel')}</span>
                      <strong className={styles.statValue}>{librarySeriesCount}</strong>
                    </div>
                    <div className={styles.dataMetric}>
                      <span className={styles.statLabel}>{t('config.data.folderMetricLabel')}</span>
                      <span className={styles.statPath}>
                        {formatDisplayPath(data.folderPath) || t('config.library.noFolder')}
                      </span>
                    </div>
                  </div>
                </SettingsGroup>

                <SettingsGroup
                  title={t('config.data.backups.title')}
                  description={t('config.data.backups.description')}
                >
                  <SettingsSwitch
                    id="backup-auto-enabled"
                    title={t('config.data.backups.autoEnabledTitle')}
                    description={t('config.data.backups.autoEnabledDesc')}
                    checked={draft.backupEnabled}
                    onChange={(value) => change('backupEnabled', value)}
                  />
                  {!draft.backupEnabled && (
                    <p className={styles.groupFootNote}>{t('config.data.backups.autoDisabledNote')}</p>
                  )}

                  {draft.backupEnabled && (
                    <SettingRow
                      id="backup-frequency"
                      labelId="backup-frequency-label"
                      title={t('config.data.backups.frequencyTitle')}
                      description={t('config.data.backups.frequencyDesc')}
                      note={
                        <>
                          {t('config.data.backups.retentionNote', {
                            count: autoRetentionCap,
                            safety: BACKUP_RETENTION.safety,
                          })}
                          {latestAutoBackup
                            ? ` · ${t('config.data.backups.lastAutoNote', {
                                date: formatBackupTimestamp(latestAutoBackup.createdAt, i18n.language),
                              })}`
                            : ''}
                        </>
                      }
                    >
                      <SettingsSegmented
                        id="backup-frequency"
                        value={draft.backupFrequency}
                        onChange={(value) => change('backupFrequency', value)}
                        options={[
                          { value: 'weekly', label: t('config.data.backups.frequencyWeekly') },
                          { value: 'monthly', label: t('config.data.backups.frequencyMonthly') },
                        ]}
                      />
                    </SettingRow>
                  )}

                  <div className={styles.backupSubSection}>
                    <h4 className={styles.backupSubTitle}>
                      {t('config.data.backups.manualSectionTitle')}
                    </h4>
                    <div className={styles.backupActionsRow}>
                      <button
                        type="button"
                        className={styles.btnSecondary}
                        onClick={() => void handleSaveBackupFile()}
                        disabled={disabled}
                        aria-busy={isExportingBackup ? 'true' : undefined}
                      >
                        <SaveIcon size={16} aria-hidden="true" />
                        <span>
                          {isExportingBackup
                            ? t('config.data.backups.savingBackupButton')
                            : t('config.data.backups.saveBackupButton')}
                        </span>
                      </button>
                      <button
                        type="button"
                        className={styles.btnGhost}
                        onClick={() => void handlePickBackupFile()}
                        disabled={disabled}
                        aria-busy={isPickingBackup ? 'true' : undefined}
                      >
                        <RevertIcon size={16} aria-hidden="true" />
                        <span>
                          {isPickingBackup
                            ? t('config.data.backups.pickingFileButton')
                            : t('config.data.backups.restoreFileButton')}
                        </span>
                      </button>
                      <Tooltip content={t('config.data.backups.openFolderTooltip')}>
                        <button
                          type="button"
                          className={styles.btnGhost}
                          onClick={() => void handleOpenBackupsFolder()}
                          disabled={disabled}
                        >
                          <FolderIcon size={16} aria-hidden="true" />
                          <span>{t('config.data.backups.openFolderButton')}</span>
                        </button>
                      </Tooltip>
                    </div>

                    {backupFeedback && section.key === 'data' && !loadError && (
                      <p
                        className={styles.backupFeedback}
                        data-tone={backupFeedback.tone}
                        role={backupFeedback.tone === 'error' ? 'alert' : 'status'}
                      >
                        {t(backupFeedback.key, backupFeedback.params)}
                      </p>
                    )}
                  </div>

                  <div className={styles.backupListWrap}>
                    <div className={styles.backupListHeader}>
                      <h4 className={styles.backupListTitle}>{t('config.data.backups.listTitle')}</h4>
                      {backups.length > 0 && (
                        <span className={styles.backupListCount}>{backups.length}</span>
                      )}
                    </div>

                    {backupsLoading && backups.length === 0 ? (
                      <p className={styles.backupListEmpty}>{t('config.data.backups.listLoading')}</p>
                    ) : backupsErrorKey ? (
                      <div className={styles.backupListError} role="status">
                        <span>{t(backupsErrorKey)}</span>
                        <button
                          type="button"
                          className={styles.btnGhost}
                          onClick={() => void loadBackupsList()}
                          disabled={backupsLoading}
                        >
                          {t('config.data.backups.listRetry')}
                        </button>
                      </div>
                    ) : backups.length === 0 ? (
                      <p className={styles.backupListEmpty}>
                        {draft.backupEnabled
                          ? t('config.data.backups.listEmptyAuto')
                          : t('config.data.backups.listEmptyManual')}
                      </p>
                    ) : (
                      <ul className={styles.backupList}>
                        {backups.map((item) => {
                          const formattedDate = formatBackupTimestamp(item.createdAt, i18n.language);
                          const reasonLabel = t(`config.data.backups.reasons.${item.reason}`);
                          return (
                            <li key={item.id} className={styles.backupRow}>
                              <div className={styles.backupRowInfo}>
                                <div className={styles.backupRowPrimary}>
                                  <span className={styles.backupDate}>{formattedDate}</span>
                                  <span className={styles.backupReasonBadge} data-reason={item.reason}>
                                    {reasonLabel}
                                  </span>
                                </div>
                                <span className={styles.backupRowMeta}>
                                  {t('config.data.backups.seriesCount', {
                                    count: item.summary?.seriesCount ?? 0,
                                  })}{' '}
                                  · {formatBackupBytes(item.sizeBytes)}
                                </span>
                              </div>
                              <div className={styles.backupRowActions}>
                                <button
                                  type="button"
                                  className={styles.btnGhost}
                                  aria-label={t('config.data.backups.restoreRowAria', {
                                    date: formattedDate,
                                    reason: reasonLabel,
                                  })}
                                  onClick={() => void handleInspectLocalBackup(item.id)}
                                  disabled={disabled}
                                  aria-busy={isInspectingBackupId === item.id ? 'true' : undefined}
                                >
                                  {t('config.data.backups.restoreRowButton')}
                                </button>
                                <Tooltip content={t('config.data.backups.deleteRowTooltip')}>
                                  <button
                                    type="button"
                                    className={styles.iconActionBtn}
                                    aria-label={t('config.data.backups.deleteRowAria', {
                                      date: formattedDate,
                                      reason: reasonLabel,
                                    })}
                                    onClick={() => setDeleteBackupTarget(item)}
                                    disabled={disabled}
                                  >
                                    <TrashIcon size={15} aria-hidden="true" />
                                  </button>
                                </Tooltip>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                </SettingsGroup>

                <SettingsGroup
                  title={t('config.data.exportTitle')}
                  description={t('config.data.exportDesc')}
                >
                  <div className={styles.exportRow}>
                    <p className={styles.exportSummary}>
                      {exportSummary.totalCount === 0
                        ? t('config.data.exportEmptyHint')
                        : exportSummary.exportableCount === 0
                          ? t('config.data.exportNoConfirmedIdsHint', { count: exportSummary.totalCount })
                          : exportSummary.skippedCount > 0
                            ? t('config.data.exportReadyWithSkippedSummary', {
                                exportedText: t('config.data.exportReadyBase', {
                                  count: exportSummary.exportableCount,
                                }),
                                skippedText: t('config.data.exportSkippedCount', {
                                  count: exportSummary.skippedCount,
                                }),
                              })
                            : t('config.data.exportReadySummary', {
                                text: t('config.data.exportReadyBase', {
                                  count: exportSummary.exportableCount,
                                }),
                              })}
                    </p>
                    <button
                      type="button"
                      className={styles.btnSecondary}
                      onClick={handleOpenExportModal}
                      disabled={disabled || isExporting || exportSummary.totalCount === 0}
                    >
                      <DownloadIcon size={16} aria-hidden="true" />
                      <span>{t('config.data.exportButton')}</span>
                    </button>
                  </div>
                  {exportFeedback && (
                    <p
                      className={exportFeedback.tone === 'error' ? styles.exportError : styles.exportSuccess}
                      role={exportFeedback.tone === 'error' ? 'alert' : 'status'}
                    >
                      {exportFeedback.message}
                    </p>
                  )}
                </SettingsGroup>

                <SettingsGroup
                  title={t('config.data.dangerTitle')}
                  description={t('config.data.dangerDesc')}
                  statusText={t('config.data.dangerWarning')}
                  statusTone="danger"
                >
                  <div className={styles.dangerActions}>
                    <button
                      type="button"
                      className={styles.dangerButton}
                      onClick={() => setShowClearModal(true)}
                    >
                      {t('config.data.clearButton')}
                    </button>
                  </div>
                </SettingsGroup>
              </>
            )}
          </fieldset>
          )}
        </section>
      </div>

      {isDirty && (
        <div className={styles.saveBar} role="region" aria-label={t('config.messages.unsavedChanges')}>
          <div className={styles.saveStatus}>
            <div className={styles.saveStatusTitle}>
              <span className={styles.dirtyDot} aria-hidden="true" />
              <strong>{t('config.messages.unsavedChanges')}</strong>
            </div>
            {validation && (
              <p className={styles.validation} role="status">
                <span>{validation.message}</span>
                <button
                  type="button"
                  className={styles.validationBtn}
                  onClick={() => {
                    chooseSection(validation.section, false);
                    requestAnimationFrame(() => {
                      let target = null;
                      if (validation.field === 'customTelemetryPort') {
                        target = document.getElementById('custom-telemetry-port');
                      } else if (validation.field === 'diaryCriteria') {
                        const counts = new Map();
                        draft.diaryCriteria.forEach((item) => {
                          const normalized = item.name.trim().toLocaleLowerCase();
                          if (normalized) counts.set(normalized, (counts.get(normalized) || 0) + 1);
                        });
                        const bad = draft.diaryCriteria.find((item) => {
                          const normalized = item.name.trim().toLocaleLowerCase();
                          return !normalized || (counts.get(normalized) || 0) > 1;
                        });
                        target = document.getElementById(bad ? `criterion-${bad.id}` : 'new-criterion');
                      }
                      (target || headingRef.current)?.focus();
                    });
                  }}
                >
                  {t('config.messages.reviewSetting')}
                </button>
              </p>
            )}
          </div>
          <div className={styles.saveActions}>
            <button type="button" className={styles.btnGhost} onClick={discard} disabled={disabled}>
              {t('common.discard')}
            </button>
            <button
              type="button"
              className={styles.primaryButton}
              onClick={() => void save()}
              disabled={disabled || Boolean(validation)}
            >
              {isSaving ? t('config.messages.saving') : t('config.messages.saveChanges')}
            </button>
          </div>
        </div>
      )}

      {showFansubModal && (
        <FansubOnboardingModal
          settings={{
            ...data.settings,
            torrent: {
              ...data.settings?.torrent,
              fansubs: draft.fansubs,
              resolution: draft.resolution,
              language: draft.language,
            },
          }}
          onApply={(torrent) => {
            change('fansubs', torrent.fansubs);
            change('resolution', torrent.resolution);
            if (torrent.language) change('language', torrent.language);
            setShowFansubModal(false);
          }}
          onCancel={() => setShowFansubModal(false)}
        />
      )}

      <MalXmlExportModal
        isOpen={showExportModal}
        myAnimes={data.myAnimes}
        titleLanguage={draft.titleLanguage}
        lastExportAt={data.settings?.lastMalXmlExportAt || null}
        lastExportSnapshot={data.settings?.lastMalXmlExportSnapshot || null}
        initialScoreRounding={data.settings?.malXmlScoreRounding || 'nearest'}
        isExporting={isExporting}
        isCheckingMalIds={isCheckingMalIds}
        malIdCheckFeedback={malIdCheckFeedback}
        savedResult={exportSavedResult}
        exportError={exportModalError}
        onRefreshSkippedMalIds={(items) => void handleRefreshSkippedMalIds(items)}
        onOpenMalImport={() => void handleOpenImportPage(MAL_IMPORT_URL)}
        onOpenAniListImport={() => void handleOpenImportPage(ANILIST_IMPORT_URL)}
        onExport={(plan, options) => void handleConfirmMalExport(plan, options)}
        onClose={() => {
          if (!isExporting && !isCheckingMalIds) {
            setShowExportModal(false);
            setExportModalError('');
            setMalIdCheckFeedback(null);
            setExportSavedResult(null);
          }
        }}
      />

      {showClearModal && (
        <ConfirmModal
          title={t('config.data.clearModalTitle')}
          message={t('config.data.clearModalMessage')}
          onConfirm={clearData}
          onCancel={() => setShowClearModal(false)}
          isLoading={isClearing}
          variant="danger"
          confirmLabel={t('config.data.clearModalConfirm')}
          cancelLabel={t('common.cancel')}
        />
      )}

      <BackupRestoreModal
        isOpen={Boolean(restoreInspection)}
        inspection={restoreInspection}
        isRestoring={isRestoringBackup}
        restoreError={restoreModalErrorKey ? t(restoreModalErrorKey) : ''}
        onConfirm={() => void handleConfirmRestoreBackup()}
        onClose={() => {
          if (!isRestoringBackup) {
            setRestoreInspection(null);
            setRestoreModalErrorKey('');
          }
        }}
      />

      {deleteBackupTarget && (
        <ConfirmModal
          title={t('config.data.backups.deleteModalTitle')}
          message={t('config.data.backups.deleteModalMessage', {
            name: deleteBackupTarget.fileName,
          })}
          onConfirm={() => void handleConfirmDeleteBackup()}
          onCancel={() => {
            if (!isDeletingBackup) setDeleteBackupTarget(null);
          }}
          isLoading={isDeletingBackup}
          variant="danger"
          confirmLabel={t('config.data.backups.deleteModalConfirm')}
          cancelLabel={t('common.cancel')}
        />
      )}
    </div>
  );
};

export default Configuration;
