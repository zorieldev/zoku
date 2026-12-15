import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import { OnboardingEye } from "./OnboardingEye";
import { StepLanguage } from "./onboarding/StepLanguage";
import { StepFolder } from "./onboarding/StepFolder";
import { StepPlayer } from "./onboarding/StepPlayer";
import { StepTorrents } from "./onboarding/StepTorrents";
import { StepPrefs } from "./onboarding/StepPrefs";
import { StepReview } from "./onboarding/StepReview";
import { useStore } from "../../hooks/useStore";
import { useFansubProbe } from "../../hooks/useFansubProbe";
import { normalizeUiLanguage, setUiLanguage } from "../../i18n";
import {
  detectDefaultVideoPlayer,
  detectKnownPlayer,
  selectFolder,
  selectPlayerExecutable,
} from "../../services/fileSystem";
import { detectInstalledPlayers } from "../../services/playerDiscovery";
import { formatDisplayPath } from "../../utils/backupConfig";
import {
  buildCustomFansubMeta,
  buildPersistedFansubConfig,
  getPreferredResolution,
  getRecommendedTorrentPreset,
} from "../../utils/torrentConfig";
import {
  ONBOARDING_FANSUBS_EN,
  ONBOARDING_FANSUBS_ES,
  PRESET_FANSUBS,
} from "../../constants";
import {
  SUPPORTED_PLAYER_CATALOG,
  buildInstalledOtherPlayerOptions,
  buildPlayerConfig,
  getInitialPlayerSelection,
  getOtherPlayerOptionKey,
  getPlayerDisplayName,
  isSupportedTelemetryPlayer,
  isValidPlayerConfig,
  normalizePlayerExecutablePath,
  resolvePlayerConfig,
} from "../../utils/playerDetection";
import { normalizeTitleLanguage } from "../../utils/animeEntry";
import { normalizeCompletionCleanupPrompt } from "../../utils/completionCleanup";
import { getRecommendedDiaryCriteria } from "../../utils/ratings";
import { AlertCircleIcon, CheckIcon } from "../icons";
import styles from "./WelcomeSetupModal.module.css";

const STEP_IDS = [1, 2, 3, 4, 5, 6];
const STEP_FOLDER = 2;
const STEP_PLAYER = 3;
const STEP_TORRENTS = 4;
const STEP_PREFS = 5;
const STEP_REVIEW = 6;
const TOTAL_STEPS = STEP_IDS.length;
const QBITTORRENT_DOWNLOAD_URL = "https://www.qbittorrent.org/download";
const WATCH_PERCENT_OPTIONS = [50, 70, 80, 90];

async function openOfficialUrl(url) {
  const parsed = new URL(url);
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Protocolo no soportado");
  }
  return openUrl(url);
}

function criteriaMatchesPreset(criteria = [], lang = "es") {
  const preset = getRecommendedDiaryCriteria(lang);
  if (!Array.isArray(criteria) || criteria.length !== preset.length) return false;
  return preset.every(
    (item, index) =>
      criteria[index]?.id === item.id &&
      String(criteria[index]?.name || "").trim() === item.name,
  );
}

function validateWizardCriteria(criteria, mode) {
  if (mode !== "criteria") return "";
  const list = Array.isArray(criteria) ? criteria : [];
  const names = list.map((item) => String(item?.name || "").trim());
  if (names.length === 0 || names.some((name) => !name)) {
    return "config.validation.diaryCriteria";
  }
  const lowered = names.map((name) => name.toLocaleLowerCase());
  if (new Set(lowered).size !== lowered.length) {
    return "config.validation.diaryCriteria";
  }
  return "";
}

function cleanDisplayPath(rawPath) {
  return formatDisplayPath(rawPath);
}

export function WelcomeSetupModal() {
  const { t, i18n } = useTranslation();
  const {
    data,
    loading,
    loadError,
    setFolderPath,
    setSettings,
  } = useStore();

  // Mantener orden estable de los primeros 4 useState (usado también en herramientas de depuración).
  const [currentStep, setCurrentStep] = useState(1);
  const [activeUiLang, setActiveUiLang] = useState(() =>
    normalizeUiLanguage(data.settings?.uiLanguage || i18n.language),
  );
  const [titleLanguage, setTitleLanguage] = useState(() =>
    normalizeTitleLanguage(data.settings?.titleLanguage),
  );
  const [folderPath, setLocalFolderPath] = useState("");
  const [playerKey, setPlayerKey] = useState("mpv");
  const [playerConfig, setPlayerConfig] = useState(null);
  const [detectedPlayers, setDetectedPlayers] = useState({});
  const [installedPlayers, setInstalledPlayers] = useState([]);
  const [defaultDetectedPlayer, setDefaultDetectedPlayer] = useState(null);
  const [isResolvingPlayer, setIsResolvingPlayer] = useState(false);

  const [userLanguage, setUserLanguage] = useState("en");
  const [selectedFansubs, setSelectedFansubs] = useState([]);
  const [customFansubs, setCustomFansubs] = useState([]);
  const [customFansubInput, setCustomFansubInput] = useState("");
  const [customFansubMeta, setCustomFansubMeta] = useState({});
  const [principalFansub, setPrincipalFansub] = useState(null);
  const [resolution, setResolution] = useState("1080p");

  const [closeBehavior, setCloseBehavior] = useState("tray");
  const [watchMarkingMode, setWatchMarkingMode] = useState("automatic");
  const [watchProgressPercent, setWatchProgressPercent] = useState(80);
  const [deleteToTrash, setDeleteToTrash] = useState(true);
  const [completionCleanupPrompt, setCompletionCleanupPrompt] = useState("all");
  const [ratingMode, setRatingMode] = useState("criteria");
  const [diaryCriteria, setDiaryCriteria] = useState(() => getRecommendedDiaryCriteria("es"));
  const [newCriterionName, setNewCriterionName] = useState("");

  const [isSaving, setIsSaving] = useState(false);
  const [errorState, setErrorState] = useState(null);

  const { probe, runProbe, reset: resetProbe } = useFansubProbe();
  const customInputRef = useRef(null);
  const stepHeadingRef = useRef(null);
  const wasOpenRef = useRef(false);
  const playerScanRequestRef = useRef(0);
  const hasTouchedTorrentLanguageRef = useRef(false);
  const hasManualFansubEditsRef = useRef(false);
  const hasEditedCriteriaRef = useRef(false);

  const isProbing = probe.status === "probing";
  const shouldShow =
    !loading &&
    !loadError &&
    !data.settings?.onboardingComplete &&
    !data.settings?.onboardingDismissed;

  const applyRecommendedPreset = useCallback((lang, preferredResolution = "1080p") => {
    const preset = getRecommendedTorrentPreset(lang, preferredResolution);
    setUserLanguage(preset.language);
    setSelectedFansubs(preset.fansubNames);
    setPrincipalFansub(preset.principal);
    setResolution(preset.resolution);
  }, []);

  const applyResolvedPlayer = useCallback((resolvedPlayer, source = "manual") => {
    const nextConfig = resolvePlayerConfig(resolvedPlayer, source);
    if (!nextConfig) {
      setPlayerConfig(null);
      return null;
    }
    setPlayerKey(nextConfig.key);
    setPlayerConfig(nextConfig);
    return nextConfig;
  }, []);

  const scanPlayers = useCallback(
    async ({ preserveExistingConfig = null } = {}) => {
      const requestId = ++playerScanRequestRef.current;
      setIsResolvingPlayer(true);
      setErrorState(null);

      try {
        const [installedList, defaultPlayer, ...knownResults] = await Promise.all([
          detectInstalledPlayers(),
          detectDefaultVideoPlayer(),
          ...SUPPORTED_PLAYER_CATALOG.map((item) => detectKnownPlayer(item.key)),
        ]);

        if (requestId !== playerScanRequestRef.current) return;

        const nextMap = {};
        SUPPORTED_PLAYER_CATALOG.forEach((item, index) => {
          const result = knownResults[index];
          if (result?.executablePath) {
            nextMap[item.key] = result;
          }
        });

        for (const item of installedList) {
          if (item?.executablePath && isSupportedTelemetryPlayer(item.key) && !nextMap[item.key]) {
            nextMap[item.key] = item;
          }
        }

        if (
          defaultPlayer?.executablePath &&
          defaultPlayer.key &&
          defaultPlayer.key !== "other" &&
          !nextMap[defaultPlayer.key]
        ) {
          nextMap[defaultPlayer.key] = defaultPlayer;
        }

        setDetectedPlayers(nextMap);
        setInstalledPlayers(installedList);
        setDefaultDetectedPlayer(defaultPlayer?.executablePath ? defaultPlayer : null);

        if (isValidPlayerConfig(preserveExistingConfig)) {
          const saved = buildPlayerConfig(preserveExistingConfig);
          setPlayerKey(saved.key);
          setPlayerConfig(saved);
          return;
        }

        const firstKnownKey = SUPPORTED_PLAYER_CATALOG.find((item) => nextMap[item.key])?.key;
        if (firstKnownKey) {
          applyResolvedPlayer(nextMap[firstKnownKey], "detected");
          return;
        }

        if (defaultPlayer?.executablePath) {
          const picked = applyResolvedPlayer(defaultPlayer, "detected");
          if (picked) {
            setPlayerKey(picked.key);
          }
          return;
        }

        const firstInstalledOther = installedList.find(
          (item) => item?.executablePath && !isSupportedTelemetryPlayer(item.key),
        );
        if (firstInstalledOther) {
          applyResolvedPlayer(firstInstalledOther, "detected");
          return;
        }

        setPlayerConfig(null);
        setPlayerKey(getInitialPlayerSelection(data?.settings) || "mpv");
      } catch (scanError) {
        if (requestId !== playerScanRequestRef.current) return;
        console.error("[WelcomeSetup] Error detectando reproductores:", scanError);
        setErrorState({ key: "welcome.playerScanError" });
      } finally {
        if (requestId === playerScanRequestRef.current) {
          setIsResolvingPlayer(false);
        }
      }
    },
    [applyResolvedPlayer, data?.settings],
  );

  // Inicializar estado únicamente al abrirse el flujo.
  useEffect(() => {
    if (!shouldShow) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        playerScanRequestRef.current += 1;
        resetProbe();
      }
      return;
    }

    if (wasOpenRef.current) return;
    wasOpenRef.current = true;

    const initialUiLang = normalizeUiLanguage(data.settings?.uiLanguage || i18n.language);

    setCurrentStep(1);
    setActiveUiLang(initialUiLang);
    setTitleLanguage(normalizeTitleLanguage(data.settings?.titleLanguage));
    setLocalFolderPath(data.folderPath || "");
    setErrorState(null);
    setCustomFansubInput("");
    setNewCriterionName("");

    setCloseBehavior(data.settings?.closeBehavior === "exit" ? "exit" : "tray");
    setWatchMarkingMode(data.settings?.watchMarkingMode === "manual" ? "manual" : "automatic");
    setWatchProgressPercent(
      WATCH_PERCENT_OPTIONS.includes(Number(data.settings?.watchProgressPercent))
        ? Number(data.settings.watchProgressPercent)
        : 80,
    );
    setDeleteToTrash(data.settings?.deleteToTrash !== false);
    setCompletionCleanupPrompt(
      normalizeCompletionCleanupPrompt(data.settings?.completionCleanupPrompt) === "never"
        ? "never"
        : normalizeCompletionCleanupPrompt(data.settings?.completionCleanupPrompt),
    );
    setRatingMode(data.settings?.diaryConfig?.mode === "simple" ? "simple" : "criteria");

    const savedCriteria = data.settings?.diaryConfig?.criteria;
    if (Array.isArray(savedCriteria) && savedCriteria.length > 0) {
      const isDefaultMatch =
        criteriaMatchesPreset(savedCriteria, "es") || criteriaMatchesPreset(savedCriteria, "en");
      hasEditedCriteriaRef.current = !isDefaultMatch;
      setDiaryCriteria(
        isDefaultMatch
          ? getRecommendedDiaryCriteria(initialUiLang)
          : savedCriteria.map((criterion) => ({ ...criterion })),
      );
    } else {
      hasEditedCriteriaRef.current = false;
      setDiaryCriteria(getRecommendedDiaryCriteria(initialUiLang));
    }

    resetProbe();

    const existingFansubs = data?.settings?.torrent?.fansubs || [];
    if (existingFansubs.length > 0) {
      hasTouchedTorrentLanguageRef.current = Boolean(data?.settings?.torrent?.language);
      hasManualFansubEditsRef.current = true;

      const names = existingFansubs.map((entry) => entry.name);
      setSelectedFansubs(names);
      setPrincipalFansub(
        existingFansubs.find((entry) => entry.principal)?.name || names[0] || null,
      );
      setResolution(getPreferredResolution(data?.settings));
      setUserLanguage(
        data?.settings?.torrent?.language === "es" || data?.settings?.torrent?.language === "en"
          ? data.settings.torrent.language
          : initialUiLang,
      );
      setCustomFansubs(
        names.filter(
          (name) => !PRESET_FANSUBS.some((preset) => preset.toLowerCase() === name.toLowerCase()),
        ),
      );
      setCustomFansubMeta(
        existingFansubs.reduce((accumulator, entry) => {
          accumulator[entry.name] = {
            language: entry.language || "en",
            nyaaCategory: entry.nyaaCategory || "1_2",
            useResolutionFilter:
              entry.nyaaCategory === "1_3"
                ? false
                : typeof entry.useResolutionFilter === "boolean"
                  ? entry.useResolutionFilter
                  : true,
          };
          return accumulator;
        }, {}),
      );
    } else {
      hasTouchedTorrentLanguageRef.current = false;
      hasManualFansubEditsRef.current = false;
      setCustomFansubs([]);
      setCustomFansubMeta({});
      const defaultTorrentLang = data?.settings?.torrent?.language || initialUiLang;
      applyRecommendedPreset(defaultTorrentLang, getPreferredResolution(data?.settings));
    }

    const existingPlayerConfig = isValidPlayerConfig(data?.settings?.playerConfig)
      ? data.settings.playerConfig
      : null;
    void scanPlayers({ preserveExistingConfig: existingPlayerConfig });
  }, [
    applyRecommendedPreset,
    data,
    i18n.language,
    resetProbe,
    scanPlayers,
    shouldShow,
  ]);

  const criteriaValidationKey = useMemo(
    () => validateWizardCriteria(diaryCriteria, ratingMode),
    [diaryCriteria, ratingMode],
  );

  const hasValidFolder = Boolean(folderPath);
  const hasValidPlayer = isValidPlayerConfig(playerConfig);
  const hasValidTorrents = Boolean(userLanguage) && selectedFansubs.length > 0;
  const hasValidPrefs = !criteriaValidationKey;
  const canFinish = hasValidFolder && hasValidPlayer && hasValidTorrents && hasValidPrefs;

  const canNavigateToStep = useCallback(
    (targetStep) => {
      if (!STEP_IDS.includes(targetStep)) return false;
      if (targetStep <= currentStep) return true;
      if (targetStep > STEP_FOLDER && !hasValidFolder) return false;
      if (targetStep > STEP_PLAYER && (!hasValidPlayer || isResolvingPlayer)) return false;
      if (targetStep > STEP_TORRENTS && !hasValidTorrents) return false;
      if (targetStep > STEP_PREFS && !hasValidPrefs) return false;
      return true;
    },
    [currentStep, hasValidFolder, hasValidPlayer, hasValidPrefs, hasValidTorrents, isResolvingPlayer],
  );

  const handleChangeUiLang = async (nextLang) => {
    const normalized = normalizeUiLanguage(nextLang);
    setActiveUiLang(normalized);
    await setUiLanguage(normalized);
    if (!hasTouchedTorrentLanguageRef.current && !hasManualFansubEditsRef.current) {
      applyRecommendedPreset(normalized, resolution);
    }
    if (!hasEditedCriteriaRef.current) {
      setDiaryCriteria(getRecommendedDiaryCriteria(normalized));
    }
  };

  const goToStep = useCallback(
    (step) => {
      if (!canNavigateToStep(step)) return;
      setErrorState(null);
      setCurrentStep(step);
      requestAnimationFrame(() => {
        stepHeadingRef.current?.focus({ preventScroll: true });
      });
    },
    [canNavigateToStep],
  );

  const handlePickFolder = async () => {
    const selectedPath = await selectFolder();
    if (!selectedPath) return;
    setLocalFolderPath(selectedPath);
    setErrorState(null);
  };

  const handleSelectKnownCard = async (item) => {
    if (isResolvingPlayer) return;
    setErrorState(null);
    const detected = detectedPlayers[item.key];
    if (detected?.executablePath) {
      applyResolvedPlayer(detected, "detected");
      return;
    }

    setIsResolvingPlayer(true);
    const requestId = ++playerScanRequestRef.current;
    try {
      const fresh = await detectKnownPlayer(item.key);
      if (requestId !== playerScanRequestRef.current) return;
      if (fresh?.executablePath) {
        setDetectedPlayers((prev) => ({ ...prev, [item.key]: fresh }));
        applyResolvedPlayer(fresh, "detected");
        return;
      }
      setPlayerKey(item.key);
      setErrorState({
        key: "welcome.players.notInstalledError",
        params: { name: item.name },
      });
    } finally {
      if (requestId === playerScanRequestRef.current) {
        setIsResolvingPlayer(false);
      }
    }
  };

  const handlePickManualExecutable = async (preferredKey = playerKey) => {
    if (isResolvingPlayer || isSaving) return null;
    const normalizedKey = preferredKey || "other";
    const selectedPath = await selectPlayerExecutable();
    if (!selectedPath) return null;

    const nextPlayerConfig = buildPlayerConfig({
      key: normalizedKey,
      executablePath: selectedPath,
      source: normalizedKey === "other" ? "manual" : "preset_manual",
    });

    setPlayerKey(nextPlayerConfig.key);
    setPlayerConfig(nextPlayerConfig);
    setErrorState(null);
    return nextPlayerConfig;
  };

  const handleOpenExternalDownload = async (event, url) => {
    event.stopPropagation();
    try {
      await openOfficialUrl(url);
    } catch (error) {
      console.error("[WelcomeSetup] Error abriendo web oficial:", error);
      setErrorState({ key: "welcome.openLinkError" });
    }
  };

  const visibleFansubOptions = useMemo(() => {
    const baseFansubs = userLanguage === "es" ? ONBOARDING_FANSUBS_ES : ONBOARDING_FANSUBS_EN;
    const seen = new Set(baseFansubs.map((name) => name.toLowerCase()));
    const extras = [];
    for (const name of [...customFansubs, ...selectedFansubs]) {
      const key = String(name || "").toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      extras.push(name);
    }
    return [...baseFansubs, ...extras];
  }, [userLanguage, customFansubs, selectedFansubs]);

  const allFansubOptions = useMemo(
    () => [
      ...PRESET_FANSUBS,
      ...customFansubs.filter(
        (name) => !PRESET_FANSUBS.some((preset) => preset.toLowerCase() === name.toLowerCase()),
      ),
    ],
    [customFansubs],
  );

  const handlePickTorrentLanguage = (lang) => {
    hasTouchedTorrentLanguageRef.current = true;
    setUserLanguage(lang);
    setErrorState(null);
    if (!hasManualFansubEditsRef.current) {
      applyRecommendedPreset(lang, resolution);
    }
  };

  const toggleFansub = (name) => {
    hasManualFansubEditsRef.current = true;
    setErrorState(null);
    setSelectedFansubs((previous) => {
      const exists = previous.some((entry) => entry.toLowerCase() === name.toLowerCase());
      if (exists) {
        const next = previous.filter((entry) => entry.toLowerCase() !== name.toLowerCase());
        if (principalFansub?.toLowerCase() === name.toLowerCase()) {
          setPrincipalFansub(next[0] || null);
        }
        return next;
      }

      const next = [...previous, name];
      if (!principalFansub) {
        setPrincipalFansub(name);
      }
      return next;
    });
  };

  const handleSetPrincipalFansub = (name) => {
    hasManualFansubEditsRef.current = true;
    setPrincipalFansub(name);
    setErrorState(null);
  };

  const focusCustomInput = useCallback(() => {
    if (customInputRef.current?.isConnected && !customInputRef.current.disabled) {
      customInputRef.current.focus();
      return;
    }
    requestAnimationFrame(() => {
      if (customInputRef.current?.isConnected && !customInputRef.current.disabled) {
        customInputRef.current.focus();
      }
    });
  }, []);

  const addCustomWithCategory = useCallback(
    (name, category) => {
      hasManualFansubEditsRef.current = true;
      setErrorState(null);
      setCustomFansubMeta((prev) => ({
        ...prev,
        [name]: buildCustomFansubMeta(category),
      }));

      setCustomFansubs((previous) =>
        previous.some((entry) => entry.toLowerCase() === name.toLowerCase())
          ? previous
          : [...previous, name],
      );
      setSelectedFansubs((previous) =>
        previous.some((entry) => entry.toLowerCase() === name.toLowerCase())
          ? previous
          : [...previous, name],
      );
      setPrincipalFansub((previous) => previous || name);
      setCustomFansubInput("");
      resetProbe();
      focusCustomInput();
    },
    [resetProbe, focusCustomInput],
  );

  const handleCancelProbe = useCallback(() => {
    resetProbe();
    focusCustomInput();
  }, [resetProbe, focusCustomInput]);

  const probeAndAddFansub = async (rawName) => {
    const trimmed = (rawName || "").trim();
    if (!trimmed || isProbing) return;
    const existingOption = allFansubOptions.find(
      (entry) => entry.toLowerCase() === trimmed.toLowerCase(),
    );
    if (existingOption) {
      hasManualFansubEditsRef.current = true;
      setErrorState(null);
      setSelectedFansubs((previous) =>
        previous.some((entry) => entry.toLowerCase() === existingOption.toLowerCase())
          ? previous
          : [...previous, existingOption],
      );
      setPrincipalFansub((previous) => previous || existingOption);
      setCustomFansubInput("");
      resetProbe();
      focusCustomInput();
      return;
    }

    const category = await runProbe(trimmed);
    if (category) {
      addCustomWithCategory(trimmed, category);
    }
  };

  const handleAddCustomFansub = () => {
    void probeAndAddFansub(customFansubInput);
  };

  const handleRetryProbe = () => {
    void probeAndAddFansub(probe.name);
  };

  const handleChangeCustomFansubInput = (value) => {
    setCustomFansubInput(value);
    if (probe.status !== "idle" && !isProbing) {
      resetProbe();
    }
  };

  const handleRemoveCustomFansub = (name) => {
    hasManualFansubEditsRef.current = true;
    setCustomFansubs((previous) => previous.filter((entry) => entry !== name));
    setCustomFansubMeta((prev) => {
      const next = { ...prev };
      delete next[name];
      return next;
    });
    setSelectedFansubs((previous) => {
      const next = previous.filter((entry) => entry.toLowerCase() !== name.toLowerCase());
      if (principalFansub?.toLowerCase() === name.toLowerCase()) {
        setPrincipalFansub(next[0] || null);
      }
      return next;
    });
  };

  const handleCriterionRename = (id, value) => {
    hasEditedCriteriaRef.current = true;
    setErrorState(null);
    setDiaryCriteria((prev) =>
      prev.map((item) => (item.id === id ? { ...item, name: value } : item)),
    );
  };

  const handleCriterionRemove = (id) => {
    if (diaryCriteria.length <= 1) return;
    hasEditedCriteriaRef.current = true;
    setErrorState(null);
    setDiaryCriteria((prev) => prev.filter((item) => item.id !== id));
  };

  const handleCriterionAdd = () => {
    const trimmed = newCriterionName.trim();
    if (!trimmed) return false;
    if (
      diaryCriteria.some(
        (item) => String(item.name || "").trim().toLocaleLowerCase() === trimmed.toLocaleLowerCase(),
      )
    ) {
      setErrorState({ key: "config.diary.duplicateCriterionError" });
      return false;
    }
    hasEditedCriteriaRef.current = true;
    setErrorState(null);
    setDiaryCriteria((prev) => [
      ...prev,
      { id: `criterion_${Date.now().toString(36)}`, name: trimmed },
    ]);
    setNewCriterionName("");
    return true;
  };

  const handleCriteriaReset = () => {
    hasEditedCriteriaRef.current = false;
    setErrorState(null);
    setDiaryCriteria(getRecommendedDiaryCriteria(activeUiLang));
    setNewCriterionName("");
  };

  const handleNextStep = () => {
    if (currentStep === 1) {
      goToStep(STEP_FOLDER);
      return;
    }
    if (currentStep === STEP_FOLDER) {
      if (!hasValidFolder) {
        setErrorState({ key: "welcome.step1RequiredError" });
        return;
      }
      goToStep(STEP_PLAYER);
      return;
    }
    if (currentStep === STEP_PLAYER) {
      if (!hasValidPlayer) {
        setErrorState({ key: "welcome.step2RequiredError" });
        return;
      }
      goToStep(STEP_TORRENTS);
      return;
    }
    if (currentStep === STEP_TORRENTS) {
      if (!hasValidTorrents) {
        setErrorState({ key: "welcome.step4RequiredError" });
        return;
      }
      goToStep(STEP_PREFS);
      return;
    }
    if (currentStep === STEP_PREFS) {
      if (criteriaValidationKey) {
        setErrorState({ key: criteriaValidationKey });
        return;
      }
      goToStep(STEP_REVIEW);
    }
  };

  const handleSave = async () => {
    if (isSaving) return;
    if (!hasValidFolder) {
      setErrorState({ key: "welcome.step1RequiredError" });
      setCurrentStep(STEP_FOLDER);
      return;
    }
    if (!hasValidPlayer) {
      setErrorState({ key: "welcome.step2RequiredError" });
      setCurrentStep(STEP_PLAYER);
      return;
    }
    if (!hasValidTorrents) {
      setErrorState({ key: "welcome.step4RequiredError" });
      setCurrentStep(STEP_TORRENTS);
      return;
    }
    if (criteriaValidationKey) {
      setErrorState({ key: criteriaValidationKey });
      setCurrentStep(STEP_PREFS);
      return;
    }

    setIsSaving(true);
    setErrorState(null);
    try {
      await setFolderPath(folderPath);

      const resolvedLanguage = userLanguage || (activeUiLang === "es" ? "es" : "en");
      const fansubsData = selectedFansubs.map((name) => {
        const meta = customFansubMeta[name] || {};
        return buildPersistedFansubConfig(name, {
          ...meta,
          principal: principalFansub ? name.toLowerCase() === principalFansub.toLowerCase() : false,
        });
      });

      const trimmedCriteria = diaryCriteria.map((criterion) => ({
        ...criterion,
        name: String(criterion.name || "").trim(),
      }));

      await setSettings((previous) => ({
        ...previous,
        uiLanguage: activeUiLang,
        titleLanguage: normalizeTitleLanguage(titleLanguage),
        player: playerConfig.key,
        playerConfig,
        closeBehavior: closeBehavior === "exit" ? "exit" : "tray",
        watchMarkingMode: watchMarkingMode === "manual" ? "manual" : "automatic",
        watchProgressPercent,
        deleteToTrash: Boolean(deleteToTrash),
        completionCleanupPrompt: normalizeCompletionCleanupPrompt(completionCleanupPrompt),
        onboardingComplete: true,
        onboardingDismissed: true,
        diaryConfig: {
          ...previous?.diaryConfig,
          mode: ratingMode === "simple" ? "simple" : "criteria",
          criteria: trimmedCriteria,
        },
        torrent: {
          ...(previous?.torrent || {}),
          resolution,
          language: resolvedLanguage,
          fansubs: fansubsData,
        },
      }));
    } catch (error) {
      console.error("[WelcomeSetup] Error guardando configuracion inicial:", error);
      setErrorState({ key: "welcome.saveError" });
    } finally {
      setIsSaving(false);
    }
  };

  const installedOtherPlayers = useMemo(() => {
    const candidates = [...installedPlayers];
    if (defaultDetectedPlayer?.executablePath && !isSupportedTelemetryPlayer(defaultDetectedPlayer.key)) {
      candidates.push(defaultDetectedPlayer);
    }
    return buildInstalledOtherPlayerOptions(candidates);
  }, [installedPlayers, defaultDetectedPlayer]);

  if (!shouldShow) {
    return null;
  }

  const activePlayerOptionKey = hasValidPlayer ? getOtherPlayerOptionKey(playerConfig) : "";
  const activePlayerComparablePath = hasValidPlayer
    ? normalizePlayerExecutablePath(playerConfig?.executablePath).toLowerCase()
    : "";
  const isInstalledOtherSelected = Boolean(
    hasValidPlayer &&
      installedOtherPlayers.some(
        (item) =>
          item.key === activePlayerOptionKey &&
          normalizePlayerExecutablePath(item.playerConfig?.executablePath).toLowerCase() ===
            activePlayerComparablePath,
      ),
  );
  const isOtherPlayerSelected =
    hasValidPlayer &&
    !SUPPORTED_PLAYER_CATALOG.some((item) => item.key === playerConfig.key) &&
    !isInstalledOtherSelected;

  const handleSelectInstalledOtherPlayer = (item) => {
    if (isResolvingPlayer || isSaving) return;
    applyResolvedPlayer(item.playerConfig, "detected");
    setErrorState(null);
  };

  const handleSelectOtherPlayerCard = () => {
    if (isResolvingPlayer || isSaving || isOtherPlayerSelected) return;
    void handlePickManualExecutable("other");
  };

  const stepPlayerProps = {
    catalog: SUPPORTED_PLAYER_CATALOG,
    playerConfig,
    detectedPlayers,
    installedOtherPlayers,
    hasValidPlayer,
    isResolvingPlayer,
    isSaving,
    isOtherPlayerSelected,
    onScanPlayers: scanPlayers,
    onSelectKnownCard: handleSelectKnownCard,
    onSelectInstalledOtherPlayer: handleSelectInstalledOtherPlayer,
    onSelectOtherPlayerCard: handleSelectOtherPlayerCard,
    onPickManualExecutable: handlePickManualExecutable,
    onOpenExternalDownload: handleOpenExternalDownload,
    cleanDisplayPath,
  };

  const stepMeta = [
    {
      id: 1,
      label: t("welcome.stepper.stepLanguage"),
      speech: t("welcome.speech.step1"),
      title: t("welcome.langStep.heading"),
      subtitle: t("welcome.langStep.lead"),
    },
    {
      id: 2,
      label: t("welcome.stepper.step1"),
      speech: t("welcome.speech.step2"),
      title: t("welcome.folderTitle"),
      subtitle: t("welcome.folderDesc"),
    },
    {
      id: 3,
      label: t("welcome.stepper.step2"),
      speech: t("welcome.speech.step3"),
      title: t("welcome.playerTitle"),
      subtitle: t("welcome.playerDesc"),
    },
    {
      id: 4,
      label: t("welcome.stepper.step3"),
      speech: t("welcome.speech.step4"),
      title: t("welcome.languageStepTitle"),
      subtitle: t("welcome.languageStepDesc"),
    },
    {
      id: 5,
      label: t("welcome.stepper.step5"),
      speech: t("welcome.speech.step5"),
      title: t("welcome.prefs.title"),
      subtitle: t("welcome.prefs.desc"),
    },
    {
      id: 6,
      label: t("welcome.stepper.stepDone"),
      speech: t("welcome.speech.step6"),
      title: t("welcome.review.heading"),
      subtitle: t("welcome.review.lead"),
    },
  ];

  const activeStepInfo = stepMeta[currentStep - 1] || stepMeta[0];

  const playerSummary = hasValidPlayer
    ? `${getPlayerDisplayName(playerConfig, t)} · ${
        playerConfig.key === "mpv" || playerConfig.key === "mpc"
          ? t("welcome.review.telemetryOn")
          : t("welcome.review.telemetryOff")
      }`
    : t("welcome.noExecutable");

  const fansubSummary = selectedFansubs
    .map((name) =>
      principalFansub && name.toLowerCase() === principalFansub.toLowerCase()
        ? `${name} ★`
        : name,
    )
    .join(", ");

  const prefsSummary = [
    watchMarkingMode === "automatic"
      ? t("welcome.review.autoPercentValue", { percent: watchProgressPercent })
      : t("config.playback.watchManual"),
    deleteToTrash ? t("welcome.review.trashShort") : t("welcome.review.permShort"),
    ratingMode === "criteria"
      ? t("welcome.review.criteriaCountValue", { count: diaryCriteria.length })
      : t("welcome.ratingSimple"),
  ].join(" · ");

  const reviewRows = [
    {
      step: 1,
      label: t("welcome.review.languageRow"),
      value: `${
        activeUiLang === "es" ? t("welcome.langStep.esTitle") : t("welcome.langStep.enTitle")
      } · ${
        titleLanguage === "english"
          ? t("welcome.titleLang.english")
          : t("welcome.titleLang.romaji")
      }`,
    },
    {
      step: STEP_FOLDER,
      label: t("welcome.review.folder"),
      value: cleanDisplayPath(folderPath) || t("welcome.noFolder"),
    },
    {
      step: STEP_PLAYER,
      label: t("welcome.review.player"),
      value: playerSummary,
    },
    {
      step: STEP_TORRENTS,
      label: t("welcome.review.torrentsRow"),
      value: `${userLanguage.toUpperCase()} · ${
        resolution || t("config.torrents.resolutionNone")
      } · ${fansubSummary}`,
    },
    {
      step: STEP_PREFS,
      label: t("welcome.review.prefsRow"),
      value: prefsSummary,
    },
  ];

  return (
    <div className={styles.win}>
      <aside className={styles.hero}>
        <div className={styles.heroTop}>
          <span className={styles.brandWordmark}>ZOKU</span>
          <span className={styles.heroTag}>{t("welcome.mandatoryNote")}</span>
        </div>

        <OnboardingEye />

        <div className={styles.heroCopy}>
          <div className={styles.speechBubble} aria-live="polite">
            {activeStepInfo.speech}
          </div>
          <h1 ref={stepHeadingRef} tabIndex={-1} className={styles.heroHeading}>
            {activeStepInfo.title}
          </h1>
          <p className={styles.heroSub}>{activeStepInfo.subtitle}</p>
        </div>

        <nav className={styles.heroNav} aria-label={t("welcome.stepperAria")}>
          <ol className={styles.stepChips}>
            {stepMeta.map((step) => {
              const status =
                step.id === currentStep ? "cur" : step.id < currentStep ? "done" : "pending";
              const canJump = step.id < currentStep && canNavigateToStep(step.id);
              return (
                <li key={step.id}>
                  <button
                    type="button"
                    className={styles.stepChip}
                    data-status={status}
                    aria-label={`${step.id}. ${step.label}`}
                    aria-current={step.id === currentStep ? "step" : undefined}
                    disabled={isSaving || !canJump}
                    onClick={() => goToStep(step.id)}
                  >
                    {step.id < currentStep ? <CheckIcon size={13} /> : step.id}
                  </button>
                </li>
              );
            })}
          </ol>
          <span className={styles.stepCounter}>
            {t("welcome.stepper.counter", { current: currentStep, total: TOTAL_STEPS })}
          </span>
        </nav>
      </aside>

      <div className={styles.pane}>
        <main className={styles.main} aria-live="polite">
          <div className={styles.mainInner}>
            {currentStep === 1 && (
              <StepLanguage
                activeUiLang={activeUiLang}
                titleLanguage={titleLanguage}
                isSaving={isSaving}
                onChangeUiLang={handleChangeUiLang}
                onChangeTitleLang={setTitleLanguage}
              />
            )}

            {currentStep === STEP_FOLDER && (
              <StepFolder
                folderPath={folderPath}
                isSaving={isSaving}
                onPickFolder={handlePickFolder}
                cleanDisplayPath={cleanDisplayPath}
              />
            )}

            {currentStep === STEP_PLAYER && <StepPlayer {...stepPlayerProps} />}

            {currentStep === STEP_TORRENTS && (
              <StepTorrents
                userLanguage={userLanguage}
                resolution={resolution}
                selectedFansubs={selectedFansubs}
                customFansubs={customFansubs}
                visibleFansubOptions={visibleFansubOptions}
                principalFansub={principalFansub}
                customFansubInput={customFansubInput}
                isProbing={isProbing}
                isSaving={isSaving}
                probe={probe}
                customInputRef={customInputRef}
                onPickTorrentLanguage={handlePickTorrentLanguage}
                onChangeResolution={setResolution}
                onToggleFansub={toggleFansub}
                onSetPrincipalFansub={handleSetPrincipalFansub}
                onChangeCustomFansubInput={handleChangeCustomFansubInput}
                onAddCustomFansub={handleAddCustomFansub}
                onRemoveCustomFansub={handleRemoveCustomFansub}
                onPickProbeCategory={(category) => addCustomWithCategory(probe.name, category)}
                onCancelProbe={handleCancelProbe}
                onRetryProbe={handleRetryProbe}
                onOpenExternalDownload={handleOpenExternalDownload}
                qbittorrentUrl={QBITTORRENT_DOWNLOAD_URL}
              />
            )}

            {currentStep === STEP_PREFS && (
              <StepPrefs
                watchMarkingMode={watchMarkingMode}
                watchProgressPercent={watchProgressPercent}
                watchPercentOptions={WATCH_PERCENT_OPTIONS}
                hasLiveTracking={hasValidPlayer && isSupportedTelemetryPlayer(playerConfig?.key)}
                deleteToTrash={deleteToTrash}
                completionCleanupPrompt={completionCleanupPrompt}
                closeBehavior={closeBehavior}
                ratingMode={ratingMode}
                diaryCriteria={diaryCriteria}
                newCriterionName={newCriterionName}
                isSaving={isSaving}
                onChangeWatchMarkingMode={setWatchMarkingMode}
                onChangeWatchProgressPercent={setWatchProgressPercent}
                onChangeDeleteToTrash={setDeleteToTrash}
                onChangeCompletionCleanup={setCompletionCleanupPrompt}
                onChangeCloseBehavior={setCloseBehavior}
                onChangeRatingMode={(nextMode) => {
                  setRatingMode(nextMode);
                  setErrorState(null);
                }}
                onRenameCriterion={handleCriterionRename}
                onRemoveCriterion={handleCriterionRemove}
                onChangeNewCriterionName={(value) => {
                  setNewCriterionName(value);
                  setErrorState(null);
                }}
                onAddCriterion={handleCriterionAdd}
                onResetCriteria={handleCriteriaReset}
              />
            )}

            {currentStep === STEP_REVIEW && (
              <StepReview rows={reviewRows} isSaving={isSaving} onGoToStep={goToStep} />
            )}

            {errorState && (
              <div className={styles.errorBox} role="alert">
                <AlertCircleIcon size={16} />
                <span>{t(errorState.key, errorState.params)}</span>
              </div>
            )}
          </div>
        </main>

        <footer className={styles.footer}>
          {currentStep > 1 && (
            <button
              type="button"
              className={styles.btnSecondary}
              disabled={isSaving}
              onClick={() => goToStep(currentStep - 1)}
            >
              {t("welcome.prevStep")}
            </button>
          )}
          <span className={styles.footerSpacer} />
          {currentStep < TOTAL_STEPS ? (
            <button
              type="button"
              className={styles.btnPrimary}
              disabled={
                isSaving ||
                (currentStep === STEP_FOLDER && !hasValidFolder) ||
                (currentStep === STEP_PLAYER && (!hasValidPlayer || isResolvingPlayer)) ||
                (currentStep === STEP_TORRENTS && !hasValidTorrents) ||
                (currentStep === STEP_PREFS && !hasValidPrefs)
              }
              onClick={handleNextStep}
            >
              {t("welcome.nextStep")}
            </button>
          ) : (
            <button
              type="button"
              className={styles.btnPrimary}
              disabled={!canFinish || isSaving || isResolvingPlayer}
              onClick={() => void handleSave()}
            >
              {isSaving ? t("welcome.saving") : t("welcome.saveAndEnter")}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}

export default WelcomeSetupModal;
