import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useStore } from '../hooks/useStore';
import i18n from '../i18n';
import { createRatingDraftService, mergeRatingDraft, ratingDraftKey, ratingDraftValue } from '../services/ratingDrafts';
import { createRatingAutosave } from '../services/ratingAutosave';
import { createEpisodeRatingSessions } from '../services/episodeRatingSessions';
import { createSeriesScoreAutosave } from '../services/seriesScoreAutosave';
import { isLibraryIncident, isVisibleInboxItem } from '../utils/activityEvents';
import {
  calculateCriteriaAverage,
  getEpisodeRating,
  hasEpisodeReview,
  updateSeriesRating,
  updateSeriesReview,
  upsertEpisodeRating,
} from '../utils/ratings';

const RatingContext = createContext(null);

const EMPTY_PENDING_ITEMS = [];

export function RatingProvider({ children }) {
  const { data, loading, loadError, reloadStore, updateTransaction, registerDataReset, registerDataRestore, getLatestStoreSnapshot, setInboxItems, setSettings } = useStore();
  const [autoOpenReviewId, setAutoOpenReviewId] = useState(null);
  const [deferredItemIds, setDeferredItemIds] = useState(() => new Set());
  const dataRef = useRef(data);
  const getSnapshotRef = useRef(getLatestStoreSnapshot);
  getSnapshotRef.current = getLatestStoreSnapshot;
  const commitRecordRef = useRef(null);
  const serviceRef = useRef(null);
  if (!serviceRef.current) serviceRef.current = createRatingDraftService({
    getAnime: (id) => (getSnapshotRef.current?.() ?? dataRef.current).myAnimes?.[id],
    getDefaultMode: () => (getSnapshotRef.current?.() ?? dataRef.current).settings?.diaryConfig?.mode,
    commit: (record) => commitRecordRef.current(record),
  });
  const draftService = serviceRef.current;
  const autosaveRef = useRef(null), sessionsRef = useRef(null), seriesRef = useRef(null);
  if (!autosaveRef.current) autosaveRef.current = createRatingAutosave({ service: draftService, onFailure: (key, message) => {
    if (!draftService.isMounted(key)) window.dispatchEvent(new CustomEvent('zoku:rating-save-failed', { detail: { key, message } }));
  } });
  if (!sessionsRef.current) sessionsRef.current = createEpisodeRatingSessions();
  if (!seriesRef.current) seriesRef.current = createSeriesScoreAutosave({ coordinator: autosaveRef.current });
  const ratingAutosave = autosaveRef.current, entrySessions = sessionsRef.current, seriesAutosave = seriesRef.current;
  useEffect(() => { ratingAutosave.start(); return () => ratingAutosave.pause(); }, [ratingAutosave]);
  const hasAnime = useCallback((id) => Boolean(data.myAnimes?.[id]), [data.myAnimes]);
  useEffect(() => registerDataReset?.(draftService.prepareReset), [registerDataReset, draftService]);
  useEffect(
    () =>
      registerDataRestore?.(async () => {
        const handle = await draftService.prepareRestore();
        return {
          abort: handle.abort,
          reload: async () => {
            setAutoOpenReviewId(null);
            setDeferredItemIds(new Set());
            await handle.reload();
          },
        };
      }),
    [registerDataRestore, draftService],
  );
  useEffect(() => {
    if (!loading && !loadError) void draftService.load();
    return () => { void draftService.flush().catch(() => {}); };
  }, [draftService, loading, loadError]);
  const quickRatingPrompt = null;

  useEffect(() => {
    dataRef.current = data;
  }, [data]);

  const enqueueReviewSession = useCallback(async () => null, []);
  const enqueueSeriesReview = useCallback(async () => null, []);

  const markInboxItemRead = useCallback(
    async (itemId) => {
      if (!itemId) return false;
      let visible = false;
      await setInboxItems((previous, state) =>
        (Array.isArray(previous) ? previous : []).map((item) => {
          if (item.id !== itemId || !isVisibleInboxItem(item, state.folderPath)) return item;
          visible = true;
          return item.readAt ? item : { ...item, readAt: new Date().toISOString() };
        }), { awaitSave: true },
      );
      return visible;
    },
    [setInboxItems],
  );

  const deferInboxItem = useCallback(
    async (itemId, episodeNumber = null) => {
      if (!itemId) return;
      await markInboxItemRead(itemId);
      if (Number.isFinite(episodeNumber)) {
        setDeferredItemIds((previous) => new Set(previous).add(`${itemId}:${episodeNumber}`));
        return;
      }
      setDeferredItemIds((previous) => new Set(previous).add(itemId));
    },
    [markInboxItemRead],
  );

  const restoreInboxItem = useCallback((itemId) => {
    if (!itemId) return;
    setDeferredItemIds((previous) => {
      if (!previous.has(itemId)) return previous;
      const next = new Set(previous);
      next.delete(itemId);
      return next;
    });
  }, []);

  const dismissInboxItem = useCallback(
    async (itemId, episodeNumber = null) => {
      if (!itemId) return;
      if (Number.isFinite(episodeNumber)) {
        await setInboxItems((previous) =>
          (Array.isArray(previous) ? previous : [])
            .map((item) => {
              if (item.id !== itemId) return item;
              const remaining = (item.episodeNumbers || []).filter((ep) => ep !== episodeNumber);
              return remaining.length > 0 ? { ...item, episodeNumbers: remaining } : null;
            })
            .filter(Boolean),
        );
        return;
      }
      setDeferredItemIds((previous) => {
        if (!previous.has(itemId)) return previous;
        const next = new Set(previous);
        next.delete(itemId);
        return next;
      });

      const currentItems = Array.isArray(dataRef.current?.inboxItems)
        ? dataRef.current.inboxItems
        : [];
      const targetItem = currentItems.find((item) => item.id === itemId);

      if (targetItem?.type === 'unlinked_media' && setSettings) {
        const folderKey = targetItem.meta?.folderKey || targetItem.title;
        const fileCount = targetItem.meta?.fileCount || 0;
        if (folderKey) {
          await setSettings((prevSettings) => ({
            ...prevSettings,
            dismissedUnlinkedFolders: {
              ...(prevSettings?.dismissedUnlinkedFolders || {}),
              [folderKey]: fileCount,
            },
          }));
        }
      }

      await setInboxItems((previous, state) =>
        (Array.isArray(previous) ? previous : []).flatMap((item) => {
          if (item.id !== itemId || !isVisibleInboxItem(item, state.folderPath)) return [item];
          if (isLibraryIncident(item)) return [{ ...item, dismissedAt: item.dismissedAt || new Date().toISOString() }];
          return [];
        }),
        { awaitSave: true },
      );
    },
    [setInboxItems, setSettings],
  );

  const transact = useCallback(async updater => {
    const result = await updateTransaction(updater);
    dataRef.current = result;
    return result;
  }, [updateTransaction]);

  const resolvedInbox = (items, animeId, anime, episodes = [], review = false) => (Array.isArray(items) ? items : []).flatMap(item => {
    if (String(item.animeId) !== String(animeId)) return [item];
    if (review && item.type === 'series_review' && anime.seriesReview?.trim()) return [];
    if (item.type !== 'review_session') return [item];
    const remaining = (item.episodeNumbers || []).filter(episode => !episodes.includes(episode) || !hasEpisodeReview(getEpisodeRating(anime, episode)));
    return remaining.length === (item.episodeNumbers || []).length ? [item] : remaining.length ? [{
      ...item,
      episodeNumbers: remaining,
      readAt: new Date().toISOString()
    }] : [];
  });

  const saveReviewSession = useCallback(async ({
    animeId,
    reviews
  }) => {
    const entries = Object.entries(reviews || {});
    if (!animeId || !entries.length) return;
    await transact(state => {
      let anime = state.myAnimes?.[animeId];
      if (!anime) throw new Error(i18n.t('pages.errors.seriesUnavailable'));
      for (const [episode, patch] of entries) {
        const snapshot = {
          ...ratingDraftValue(anime, 'episode', Number(episode)),
          ...patch
        };
        if (Object.hasOwn(patch, 'criteria') && !Object.hasOwn(patch, 'score')) { snapshot.score = calculateCriteriaAverage(snapshot.criteria); snapshot.evaluationMode = 'criteria'; }
        if (Object.hasOwn(patch, 'score') && !Object.hasOwn(patch, 'criteria') && !patch.evaluationMode) { snapshot.evaluationMode = 'simple'; snapshot.directScore = patch.score; }
        anime = upsertEpisodeRating(anime, Number(episode), snapshot);
      }
      return {
        myAnimes: {
          ...state.myAnimes,
          [animeId]: anime
        },
        inboxItems: resolvedInbox(state.inboxItems, animeId, anime, entries.map(([episode]) => Number(episode)))
      };
    });
  }, [transact]);

  const saveSeriesRating = useCallback(async (animeId, input) => {
    await transact(state => {
      const anime = state.myAnimes?.[animeId];
      if (!anime) throw new Error(i18n.t('pages.errors.seriesUnavailable'));
      return {
        myAnimes: {
          ...state.myAnimes,
          [animeId]: updateSeriesRating(anime, input)
        }
      };
    });
  }, [transact]);

  const saveSeriesReview = useCallback(async (animeId, review) => {
    await transact(state => {
      const current = state.myAnimes?.[animeId];
      if (!current) throw new Error(i18n.t('pages.errors.seriesUnavailable'));
      const anime = updateSeriesReview(current, review);
      return {
        myAnimes: {
          ...state.myAnimes,
          [animeId]: anime
        },
        inboxItems: resolvedInbox(state.inboxItems, animeId, anime, [], true)
      };
    });
  }, [transact]);

  commitRecordRef.current = async record => {
    let result;
    await transact(state => {
      const current = state.myAnimes?.[record.animeId];
      if (!current) throw Object.assign(new Error(i18n.t('pages.errors.seriesUnavailableDraft')), {
        code: 'anime_missing'
      });
      const merged = mergeRatingDraft(record, ratingDraftValue(current, record.kind, record.target, record.scope));
      let anime;
      if (record.kind === 'episode') anime = upsertEpisodeRating(current, record.target, {
        ...ratingDraftValue(current, 'episode', record.target), ...merged
      });
      else if (record.target === 'review') anime = updateSeriesReview(current, merged.review);
      else if (record.target === 'score') anime = updateSeriesRating(current, merged);
      else anime = updateSeriesReview(updateSeriesRating(current, merged), merged.review);
      result = ratingDraftValue(anime, record.kind, record.target, record.scope);
      return {
        myAnimes: {
          ...state.myAnimes,
          [record.animeId]: anime
        },
        inboxItems: resolvedInbox(state.inboxItems, record.animeId, anime, record.kind === 'episode' ? [record.target] : [], record.kind === 'series' && record.target !== 'score')
      };
    });
    return result;
  };

  const stageRatingDraft = useCallback((animeId, kind, target, patch) => draftService.stage(animeId, kind, target, patch), [draftService]);

  const commitRatingDraft = useCallback((animeId, kind, target) => draftService.save(ratingDraftKey(animeId, kind, target)), [draftService]);

  const getRatingDraft = useCallback((animeId, kind, target) => draftService.get(ratingDraftKey(animeId, kind, target)), [draftService]);

  const getInboxItem = useCallback(
    (itemId) => data.inboxItems?.find((item) => item.id === itemId && isVisibleInboxItem(item, data.folderPath)) || null,
    [data.inboxItems, data.folderPath],
  );

  const pendingItems = EMPTY_PENDING_ITEMS;
  const visiblePendingItems = EMPTY_PENDING_ITEMS;

  const isInboxItemDeferred = useCallback(
    (itemId) => deferredItemIds.has(itemId),
    [deferredItemIds],
  );

  const unreadCount = 0;
  const infoItems = useMemo(
    () =>
      (Array.isArray(data.inboxItems) ? data.inboxItems : [])
        .filter((item) => item.status === 'info' && isVisibleInboxItem(item, data.folderPath))
        .sort(
          (first, second) =>
            new Date(second.createdAt).getTime() - new Date(first.createdAt).getTime(),
        ),
    [data.inboxItems, data.folderPath],
  );
  const unreadInfoCount = useMemo(
    () => infoItems.filter((item) => !item.readAt).length,
    [infoItems],
  );
  const totalUnreadCount = unreadInfoCount;

  const markAllInfoRead = useCallback(async (targetIds = null) => {
    const allowedIds = targetIds ? new Set(targetIds) : null;
    const nowIso = new Date().toISOString();
    await setInboxItems((previous, state) =>
      (Array.isArray(previous) ? previous : []).map((item) => {
        if (item.status !== 'info' || !isVisibleInboxItem(item, state.folderPath) || item.readAt) {
          return item;
        }
        if (allowedIds && !allowedIds.has(item.id)) return item;
        return { ...item, readAt: nowIso };
      }), { awaitSave: true },
    );
  }, [setInboxItems]);

  const markAllPendingRead = useCallback(async () => {}, []);

  const clearReadInfoItems = useCallback(async (targetIds = null) => {
    const allowedIds = targetIds ? new Set(targetIds) : null;
    const cleared = [];
    const nowIso = new Date().toISOString();
    await setInboxItems((previous, state) => {
      cleared.length = 0;
      return (Array.isArray(previous) ? previous : []).flatMap((item) => {
        if (item.status !== 'info' || !item.readAt || !isVisibleInboxItem(item, state.folderPath)) {
          return [item];
        }
        if (allowedIds && !allowedIds.has(item.id)) return [item];
        cleared.push(item);
        return isLibraryIncident(item)
          ? [{ ...item, dismissedAt: item.dismissedAt || nowIso }]
          : [];
      });
    }, { awaitSave: true });
    return cleared;
  }, [setInboxItems]);

  const restoreInboxItems = useCallback(async (itemsToRestore = []) => {
    const list = Array.isArray(itemsToRestore) ? itemsToRestore.filter((it) => it?.id) : [];
    if (list.length === 0) return;
    const restoreMap = new Map(list.map((item) => [item.id, item]));
    await setInboxItems((previous) => {
      const current = Array.isArray(previous) ? previous : [];
      const seen = new Set();
      const updated = current.map((item) => {
        if (!restoreMap.has(item.id)) return item;
        seen.add(item.id);
        return isLibraryIncident(item) ? { ...item, dismissedAt: null } : item;
      });
      const reinserted = list.filter((item) => !seen.has(item.id));
      return [...reinserted, ...updated];
    }, { awaitSave: true });
  }, [setInboxItems]);

  const clearAutoOpenReview = useCallback(() => setAutoOpenReviewId(null), []);

  const openReviewItem = useCallback((itemId) => {
    if (itemId) setAutoOpenReviewId(itemId);
  }, []);

  const advanceQuickRating = useCallback(() => null, []);
  const dismissQuickRating = useCallback(() => {}, []);
  const refreshQuickRatingPrompt = useCallback(() => null, []);
  const submitQuickRating = useCallback(async () => false, []);

  const muteAnimeRatings = useCallback(
    async (animeId) => {
      if (!animeId) return;
      const normalizedId = String(animeId);
      await setSettings((prev) => {
        const current = Array.isArray(prev?.mutedRatingAnimeIds) ? prev.mutedRatingAnimeIds : [];
        if (current.includes(normalizedId)) return prev;
        return {
          ...prev,
          mutedRatingAnimeIds: [...current, normalizedId],
        };
      });
      await setInboxItems((prev) => {
        if (!Array.isArray(prev)) return [];
        return prev.filter(
          (item) => !(item.type === 'review_session' && String(item.animeId) === normalizedId),
        );
      });
    },
    [setSettings, setInboxItems],
  );

  const unmuteAnimeRatings = useCallback(
    async (animeId) => {
      if (!animeId) return;
      const normalizedId = String(animeId);
      await setSettings((prev) => {
        const current = Array.isArray(prev?.mutedRatingAnimeIds) ? prev.mutedRatingAnimeIds : [];
        if (!current.includes(normalizedId)) return prev;
        return {
          ...prev,
          mutedRatingAnimeIds: current.filter((id) => id !== normalizedId),
        };
      });
    },
    [setSettings],
  );

  const mutedRatingAnimeIds = useMemo(
    () =>
      Array.isArray(data.settings?.mutedRatingAnimeIds)
        ? data.settings.mutedRatingAnimeIds
        : [],
    [data.settings?.mutedRatingAnimeIds],
  );

  const isAnimeRatingMuted = useCallback(
    (animeId) => {
      if (!animeId) return false;
      return mutedRatingAnimeIds.includes(String(animeId));
    },
    [mutedRatingAnimeIds],
  );

  const enableEpisodeRatings = data.settings?.enableEpisodeRatings !== false;
  const visibleInboxItems = useMemo(() =>
    (Array.isArray(data.inboxItems) ? data.inboxItems : []).filter((item) => isVisibleInboxItem(item, data.folderPath)),
    [data.inboxItems, data.folderPath],
  );

  const value = useMemo(
    () => ({
      inboxItems: visibleInboxItems,
      pendingItems,
      visiblePendingItems,
      infoItems,
      unreadCount,
      unreadInfoCount,
      totalUnreadCount,
      deferredItemIds,
      isInboxItemDeferred,
      autoOpenReviewId,
      openReviewItem,
      clearAutoOpenReview,
      quickRatingPrompt,
      enableEpisodeRatings,
      submitQuickRating,
      advanceQuickRating,
      dismissQuickRating,
      refreshQuickRatingPrompt,
      enqueueReviewSession,
      enqueueSeriesReview,
      markInboxItemRead,
      markAllInfoRead,
      markAllPendingRead,
      clearReadInfoItems,
      restoreInboxItems,
      deferInboxItem,
      restoreInboxItem,
      dismissInboxItem,
      saveReviewSession,
      stageRatingDraft,
      commitRatingDraft,
      getRatingDraft,
      draftService,
      seriesAutosave, ratingAutosave, entrySessions,
      hasAnime,
      storeReady: !loading && !loadError,
      storeError: Boolean(loadError),
      retryRatings: reloadStore,
      saveSeriesRating,
      saveSeriesReview,
      getInboxItem,
      mutedRatingAnimeIds,
      muteAnimeRatings,
      unmuteAnimeRatings,
      isAnimeRatingMuted,
    }),
    [
      autoOpenReviewId,
      clearAutoOpenReview,
      openReviewItem,
      quickRatingPrompt,
      enableEpisodeRatings,
      submitQuickRating,
      advanceQuickRating,
      dismissQuickRating,
      refreshQuickRatingPrompt,
      visibleInboxItems,
      dismissInboxItem,
      deferInboxItem,
      deferredItemIds,
      enqueueReviewSession,
      enqueueSeriesReview,
      getInboxItem,
      infoItems,
      isInboxItemDeferred,
      markInboxItemRead,
      markAllInfoRead,
      markAllPendingRead,
      clearReadInfoItems,
      restoreInboxItems,
      pendingItems,
      visiblePendingItems,
      restoreInboxItem,
      saveReviewSession,
      stageRatingDraft,
      commitRatingDraft,
      getRatingDraft,
      draftService,
      seriesAutosave, ratingAutosave, entrySessions,
      hasAnime,
      loading,
      loadError,
      reloadStore,
      saveSeriesRating,
      saveSeriesReview,
      unreadCount,
      unreadInfoCount,
      totalUnreadCount,
      mutedRatingAnimeIds,
      muteAnimeRatings,
      unmuteAnimeRatings,
      isAnimeRatingMuted,
    ],
  );

  return <RatingContext.Provider value={value}>{children}</RatingContext.Provider>;
}

export function useRatings() {
  const context = useContext(RatingContext);
  if (!context) throw new Error('useRatings debe usarse dentro de RatingProvider');
  return context;
}

export function useOptionalRatings() {
  return useContext(RatingContext);
}
