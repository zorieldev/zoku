import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { openUrl } from '@tauri-apps/plugin-opener';
import { useStore } from '../hooks/useStore';
import { useToast } from '../hooks/useToast';
import { useTorrent } from '../context/TorrentContext';
import {
  hasConfiguredFansubs,
  getPrincipalFansub,
  getPreferredResolution,
  getFansubsByLanguage,
  getFansubConfig,
  isSpanishUser,
  getCategoryForTab,
  getRecommendedTorrentPreset,
  buildPersistedFansubConfig,
} from '../utils/torrentConfig';
import { normalizeUiLanguage } from '../i18n';
import { deriveTorrentLinkFields, applyTorrentLinkFields } from '../utils/torrentLinking';
import { fetchNyaaFeed, formatNyaaError, getCachedNyaaFeed } from '../services/nyaa';
import FansubOnboardingModal from '../components/ui/FansubOnboardingModal';
import HudHeader from '../components/ui/HudHeader';
import { SyncStatusBadge } from '../components/ui/SyncStatusBadge';
import TacticalTabs from '../components/ui/TacticalTabs';
import { ContextualGuide, GuideHelpTrigger } from '../components/ui/ContextualGuide';
import { Tooltip } from '../components/ui/Tooltip';
import { SearchIcon, CloseIcon, DownloadIcon, CheckIcon, SettingsIcon } from '../components/icons';
import { formatTime24h } from '../utils/dateFormat';
import styles from './TorrentPage.module.css';

const QBITTORRENT_DOWNLOAD_URL = 'https://www.qbittorrent.org/download';
const RESOLUTION_PATTERN = /\b(?:2160p|1080p|720p|480p|360p)\b/i;

function TorrentPage() {
  const { t, i18n } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const { data: storeData, setMyAnimes, setSettings } = useStore();
  const { showToast } = useToast();
  const {
    data: contextItems,
    isLoading: contextLoading,
    error: contextError,
    lastFetch: contextLastFetch,
    refresh: contextRefresh,
    getItemsForFansub,
    ingestTorrentItems,
  } = useTorrent();

  const hasConfig = hasConfiguredFansubs(storeData.settings);
  const userIsSpanish = isSpanishUser(storeData.settings);
  const principalFansub = getPrincipalFansub(storeData.settings);
  const preferredRes = useMemo(
    () => getPreferredResolution(storeData.settings),
    [storeData.settings],
  );

  const [langMode, setLangMode] = useState(() => {
    if (location.state?.langMode === 'es' || location.state?.langMode === 'en') {
      return location.state.langMode;
    }

    const targetTab = location.state?.activeTab;
    if (targetTab && targetTab !== 'general') {
      const targetFansub = getFansubConfig(storeData.settings, targetTab);
      if (targetFansub?.language === 'es') return 'es';
    }

    return 'en';
  });

  const [spanishSuffix, setSpanishSuffix] = useState(null);

  const visibleFansubs = useMemo(() => {
    return getFansubsByLanguage(storeData.settings, langMode);
  }, [storeData.settings, langMode]);

  const fansubTabs = useMemo(() => {
    return [
      { id: 'general', label: t('pages.torrents.generalTab') },
      ...visibleFansubs.map((fansub) => ({
        id: fansub.name,
        label: fansub.name,
        suffix: fansub.principal ? '⭐' : undefined,
      })),
    ];
  }, [visibleFansubs, t]);

  const [activeTab, setActiveTab] = useState(location.state?.activeTab || 'general');
  const [searchInput, setSearchInput] = useState(location.state?.searchInput || '');
  const [activeQuery, setActiveQuery] = useState(() => {
    if (location.state?.activeQuery) return location.state.activeQuery;
    if (location.state?.animeTitle) {
      const episode = location.state?.epNumber;
      const baseQuery = episode
        ? `${location.state.animeTitle} ${episode}`
        : location.state.animeTitle;
      return !preferredRes || RESOLUTION_PATTERN.test(baseQuery)
        ? baseQuery
        : `${baseQuery} ${preferredRes}`;
    }
    return '';
  });

  const [items, setItems] = useState([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);
  const [lastFetchTime, setLastFetchTime] = useState(null);

  const requestIdRef = useRef(0);
  const searchInputRef = useRef(null);

  const targetAnimeId = location.state?.malId;

  // Pestaña contextual cuando coincide con el fansub principal, sin consulta manual y en modo inglés
  const isContextBackedTab =
    activeTab === principalFansub && activeQuery === '' && langMode === 'en';

  const stripResolution = useCallback((query) => {
    return query
      .replace(new RegExp(RESOLUTION_PATTERN.source, 'gi'), '')
      .replace(/\s+/g, ' ')
      .trim();
  }, []);

  const fetchTorrents = useCallback(
    async (tab, query, force = false) => {
      const requestId = ++requestIdRef.current;
      setIsLoading(true);
      setError(null);

      const category = getCategoryForTab(storeData.settings, tab, principalFansub, langMode);

      try {
        const result = await fetchNyaaFeed({
          fansub: tab === 'general' ? '' : tab,
          query,
          category,
          force,
        });

        if (requestId !== requestIdRef.current) return;
        setItems(result.data);
        setLastFetchTime(result.timestamp || Date.now());
        if (
          typeof ingestTorrentItems === 'function' &&
          tab !== 'general' &&
          Array.isArray(result.data) &&
          result.data.length > 0
        ) {
          ingestTorrentItems(tab, result.data);
        }
      } catch (fetchError) {
        if (requestId !== requestIdRef.current) return;
        console.error('[TorrentPage] Fetch error:', fetchError);
        setError(formatNyaaError(fetchError));
        setItems([]);
      } finally {
        // Misma guarda que en try/catch pero sin `return` en finally:
        // los requests obsoletos simplemente no tocan estado.
        if (requestId === requestIdRef.current) {
          setIsLoading(false);
        }
      }
    },
    [ingestTorrentItems, langMode, principalFansub, storeData.settings],
  );

  const buildFullQuery = useCallback(() => {
    const baseQuery = langMode === 'es' ? stripResolution(activeQuery) : activeQuery;
    // En modo español, añade el sufijo activo si la pestaña es general
    if (langMode === 'es' && spanishSuffix && activeTab === 'general') {
      return `${baseQuery} ${spanishSuffix}`.trim();
    }
    // En modo inglés en la pestaña principal, añade la resolución cuando hay consulta manual sin resolución previa
    if (
      langMode === 'en' &&
      activeTab === principalFansub &&
      baseQuery &&
      preferredRes &&
      !RESOLUTION_PATTERN.test(baseQuery)
    ) {
      return `${baseQuery} ${preferredRes}`.trim();
    }
    return baseQuery;
  }, [
    langMode,
    spanishSuffix,
    activeTab,
    activeQuery,
    stripResolution,
    principalFansub,
    preferredRes,
  ]);

  const checkCached = useCallback((fansub, query, category) => {
    return getCachedNyaaFeed({ fansub, query, category });
  }, []);

  useEffect(() => {
    if (!hasConfig) return;

    if (isContextBackedTab) {
      let principalItems =
        typeof getItemsForFansub === 'function' ? getItemsForFansub(principalFansub) : [];
      if ((!principalItems || principalItems.length === 0) && Array.isArray(contextItems)) {
        principalItems = contextItems.filter(
          (item) =>
            !item.fansub ||
            item.fansub.toLowerCase() === String(principalFansub || '').toLowerCase(),
        );
      }
      setItems(principalItems || []);
      setError(contextError);
      setLastFetchTime(contextLastFetch);
      setIsLoading(contextLoading);
      return;
    }

    const fullQuery = buildFullQuery();
    const fansub = activeTab === 'general' ? '' : activeTab;
    const category = getCategoryForTab(storeData.settings, activeTab, principalFansub, langMode);

    const cached = checkCached(fansub, fullQuery, category);
    if (cached && Array.isArray(cached.data)) {
      setItems(cached.data);
      if (cached.timestamp) {
        setLastFetchTime(cached.timestamp);
      }
      setError(null);
      setIsLoading(false);
      return;
    }

    fetchTorrents(activeTab, fullQuery, false);
  }, [
    activeTab,
    activeQuery,
    spanishSuffix,
    langMode,
    contextError,
    contextItems,
    contextLastFetch,
    contextLoading,
    fetchTorrents,
    getItemsForFansub,
    hasConfig,
    isContextBackedTab,
    buildFullQuery,
    checkCached,
    principalFansub,
    storeData.settings,
  ]);

  useEffect(() => {
    if (location.state?.searchInput && searchInputRef.current) {
      searchInputRef.current.focus();
      searchInputRef.current.select();
    }
    // Intencional: solo al montar (cuando llegas desde otra pagina con un
    // termino de busqueda). Si location.state cambiara en vivo, re-enfocar
    // robaria el foco mientras el usuario interactua.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleTabClick = (tab) => {
    // Al entrar a general desde otra pestaña en modo español, restablece el sufijo a esp
    if (tab === 'general' && langMode === 'es' && activeTab !== 'general') {
      setSpanishSuffix((prev) => (prev === null ? 'esp' : prev));
    }

    // Al pulsar de nuevo sobre general, alterna entre esp y spa
    if (tab === 'general' && langMode === 'es' && activeTab === 'general') {
      setSpanishSuffix((prev) => {
        if (prev === null) return 'esp';
        return prev === 'esp' ? 'spa' : 'esp';
      });
    }

    // Al cambiar de pestaña con el campo vacío, limpia activeQuery para mostrar el feed de la pestaña
    if (tab !== activeTab && !searchInput.trim()) {
      setActiveQuery('');
    } else if (tab === activeTab && searchInput.trim()) {
      setActiveQuery(searchInput.trim());
    }

    if (tab !== activeTab) {
      setActiveTab(tab);
    }
  };

  const commitSearch = useCallback(() => {
    const trimmed = searchInput.trim();
    setActiveQuery(trimmed);
    if (langMode === 'es') {
      setSpanishSuffix(null);
    }
  }, [searchInput, langMode]);

  const handleSearchKeyDown = (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      commitSearch();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      handleClearSearch();
    }
  };

  const handleSearchCurrentTab = () => {
    commitSearch();
  };

  const handleClearSearch = () => {
    setSearchInput('');
    setActiveQuery('');
  };

  const handleRefresh = () => {
    if (isContextBackedTab) {
      contextRefresh();
      return;
    }
    const fullQuery = buildFullQuery();
    fetchTorrents(activeTab, fullQuery, true);
  };

  const handleOpenLink = async (url) => {
    if (!url) return;
    try {
      const parsed = new URL(url);
      if (!['http:', 'https:'].includes(parsed.protocol)) return;
      await openUrl(url);
    } catch (openError) {
      console.error('Error opening link:', openError);
    }
  };

  const handleDownloadClick = async (item) => {
    const url = item.magnet || item.download_url;
    if (!url) return;

    try {
      await openUrl(url);
      showToast(
        url.startsWith('magnet:')
          ? t('pages.torrents.magnetOpenedToast')
          : t('pages.torrents.torrentDownloadingToast'),
        'info',
      );
    } catch (e) {
      console.error('[Download] openUrl failed, trying safe fallback:', e);
      if (url.startsWith('magnet:')) {
        try {
          await navigator.clipboard.writeText(url);
          showToast(t('pages.torrents.magnetCopiedToast'), 'info');
        } catch {
          showToast(t('pages.torrents.openLinkErrorToast'), 'error');
        }
      } else {
        window.open(url, '_blank');
      }
    }

    if (targetAnimeId) {
      const linkFields = item?.title ? deriveTorrentLinkFields(item.title) : null;
      try {
        await setMyAnimes((prev) => {
          const current = prev[targetAnimeId];
          if (!current) return prev;

          const withIntent = {
            ...current,
            downloadIntentAt: new Date().toISOString(),
            downloadTrackingMode: null,
            rejectedSuggestion: null,
            lastUpdated: new Date().toISOString(),
          };

          if (linkFields) {
            const withAlias = applyTorrentLinkFields(withIntent, linkFields, { myAnimes: prev });
            return { ...prev, [targetAnimeId]: withAlias || withIntent };
          }

          return { ...prev, [targetAnimeId]: withIntent };
        });
      } catch (err) {
        console.error('[Download] Error persisting download intent:', err);
      }
    }
  };

  const formatDate = (dateString) => {
    try {
      const date = new Date(dateString);
      const dateLocale = i18n.language?.startsWith('en') ? 'en-US' : 'es';
      return `${date.toLocaleDateString(dateLocale)} ${formatTime24h(date)}`;
    } catch {
      return dateString;
    }
  };

  const switchLangMode = useCallback(
    (newMode) => {
      const committedQuery = activeQuery.trim() || searchInput.trim();
      const hasQuery = committedQuery.length > 0;
      const targetVisibleFansubs = getFansubsByLanguage(storeData.settings, newMode);
      const nextTab =
        activeTab === 'general' || targetVisibleFansubs.some((fansub) => fansub.name === activeTab)
          ? activeTab
          : 'general';

      setLangMode(newMode);

      if (hasQuery) {
        setActiveTab(nextTab);
        setActiveQuery(committedQuery);
        setSearchInput(committedQuery);
        setSpanishSuffix(null);
        return;
      }

      if (newMode !== 'es') {
        setSpanishSuffix(null);
      }

      if (newMode === 'en') {
        // En modo inglés vuelve al fansub principal sin consulta; la resolución se aplica internamente sin mostrarse en el input
        setActiveTab(principalFansub || 'general');
        setActiveQuery('');
        setSearchInput('');
      } else {
        // En modo español cambia a general con sufijo "esp" por defecto
        setActiveTab('general');
        setActiveQuery('');
        setSearchInput('');
        setSpanishSuffix('esp');
      }
    },
    [activeQuery, searchInput, storeData.settings, activeTab, principalFansub],
  );

  const [setupLang, setSetupLang] = useState(() => normalizeUiLanguage(storeData.settings?.uiLanguage || i18n.language));
  const [isSavingSetup, setIsSavingSetup] = useState(false);
  const [setupError, setSetupError] = useState('');
  const [showCustomModal, setShowCustomModal] = useState(false);
  const [isGuideOpen, setIsGuideOpen] = useState(false);
  const setupSavingRef = useRef(false);

  const recommendedPreset = useMemo(
    () => getRecommendedTorrentPreset(setupLang, preferredRes),
    [setupLang, preferredRes],
  );

  const handleConfirmQuickSetup = useCallback(async () => {
    if (setupSavingRef.current || typeof setSettings !== 'function') return;
    setupSavingRef.current = true;
    setIsSavingSetup(true);
    setSetupError('');
    try {
      const fansubsData = recommendedPreset.fansubNames.map((name) =>
        buildPersistedFansubConfig(name, {
          principal: name.toLowerCase() === String(recommendedPreset.principal || '').toLowerCase(),
        }),
      );
      await setSettings((previous) => ({
        ...previous,
        torrent: {
          ...(previous?.torrent || {}),
          resolution: recommendedPreset.resolution,
          language: recommendedPreset.language,
          fansubs: fansubsData,
        },
      }));
      setLangMode(recommendedPreset.language === 'es' ? 'es' : 'en');
      if (recommendedPreset.language === 'es') {
        setActiveTab('general');
        setSpanishSuffix('esp');
      } else if (recommendedPreset.principal) {
        setActiveTab(recommendedPreset.principal);
      }
    } catch (saveErr) {
      console.error('[TorrentPage] Error guardando configuración de fuentes:', saveErr);
      setSetupError(t('pages.torrents.setup.saveError'));
    } finally {
      setupSavingRef.current = false;
      setIsSavingSetup(false);
    }
  }, [recommendedPreset, setSettings, t]);

  const handleOpenQbittorrent = useCallback(async () => {
    try {
      await openUrl(QBITTORRENT_DOWNLOAD_URL);
    } catch (linkErr) {
      console.error('[TorrentPage] Error abriendo qBittorrent:', linkErr);
    }
  }, []);

  if (!hasConfig) {
    return (
      <div className={styles.page}>
        <HudHeader
          title={t('pages.torrents.title')}
          kicker={t('pages.torrents.kicker')}
        />

        <section className={styles.setupPanel} aria-labelledby="torrent-setup-title">
          <div className={styles.setupHeader}>
            <h2 id="torrent-setup-title" className={styles.setupTitle}>
              {t('pages.torrents.setup.title')}
            </h2>
            <p className={styles.setupDesc}>{t('pages.torrents.setup.desc')}</p>
          </div>

          <div className={styles.setupLangGrid}>
            <button
              type="button"
              className={styles.setupLangCard}
              data-active={setupLang === 'es' ? 'true' : 'false'}
              aria-pressed={setupLang === 'es'}
              disabled={isSavingSetup}
              onClick={() => setSetupLang('es')}
            >
              <span className={styles.setupCardTitle}>{t('welcome.langCardEsTitle')}</span>
              <span className={styles.setupCardDesc}>{t('welcome.langCardEsDesc')}</span>
            </button>

            <button
              type="button"
              className={styles.setupLangCard}
              data-active={setupLang === 'en' ? 'true' : 'false'}
              aria-pressed={setupLang === 'en'}
              disabled={isSavingSetup}
              onClick={() => setSetupLang('en')}
            >
              <span className={styles.setupCardTitle}>{t('welcome.langCardEnTitle')}</span>
              <span className={styles.setupCardDesc}>{t('welcome.langCardEnDesc')}</span>
            </button>
          </div>

          <div className={styles.setupPresetSummary}>
            <CheckIcon size={15} />
            <span>
              {t('welcome.presetSummaryText', {
                resolution: recommendedPreset.resolution,
                fansubs: recommendedPreset.fansubNames.join(', '),
              })}
            </span>
          </div>

          <div className={styles.setupClientBox}>
            <div className={styles.setupClientCopy}>
              <strong>{t('guides.torrents.step1Title')}</strong>
              <span>{t('guides.torrents.step1Desc')}</span>
              <span className={styles.setupQbTip}>{t('pages.torrents.setup.qbTip')}</span>
            </div>
            <button
              type="button"
              className={styles.setupLinkBtn}
              onClick={() => void handleOpenQbittorrent()}
            >
              <DownloadIcon size={14} />
              <span>{t('guides.torrents.qbittorrentLink')}</span>
            </button>
          </div>

          {setupError && (
            <p className={styles.setupError} role="alert">
              {setupError}
            </p>
          )}

          <div className={styles.setupActions}>
            <button
              type="button"
              className={styles.setupPrimaryBtn}
              disabled={isSavingSetup}
              onClick={() => void handleConfirmQuickSetup()}
            >
              <CheckIcon size={15} />
              <span>
                {isSavingSetup ? t('common.saving') : t('pages.torrents.setup.activateBtn')}
              </span>
            </button>

            <button
              type="button"
              className={styles.setupSecondaryBtn}
              disabled={isSavingSetup}
              onClick={() => setShowCustomModal(true)}
            >
              <SettingsIcon size={15} />
              <span>{t('pages.torrents.setup.customizeBtn')}</span>
            </button>
          </div>
        </section>

        {showCustomModal && (
          <FansubOnboardingModal
            onComplete={() => setShowCustomModal(false)}
            onCancel={() => setShowCustomModal(false)}
          />
        )}
      </div>
    );
  }

  const effectiveLastFetch = isContextBackedTab ? contextLastFetch : lastFetchTime;
  const effectiveRefreshing = isContextBackedTab ? contextLoading : isLoading;

  return (
    <div className={styles.page}>
      <HudHeader
        title={t('pages.torrents.title')}
        kicker={t('pages.torrents.kicker')}
        meta={
          <div className={styles.archiveMeta}>
            <span>
              <strong>{items.length}</strong> {t('pages.torrents.results')}
            </span>
            <span className={styles.metaDot} aria-hidden="true">·</span>
            <span>
              {t('pages.torrents.channel')} <strong>{(activeTab === 'general' ? t('pages.torrents.generalTab') : activeTab).toUpperCase()}</strong>
            </span>
            {userIsSpanish && (
              <>
                <span className={styles.metaDot} aria-hidden="true">·</span>
                <span>
                  {t('pages.torrents.mode')} <strong>{langMode.toUpperCase()}</strong>
                </span>
              </>
            )}
          </div>
        }
        rightSlot={
          <div className={styles.headerActionsRow}>
            <SyncStatusBadge
              timestamp={effectiveLastFetch}
              onRefresh={handleRefresh}
              isRefreshing={effectiveRefreshing}
              variant="compact"
              label={t('pages.torrents.feedsLabel')}
              refreshTitle={t('common.refresh')}
            />
            <GuideHelpTrigger
              label={t('guides.common.openGuideAria')}
              isActive={isGuideOpen}
              onClick={() => setIsGuideOpen((prev) => !prev)}
            />
          </div>
        }
      />

      <div className={styles.subBar}>
        <div className={styles.leftControls}>
          <div className={styles.langGroup} role="group" aria-label={t('pages.torrents.langGroupAria')}>
            <button
              type="button"
              className={[styles.langBtn, langMode === 'en' && styles.langBtnActive].filter(Boolean).join(' ')}
              onClick={() => switchLangMode('en')}
              aria-label={t('pages.torrents.langEnAria')}
              aria-pressed={langMode === 'en'}
            >
              {t('pages.torrents.langEn')}
            </button>
            <button
              type="button"
              className={[styles.langBtn, langMode === 'es' && styles.langBtnActive].filter(Boolean).join(' ')}
              onClick={() => switchLangMode('es')}
              aria-label={t('pages.torrents.langEsAria')}
              aria-pressed={langMode === 'es'}
            >
              {t('pages.torrents.langEs')}
            </button>
          </div>

          <div className={styles.tabDivider} aria-hidden="true" />

          <div className={styles.fansubSection}>
            <TacticalTabs
              tabs={fansubTabs}
              activeTab={activeTab}
              onChange={handleTabClick}
              ariaLabel={t('pages.torrents.fansubTabsAria')}
            />
            {langMode === 'es' && (
              <button
                type="button"
                className={[styles.suffixPill, (!spanishSuffix || activeTab !== 'general') && styles.suffixPillInactive].filter(Boolean).join(' ')}
                onClick={() => {
                  if (activeTab !== 'general') {
                    setActiveTab('general');
                    setActiveQuery('');
                    setSearchInput('');
                  }
                  if (spanishSuffix === 'esp') setSpanishSuffix('spa');
                  else if (spanishSuffix === 'spa') setSpanishSuffix(null);
                  else setSpanishSuffix('esp');
                }}
                aria-label={t('pages.torrents.suffixAria', { value: spanishSuffix ? spanishSuffix.toUpperCase() : t('pages.torrents.suffixOff') })}
                aria-pressed={!!spanishSuffix}
              >
                {spanishSuffix ? `[${spanishSuffix.toUpperCase()}]` : '[OFF]'}
              </button>
            )}
          </div>
        </div>
      </div>

      <div className={styles.commandBar}>
        <div className={styles.searchIconWrap} aria-hidden="true">
          <SearchIcon size={16} />
        </div>
        <input
          ref={searchInputRef}
          type="text"
          className={styles.searchInput}
          placeholder={
            langMode === 'es' && activeTab === 'general' && spanishSuffix
              ? t('pages.torrents.placeholderSuffix', { suffix: spanishSuffix.toUpperCase() })
              : langMode === 'es'
                ? t('pages.torrents.placeholderEs')
                : activeTab === 'general'
                  ? t('pages.torrents.placeholderGeneral')
                  : t('pages.torrents.placeholderFansub', { fansub: activeTab })
          }
          value={searchInput}
          onChange={(event) => setSearchInput(event.target.value)}
          onKeyDown={handleSearchKeyDown}
          aria-label={t('pages.torrents.searchInputAria')}
        />
        {searchInput.trim() && (
          <button
            type="button"
            className={styles.clearBtn}
            onClick={handleClearSearch}
            aria-label={t('pages.torrents.clearSearchAria')}
          >
            <CloseIcon size={14} />
          </button>
        )}
        <button
          type="button"
          className={styles.searchSubmitBtn}
          onClick={handleSearchCurrentTab}
          disabled={!searchInput.trim() || isLoading}
        >
          {t('pages.torrents.searchBtn')}
        </button>
      </div>

      {isGuideOpen && (
        <ContextualGuide
          kicker={t('guides.torrents.kicker')}
          title={t('guides.torrents.title')}
          items={[
            { title: t('guides.torrents.step1Title'), detail: t('guides.torrents.step1Desc') },
            { title: t('guides.torrents.step2Title'), detail: t('guides.torrents.step2Desc') },
            { title: t('guides.torrents.step3Title'), detail: t('guides.torrents.step3Desc') },
          ]}
          links={[
            {
              label: t('guides.torrents.qbittorrentLink'),
              url: QBITTORRENT_DOWNLOAD_URL,
              domain: 'qbittorrent.org',
            },
          ]}
          action={
            !storeData.folderPath
              ? {
                  label: t('guides.torrents.configureFolderAction'),
                  onClick: () => navigate('/configuration?section=library'),
                }
              : null
          }
          onClose={() => setIsGuideOpen(false)}
        />
      )}

      <div>
        {isLoading ? (
          <div className={styles.tableContainer}>
            <div className={styles.skeletonContainer} aria-busy="true">
              {[1, 2, 3, 4, 5].map((item) => (
                <div key={item} className={styles.skeletonRow} />
              ))}
            </div>
          </div>
        ) : error ? (
          <div className={styles.errorState} role="alert" aria-live="assertive">
            <div className={styles.glyph} aria-hidden="true">[ ! ]</div>
            <p>{error}</p>
            <button type="button" className={styles.retryBtn} onClick={handleRefresh}>
              {t('common.retry').toUpperCase()}
            </button>
          </div>
        ) : items.length === 0 ? (
          <div className={styles.emptyState}>
            <div className={styles.glyph} aria-hidden="true">[ Ø ]</div>
            <p>
              {activeQuery
                ? t('pages.torrents.emptyQuery', { query: activeQuery, tab: activeTab })
                : langMode === 'es' && spanishSuffix
                  ? t('pages.torrents.emptySuffix', { suffix: spanishSuffix })
                  : t('pages.torrents.emptyDefault')}
            </p>
          </div>
        ) : (
          <div className={styles.tableContainer}>
            <div className={styles.tableWrapper}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th className={styles.colTitle}>{t('pages.torrents.colTitle')}</th>
                    <th className={styles.colFansub}>{t('pages.torrents.colFansub')}</th>
                    <th className={styles.colSize}>{t('pages.torrents.colSize')}</th>
                    <th className={styles.colSeeders} aria-label={t('pages.torrents.colPeersAria')}>S / L</th>
                    <th className={styles.colDate}>{t('pages.torrents.colDate')}</th>
                    <th className={styles.colAction}>{t('pages.torrents.colActions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item, index) => (
                    <tr
                      key={`${item.info_hash || item.download_url || item.magnet || 'torrent'}-${index}`}
                      className={styles.tableRow}
                      onClick={(e) => {
                        if (e.target.closest(`.${styles.colAction}`)) return;
                        handleOpenLink(item.view_url);
                      }}
                    >
                      <td className={styles.colTitle}>
                        <button
                          type="button"
                          className={styles.titleClickable}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleOpenLink(item.view_url);
                          }}
                        >
                          {item.title}
                        </button>
                      </td>
                      <td className={styles.colFansub}>
                        <span className={styles.fansubBadge}>{item.fansub}</span>
                      </td>
                      <td className={styles.colSize}>{item.size}</td>
                      <td className={styles.colSeeders}>
                        <span
                          className={
                            item.seeders >= 10
                              ? styles.seedersHigh
                              : item.seeders > 0
                                ? styles.seedersMed
                                : styles.seedersLow
                          }
                        >
                          <span className={styles.peerIndicator} aria-hidden="true">
                            {item.seeders >= 10 ? "↑" : item.seeders > 0 ? "~" : "×"}
                          </span>
                          {item.seeders}
                        </span>{' '}
                        / <span className={styles.leechers}>{item.leechers}</span>
                      </td>
                      <td className={styles.colDate}>{formatDate(item.date)}</td>
                      <td className={styles.colAction}>
                        <Tooltip text={item.magnet ? t('pages.torrents.magnetTooltip') : t('pages.torrents.torrentFileTooltip')}>
                          <button
                            type="button"
                            className={styles.downloadBtn}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDownloadClick(item);
                            }}
                            aria-label={t('pages.torrents.downloadAria', { title: item.title })}
                          >
                            <DownloadIcon size={14} />
                          </button>
                        </Tooltip>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default TorrentPage;
