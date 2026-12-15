import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { useStore } from '../hooks/useStore';
import { checkLatestRelease } from '../services/updater';

const UpdaterContext = createContext(null);

function toReleaseMetadata(release) {
  if (!release?.version) return null;
  return {
    version: release.version,
    currentVersion: release.currentVersion || '',
    releaseUrl: release.releaseUrl || '',
    body: typeof release.body === 'string' ? release.body.trim() : '',
    publishedAt: release.publishedAt || null,
  };
}

export function UpdaterProvider({ children }) {
  const { t } = useTranslation();
  const { data, loading, loadError, setSettings } = useStore();

  const [status, setStatus] = useState('idle');
  const [availableUpdate, setAvailableUpdate] = useState(null);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');

  const checkSeqRef = useRef(0);
  const autoCheckedRef = useRef(false);
  const mountedRef = useRef(true);
  const statusRef = useRef(status);
  statusRef.current = status;
  const availableRef = useRef(availableUpdate);
  availableRef.current = availableUpdate;

  const skippedUpdateVersion = data?.settings?.skippedUpdateVersion || null;
  const skippedVersionRef = useRef(skippedUpdateVersion);
  skippedVersionRef.current = skippedUpdateVersion;
  const tRef = useRef(t);
  tRef.current = t;

  const isOnboardingActive =
    !loading &&
    !loadError &&
    !data?.settings?.onboardingComplete &&
    !data?.settings?.onboardingDismissed;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      checkSeqRef.current += 1;
    };
  }, []);

  const runCheck = useCallback(async (source) => {
    if (statusRef.current === 'checking') {
      return null;
    }

    const seq = ++checkSeqRef.current;
    if (source === 'manual') {
      setStatus('checking');
      setErrorMessage('');
    }

    try {
      const release = await checkLatestRelease();
      if (!mountedRef.current || seq !== checkSeqRef.current) {
        return null;
      }

      const meta = toReleaseMetadata(release);
      if (!meta) {
        setAvailableUpdate(null);
        setStatus(source === 'manual' ? 'up-to-date' : 'idle');
        return null;
      }

      setAvailableUpdate(meta);
      setErrorMessage('');
      setStatus('available');

      const shouldOpen =
        source === 'manual' || meta.version !== skippedVersionRef.current;
      if (shouldOpen) {
        setIsModalOpen(true);
      }

      return meta;
    } catch (error) {
      if (!mountedRef.current || seq !== checkSeqRef.current) {
        return null;
      }
      if (source === 'auto') {
        setStatus(availableRef.current ? 'available' : 'idle');
        return null;
      }
      console.error('[Updater] Error al comprobar actualizaciones:', error);
      setErrorMessage(tRef.current('updater.errors.checkFailed'));
      setStatus('error');
      return null;
    }
  }, []);

  useEffect(() => {
    if (autoCheckedRef.current) return undefined;
    if (loading || loadError || isOnboardingActive) return undefined;
    if (!isTauri() || import.meta.env.DEV) return undefined;

    const triggerAutoCheck = () => {
      if (autoCheckedRef.current) return;
      autoCheckedRef.current = true;
      void runCheck('auto');
    };

    if (typeof window.requestIdleCallback === 'function') {
      const idleId = window.requestIdleCallback(triggerAutoCheck, { timeout: 1500 });
      return () => window.cancelIdleCallback(idleId);
    }

    const timerId = window.setTimeout(triggerAutoCheck, 1500);
    return () => window.clearTimeout(timerId);
  }, [loading, loadError, isOnboardingActive, runCheck]);

  const checkNow = useCallback(() => runCheck('manual'), [runCheck]);

  const openUpdateModal = useCallback(() => {
    if (!availableRef.current) return;
    setErrorMessage('');
    setIsModalOpen(true);
  }, []);

  const dismissModal = useCallback(() => {
    setErrorMessage('');
    if (statusRef.current === 'error' && availableRef.current) {
      setStatus('available');
    }
    setIsModalOpen(false);
  }, []);

  const skipAvailableVersion = useCallback(() => {
    if (availableRef.current?.version) {
      const versionToSkip = availableRef.current.version;
      setSettings((prev) => ({
        ...prev,
        skippedUpdateVersion: versionToSkip,
      }));
    }
    setErrorMessage('');
    if (statusRef.current === 'error' && availableRef.current) {
      setStatus('available');
    }
    setIsModalOpen(false);
  }, [setSettings]);

  const value = useMemo(
    () => ({
      status,
      availableUpdate,
      isModalOpen,
      errorMessage,
      skippedUpdateVersion,
      checkNow,
      openUpdateModal,
      dismissModal,
      skipAvailableVersion,
    }),
    [
      status,
      availableUpdate,
      isModalOpen,
      errorMessage,
      skippedUpdateVersion,
      checkNow,
      openUpdateModal,
      dismissModal,
      skipAvailableVersion,
    ],
  );

  return <UpdaterContext.Provider value={value}>{children}</UpdaterContext.Provider>;
}

export function useOptionalUpdater() {
  return useContext(UpdaterContext);
}

export function useUpdater() {
  const context = useContext(UpdaterContext);
  if (!context) {
    throw new Error('useUpdater debe usarse dentro de UpdaterProvider');
  }
  return context;
}
