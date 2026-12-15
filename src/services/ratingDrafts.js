import { invoke } from '@tauri-apps/api/core';
import i18n from '../i18n';
import { getEpisodeRating, normalizeEpisodeRatings, normalizeRatingScore, ratingMetadata } from '../utils/ratings';
export const ratingDraftKey = (animeId, kind, target = null, scope) => JSON.stringify([String(animeId), kind, kind === 'episode' && target !== null ? Number(target) : target, ...(scope ? [scope] : [])]);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const stable = value => JSON.stringify(object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, JSON.parse(stable(value[key]) ?? 'null')])) : value);
const equal = (a, b) => stable(a) === stable(b);
const copy = value => structuredClone(value);
export function ratingDraftValue(anime, kind, target, scope) {
  if (kind === 'series') {
    const hasAutoRatings = Object.values(normalizeEpisodeRatings(anime?.episodeRatings)).some(entry => entry.score !== null);
    const mode = anime?.userScoreMode;
    const manual = mode === 'manual' || !mode && normalizeRatingScore(anime?.userScore) !== null && !hasAutoRatings;
    const value = {
      mode: manual ? 'manual' : 'episode_average',
      score: normalizeRatingScore(anime?.userScore),
      review: anime?.seriesReview || ''
    };
    if (target === 'score') return { mode: value.mode, score: value.score };
    if (target === 'review') return { review: value.review };
    return value;
  }
  const value = getEpisodeRating(anime, target);
  if (scope === 'comment') return { comment: value?.comment || '', sentiment: value?.sentiment || '' };
  const raw = anime?.episodeRatings?.[String(Number(target))];
  const criteria = object(raw?.criteria) ? Object.fromEntries(Object.entries(raw.criteria).map(([id, entry]) => [id, object(entry) ? {
    ...copy(entry),
    score: normalizeRatingScore(entry.score),
    notes: copy(entry.notes ?? [])
  } : {
    score: normalizeRatingScore(entry),
    notes: []
  }])) : value?.criteria || {};
  return {
    ...ratingMetadata(raw || value || {}, true),
    score: value?.score ?? null,
    ...(scope === 'rating' ? {} : { comment: value?.comment || '', sentiment: value?.sentiment || '' }),
    criteria: copy(criteria)
  };
}
function changedPaths(before, after, prefix = []) {
  if (equal(before, after)) return [];
  if (object(before) && object(after)) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap(key => changedPaths(before[key], after[key], [...prefix, key]));
  }
  return [prefix];
}
export const hasRatingDraftChanges = (record) => Boolean(record && !record.recovered && changedPaths(record.baseline, record.snapshot).some((path) => !['comment', 'sentiment'].includes(path[0])));
export const needsSeriesRatingScore = (record) => Boolean(record?.kind === 'series' && record.target !== 'review' && record.snapshot.mode === 'manual' && record.snapshot.score === null && record.baseline.mode !== 'manual' && record.baseline.score === null);
const at = (value, path) => path.reduce((current, key) => current && Object.hasOwn(current, key) ? current[key] : undefined, value);
function assign(value, path, next) {
  let cursor = value;
  for (const key of path.slice(0, -1)) {
    if (!Object.hasOwn(cursor, key) || !object(cursor[key])) Object.defineProperty(cursor, key, {
      value: {},
      writable: true,
      enumerable: true,
      configurable: true
    });
    cursor = cursor[key];
  }
  if (next === undefined) delete cursor[path.at(-1)];else Object.defineProperty(cursor, path.at(-1), {
    value: copy(next),
    writable: true,
    enumerable: true,
    configurable: true
  });
}
export function mergeRatingDraft(record, canonical) {
  if (record.kind === 'episode' && record.scope !== 'comment') canonical = { ...canonical, ...ratingMetadata(canonical, true) };
  const paths = changedPaths(record.baseline, record.snapshot);
  const conflicts = paths.filter(path => !equal(at(canonical, path), at(record.baseline, path)) && !equal(at(canonical, path), at(record.snapshot, path)));
  if (conflicts.length) {
    const error = new Error('La valoración guardada cambió en los mismos campos. Revisá los cambios antes de continuar.');
    error.draftConflict = true;
    error.canonical = canonical;
    error.conflicts = conflicts;
    throw error;
  }
  const merged = copy(canonical);
  paths.forEach(path => assign(merged, path, at(record.snapshot, path)));
  return merged;
}
function validateRecord(record) {
  if (!object(record) || !record.animeId || !['episode', 'series'].includes(record.kind) || !object(record.baseline) || !object(record.snapshot)) throw new Error(i18n.t('errors.ratingDrafts.invalidDraftPreserveFile'));
  if (record.kind === 'episode' && (!Number.isFinite(record.target) || record.target < 0)) throw new Error(i18n.t('errors.ratingDrafts.invalidEpisode'));
  if (record.kind === 'series' && record.target != null && !['score', 'review'].includes(record.target)) throw new Error(i18n.t('errors.ratingDrafts.invalidTarget'));
  if (record.incomplete !== undefined && typeof record.incomplete !== 'boolean') throw new Error(i18n.t('errors.ratingDrafts.invalidEditState'));
  if (record.scope !== undefined && (record.kind !== 'episode' || !['rating', 'comment'].includes(record.scope))) throw new Error(i18n.t('errors.ratingDrafts.invalidScope'));
  if (record.savePolicy !== undefined && !['automatic', 'manual'].includes(record.savePolicy)) throw new Error(i18n.t('errors.ratingDrafts.invalidSavePolicy'));
  for (const snapshot of [record.baseline, record.snapshot]) {
    if (record.scope === 'comment') {
      if (typeof snapshot.comment !== 'string' || typeof snapshot.sentiment !== 'string' || Object.keys(snapshot).some(key => !['comment', 'sentiment'].includes(key))) throw new Error(i18n.t('errors.ratingDrafts.invalidComment'));
      continue;
    }
    if (record.kind === 'series' && record.target === 'review') {
      if (typeof snapshot.review !== 'string' || Object.keys(snapshot).some(key => key !== 'review')) throw new Error(i18n.t('errors.ratingDrafts.invalidReview'));
      continue;
    }
    if (snapshot.evaluationMode !== undefined && !['criteria', 'simple'].includes(snapshot.evaluationMode)) throw new Error(i18n.t('errors.ratingDrafts.invalidMethod'));
    if (snapshot.directScore !== undefined && snapshot.directScore !== null && normalizeRatingScore(snapshot.directScore) !== snapshot.directScore) throw new Error(i18n.t('errors.ratingDrafts.invalidDirectScore'));
    if (snapshot.criteriaOrder !== undefined && (!Array.isArray(snapshot.criteriaOrder) || snapshot.criteriaOrder.some((id) => typeof id !== 'string') || new Set(snapshot.criteriaOrder).size !== snapshot.criteriaOrder.length)) throw new Error(i18n.t('errors.ratingDrafts.invalidCriteriaOrder'));
    if (snapshot.score !== null && (typeof snapshot.score !== 'number' || !Number.isFinite(snapshot.score) || snapshot.score < 0.1 || snapshot.score > 10)) throw new Error(i18n.t('errors.ratingDrafts.invalidScore'));
    if (record.kind === 'series' ? (record.target !== 'score' && typeof snapshot.review !== 'string') || !['manual', 'episode_average'].includes(snapshot.mode) : (record.scope !== 'rating' && typeof snapshot.comment !== 'string') || !object(snapshot.criteria)) throw new Error(i18n.t('errors.ratingDrafts.invalidDraftContent'));
    if (record.kind === 'series' && record.target === 'score' && Object.keys(snapshot).some(key => !['mode', 'score'].includes(key))) throw new Error(i18n.t('errors.ratingDrafts.invalidSeriesScore'));
  }
}
// Las escrituras de recuperación nunca confirman una valoración; la confirmación pasa por save().
export function createRatingDraftService({
  getAnime,
  getDefaultMode = () => 'criteria',
  commit,
  read = () => invoke('load_rating_drafts'),
  write = document => invoke('persist_rating_drafts', {
    document
  })
}) {
  const records = new Map();
  let retiredRecords = [];
  const committedGenerations = new Map();
  const listeners = new Map();
  const subscribers = new Set();
  const mounted = new Map();
  const inflight = new Map();
  const savingGenerations = new Map();
  const discards = new Map();
  const savedKeys = new Set();
  const resolutions = new Map();
  const operations = new Map();
  const sessions = new Map();
  const getSession = key => {
    const record = records.get(key) ?? null;
    const operation = operations.get(key) ?? null;
    const resolution = resolutions.get(key) ?? null;
    const previous = sessions.get(key);
    if (previous?.record === record && previous.operation === operation && previous.resolution === resolution) return previous;
    const next = { record, operation, resolution };
    sessions.set(key, next);
    return next;
  };
  let resolutionId = 0;
  let revision = 0;
  let persisted = 0;
  let generation = 0;
  let idleTimer;
  let maxTimer;
  let loading;
  let queue = Promise.resolve();
  let closing = false;
  let resetSession = null;
  let state = {
    ready: false,
    error: '',
    persistenceError: '',
    resetting: false,
    version: 0
  };
  const notify = key => {
    state = {
      ...state,
      version: state.version + 1
    };
    if (key) listeners.get(key)?.forEach(listener => listener());
    subscribers.forEach(listener => listener());
  };
  const flush = () => {
    clearTimeout(idleTimer);
    clearTimeout(maxTimer);
    idleTimer = maxTimer = null;
    const operation = queue.then(async () => {
      if (!state.ready) throw new Error(state.error || i18n.t('errors.ratingDrafts.notReady'));
      if (revision === persisted) return;
      const targetRevision = revision;
      const document = {
        version: 1,
        records: [...records.values()].filter(record => record.status !== 'discarding').map(({
          animeId,
          kind,
          target,
          baseline,
          snapshot,
          scope, savePolicy, incomplete
        }) => ({
          animeId,
          kind,
          target,
          baseline,
          snapshot,
          ...(scope ? { scope } : {}),
          ...(savePolicy ? { savePolicy } : {}), ...(incomplete ? { incomplete: true } : {})
        })),
        ...(retiredRecords.length ? { retiredRecords: copy(retiredRecords) } : {})
      };
      try {
        await write(copy(document));
        persisted = targetRevision;
        state = {
          ...state,
          persistenceError: ''
        };
      } catch (error) {
        state = {
          ...state,
          persistenceError: 'No se pudo actualizar la copia de recuperación. Los cambios pendientes siguen en memoria.'
        };
        throw error;
      } finally {
        notify();
      }
    });
    queue = operation.catch(() => {});
    return operation;
  };
  const schedule = () => {
    clearTimeout(idleTimer);
    const run = () => {
      void flush().catch(() => {});
    };
    idleTimer = setTimeout(run, 450);
    maxTimer ??= setTimeout(run, 2000);
  };
  const load = () => {
    if (loading) return loading;
    if (state.ready) return Promise.resolve();
    loading = (async () => {
      try {
        const document = await read();
        if (!object(document) || document.version !== 1 || !Array.isArray(document.records)) throw new Error(i18n.t('errors.ratingDrafts.unknownFormat'));
        const recovered = new Map();
        if (document.retiredRecords !== undefined && !Array.isArray(document.retiredRecords)) throw new Error(i18n.t('errors.ratingDrafts.invalidRecoveryFile'));
        const retired = copy(document.retiredRecords || []);
        let migrated = false;
        const savedRecords = document.records.flatMap(saved => {
          if (saved?.kind === 'theme') {
            if (!object(saved.baseline) || !object(saved.snapshot) || !saved.animeId || typeof saved.target !== 'string') throw new Error(i18n.t('errors.ratingDrafts.invalidLegacyDraft'));
            retired.push(copy(saved)); migrated = true; return [];
          }
          if (saved?.kind === 'series' && (Object.hasOwn(saved.baseline || {}, 'includeThemes') || Object.hasOwn(saved.snapshot || {}, 'includeThemes'))) {
            retired.push(copy(saved)); migrated = true;
            const strip = value => Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'includeThemes'));
            saved = { ...saved, baseline: strip(saved.baseline), snapshot: strip(saved.snapshot) };
          }
          validateRecord(saved);
          if (saved.kind === 'episode' && !saved.scope) {
            migrated = true;
            return ['rating', 'comment'].flatMap(scope => {
              const project = value => scope === 'comment' ? { comment: value.comment || '', sentiment: value.sentiment || '' }
                : Object.fromEntries(Object.entries(value).filter(([key]) => !['comment', 'sentiment'].includes(key)));
              const baseline = project(saved.baseline), snapshot = project(saved.snapshot);
              return equal(baseline, snapshot) ? [] : [{ ...saved, scope, savePolicy: 'manual', baseline, snapshot }];
            });
          }
          if (saved.kind !== 'series' || saved.target != null) return [saved];
          migrated = true;
          return ['score', 'review'].flatMap(target => {
            const fields = target === 'score' ? ['mode', 'score'] : ['review'];
            const project = value => Object.fromEntries(fields.map(field => [field, copy(value[field])]));
            const baseline = project(saved.baseline), snapshot = project(saved.snapshot);
            return equal(baseline, snapshot) ? [] : [{ ...saved, target, baseline, snapshot }];
          });
        });
        const seen = new Set();
        for (let saved of savedRecords) {
          validateRecord(saved);
          if (saved.kind === 'episode' && saved.scope !== 'comment') saved = { ...saved, baseline: { ...saved.baseline, ...ratingMetadata(saved.baseline, true) }, snapshot: { ...saved.snapshot, ...ratingMetadata(saved.snapshot, true) } };
          const record = {
            ...copy(saved),
            animeId: String(saved.animeId),
            target: saved.target ?? null,
            generation: ++generation,
            status: 'pending',
            recovered: true
          };
          const key = ratingDraftKey(record.animeId, record.kind, record.target, record.scope);
          if (seen.has(key)) throw new Error(i18n.t('errors.ratingDrafts.duplicateDrafts'));
          seen.add(key);
          const anime = getAnime(record.animeId);
          const normalized = record.kind === 'episode' && record.scope !== 'comment' ? ratingDraftValue({ episodeRatings: { [record.target]: record.snapshot } }, 'episode', record.target, record.scope) : record.snapshot;
          if (!anime || !equal(normalized, ratingDraftValue(anime, record.kind, record.target, record.scope))) recovered.set(key, record);
        }
        retiredRecords = retired;
        records.clear();
        recovered.forEach((record, key) => records.set(key, record));
        state = {
          ...state,
          ready: true,
          error: ''
        };
        if (migrated || recovered.size !== document.records.length) {
          revision++;
          schedule();
        }
        notify();
      } catch (error) {
        state = {
          ...state,
          ready: false,
          error: error?.message || String(error)
        };
        notify();
      } finally {
        loading = null;
      }
    })();
    return loading;
  };
  const stage = (animeId, kind, target, patch, _legacy, options = {}) => {
    if (!state.ready || closing || resetSession) throw new Error(state.error || i18n.t('errors.ratingDrafts.editingUnavailable'));
    if (!getAnime(animeId)) throw new Error(i18n.t('errors.ratingDrafts.seriesUnavailable'));
    if (kind === 'episode') target = target === null || target === undefined ? NaN : Number(target);
    const key = ratingDraftKey(animeId, kind, target, options.scope);
    const previous = records.get(key);
    if (previous?.status === 'discarding') throw new Error(i18n.t('errors.ratingDrafts.waitDiscard'));
    if (previous?.recovered) throw new Error(i18n.t('errors.ratingDrafts.resolveRecovered'));
    const canonical = ratingDraftValue(getAnime(animeId), kind, target, options.scope);
    const baseline = previous?.baseline ?? canonical;
    const snapshot = {
      ...(previous?.snapshot ?? canonical),
      ...copy(patch)
    };
    // Los comentarios por sí solos no eligen método. Los cambios numéricos lo fijan una vez,
    // para que un cambio posterior de preferencia no reinterprete un borrador activo.
    if (kind === 'episode' && options.scope !== 'comment' && !snapshot.evaluationMode && !Object.hasOwn(patch, 'evaluationMode') &&
      (Object.hasOwn(patch, 'score') || Object.hasOwn(patch, 'criteria') || Object.hasOwn(patch, 'directScore'))) {
      snapshot.evaluationMode = Object.hasOwn(patch, 'criteria') ? 'criteria' : getDefaultMode() === 'simple' ? 'simple' : 'criteria';
    }
    for (const field of ['evaluationMode', 'directScore', 'criteriaOrder']) if (snapshot[field] === undefined) delete snapshot[field];
    const record = {
      animeId: String(animeId),
      kind,
      target: target ?? null,
      baseline,
      snapshot,
      generation: ++generation,
      status: 'pending',
      recovered: false,
      ...(options.scope ? { scope: options.scope } : {}),
      ...(options.incomplete ?? previous?.incomplete ? { incomplete: true } : {}),
      ...(options.savePolicy || previous?.savePolicy ? { savePolicy: options.savePolicy || previous.savePolicy } : {}),
      ...(previous?.status === 'conflict' ? {
        status: 'conflict', message: previous.message, canonical: previous.canonical, conflicts: previous.conflicts
      } : {}),
    };
    validateRecord(record);
    if (!previous && !record.incomplete && equal(baseline, snapshot)) return record.generation;
    if (!record.incomplete && equal(baseline, snapshot) && !inflight.has(key)) records.delete(key);else records.set(key, record);
    revision++;
    schedule();
    notify(key);
    return record.generation;
  };
  const save = (key, captured) => {
    if (resetSession) return Promise.resolve(false);
    if (discards.has(key)) return discards.get(key).then(() => false);
    if (captured && (committedGenerations.get(key) || 0) >= captured.generation) return Promise.resolve(true);
    if (inflight.has(key)) {
      if (captured) return inflight.get(key).then(() => save(key, captured));
      const preceding = inflight.get(key);
      const requested = records.get(key);
      if (!requested || requested.generation === savingGenerations.get(key)) return preceding;
      records.set(key, {
        ...requested,
        status: 'saving'
      });
      notify(key);
      return preceding.then(() => records.get(key)?.generation === requested.generation ? save(key) : false);
    }
    const record = captured || records.get(key);
    if (!record || committedGenerations.get(key) === record.generation) return Promise.resolve(true);
    if (record.recovered) return Promise.resolve(false);
    savingGenerations.set(key, record.generation);
    operations.set(key, { type: 'saving', generation: record.generation, value: record.snapshot, draft: record });
    if (records.get(key)?.generation === record.generation) records.set(key, {
      ...record,
      status: 'saving',
      message: ''
    });
    notify(key);
    const operation = (async () => {
      try {
        // Registra la operación antes de que la validación pueda completarla de forma síncrona.
        await Promise.resolve();
        if (record.incomplete) throw Object.assign(new Error(i18n.t('errors.ratingDrafts.incompleteCriterion')), { code: 'rating_editor_incomplete' });
        if (needsSeriesRatingScore(record)) throw Object.assign(new Error(i18n.t('errors.ratingDrafts.scoreRequired')), { code: 'rating_score_required' });
        if (record.kind === 'episode' && record.scope !== 'comment' && Object.values(record.snapshot.criteria || {}).some((entry) => entry && typeof entry === 'object' && Object.hasOwn(entry, 'name') && !entry.name.trim())) throw Object.assign(new Error(i18n.t('errors.ratingDrafts.criterionNameEmpty')), { code: 'criterion_name_empty' });
        await flush();
        const canonical = await commit(copy(record));
        operations.set(key, { type: 'saving', generation: record.generation, value: canonical, draft: record });
        savedKeys.add(key);
        committedGenerations.set(key, record.generation);
        const latest = records.get(key);
        if (latest?.generation === record.generation) records.delete(key);else if (latest) {
          const snapshot = copy(canonical);
          changedPaths(record.snapshot, latest.snapshot).forEach(path => assign(snapshot, path, at(latest.snapshot, path)));
          if (equal(snapshot, canonical)) records.delete(key);else records.set(key, {
            ...latest,
            baseline: copy(canonical),
            snapshot,
            status: latest.status === 'saving' ? 'saving' : 'pending'
          });
        }
        revision++;
        // Un fallo en la limpieza no debe invalidar un guardado ya confirmado.
        await flush().catch(() => {});
        if (!records.has(key)) resolutions.set(key, { id: ++resolutionId, type: 'saved', generation: record.generation, savePolicy: record.savePolicy });
        return !records.has(key);
      } catch (error) {
        const latest = records.get(key);
        // Una creación pendiente puede fallar después de que otra superficie inicie una edición manual;
        // expone el error sin reemplazar ni publicar automáticamente ese borrador más reciente.
        if (latest?.generation === record.generation || latest?.savePolicy === 'manual' || latest?.incomplete) records.set(key, {
          ...latest,
          status: error?.draftConflict && latest.generation === record.generation ? 'conflict' : 'failed',
          message: error?.draftConflict || ['anime_missing', 'rating_score_required', 'rating_editor_incomplete', 'criterion_name_empty'].includes(error?.code) ? error.message : i18n.t('errors.ratingDrafts.saveFailed'),
          canonical: error?.canonical,
          conflicts: error?.conflicts
        });
        return false;
      } finally {
        operations.delete(key);
        inflight.delete(key);
        savingGenerations.delete(key);
        notify(key);
      }
    })();
    inflight.set(key, operation);
    return operation;
  };
  const discard = key => {
    if (resetSession) return Promise.resolve(false);
    if (discards.has(key)) return discards.get(key);
    const operation = (async () => {
      if (inflight.has(key)) await inflight.get(key);
      const record = records.get(key);
      if (!record) return true;
      operations.set(key, { type: 'discarding', generation: record.generation, value: record.snapshot, draft: record });
      records.set(key, {
        ...record,
        status: 'discarding'
      });
      revision++;
      notify(key);
      try {
        await flush();
        records.delete(key);
        resolutions.set(key, { id: ++resolutionId, type: 'discarded', generation: record.generation, savePolicy: record.savePolicy });
        return true;
      } catch {
        records.set(key, {
          ...record,
          message: i18n.t('errors.ratingDrafts.discardFailed'),
          status: 'failed'
        });
        revision++;
        return false;
      } finally {
        operations.delete(key);
        notify(key);
      }
    })();
    discards.set(key, operation);
    void operation.finally(() => {
      if (discards.get(key) === operation) discards.delete(key);
    }).catch(() => {});
    return operation;
  };
  const prepareReset = async () => {
    if (resetSession || inflight.size || discards.size || operations.size) throw new Error(i18n.t('errors.ratingDrafts.pendingBeforeReset'));
    if (!state.ready) throw new Error(i18n.t('errors.ratingDrafts.unreadableBeforeReset'));
    const token = {};
    let commitActive = false;
    let releaseRequested = false;
    resetSession = token;
    state = { ...state, resetting: true };
    notify();
    const abort = () => {
      if (resetSession !== token) return;
      if (commitActive) { releaseRequested = true; return; }
      resetSession = null;
      state = { ...state, resetting: false };
      notify();
    };
    try {
      // Resguarda los borradores actuales antes de que otra fase del reinicio modifique datos.
      await flush();
    } catch (error) {
      abort();
      throw error;
    }
    let committing = null;
    let committed = false;
    const commitReset = async () => {
      if (committed) return;
      if (resetSession !== token) throw new Error(i18n.t('errors.ratingDrafts.resetFinished'));
      commitActive = true;
      const previous = new Map(records), previousRetired = retiredRecords;
      records.clear(); retiredRecords = [];
      revision++;
      previous.forEach((_record, key) => notify(key));
      try {
        await flush();
        savedKeys.clear();
        committed = true;
      } catch (error) {
        retiredRecords = previousRetired;
        previous.forEach((record, key) => {
          // Los datos canónicos ya fueron borrados; nunca reintegrar estos borradores
          // a una biblioteca nueva sin recuperación explícita.
          records.set(key, { ...record, recovered: true });
          notify(key);
        });
        revision++;
        throw error;
      } finally {
        commitActive = false;
        if (releaseRequested) abort();
      }
    };
    return { abort, commit: () => committing ??= commitReset() };
  };
  const prepareRestore = async () => {
    if (resetSession || inflight.size || discards.size || operations.size) {
      throw new Error(i18n.t('errors.ratingDrafts.pendingBeforeReset'));
    }
    const token = {};
    resetSession = token;
    clearTimeout(idleTimer);
    clearTimeout(maxTimer);
    maxTimer = undefined;
    state = { ...state, resetting: true };
    notify();

    const abort = () => {
      if (resetSession !== token) return;
      resetSession = null;
      state = { ...state, resetting: false };
      notify();
    };

    try {
      if (state.ready) await flush();
    } catch (error) {
      abort();
      throw error;
    }

    const reload = async () => {
      if (resetSession !== token) throw new Error(i18n.t('errors.ratingDrafts.resetFinished'));
      clearTimeout(idleTimer);
      clearTimeout(maxTimer);
      maxTimer = undefined;
      const previousKeys = [...new Set([...records.keys(), ...listeners.keys()])];
      records.clear();
      retiredRecords = [];
      committedGenerations.clear();
      savedKeys.clear();
      resolutions.clear();
      operations.clear();
      sessions.clear();
      revision += 1;
      persisted = revision;
      loading = null;
      resetSession = null;
      state = {
        ...state,
        ready: false,
        error: '',
        persistenceError: '',
        resetting: false,
      };
      previousKeys.forEach((key) => notify(key));
      notify();
      await load();
    };

    return { abort, reload };
  };
  return {
    load,
    flush,
    stage,
    save,
    saveSnapshot: record => save(ratingDraftKey(record.animeId, record.kind, record.target, record.scope), copy(record)),
    wasCommitted: (key, generation) => (committedGenerations.get(key) || 0) >= generation,
    discard,
    prepareReset,
    prepareRestore,
    clearAll: async () => {
      const reset = await prepareReset();
      try { await reset.commit(); } finally { reset.abort(); }
    },
    previewRecords: animeId => [...new Set([...records.keys(), ...operations.keys()])].flatMap(key => {
      const record=records.get(key), operation=operations.get(key);
      if(record?.recovered)return [];
      const identity=record || operation?.draft;
      return identity && String(identity.animeId)===String(animeId) ? [{...identity,snapshot:record?.snapshot ?? operation.value}] : [];
    }),
    getSnapshot: () => state,
    subscribe: listener => {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    get: key => records.get(key) ?? null,
    getSession,
    subscribeKey: (key, listener) => {
      if (!listeners.has(key)) listeners.set(key, new Set());
      listeners.get(key).add(listener);
      return () => {
        listeners.get(key)?.delete(listener);
        if (listeners.get(key)?.size === 0) listeners.delete(key);
      };
    },
    mount: key => {
      mounted.set(key, (mounted.get(key) || 0) + 1);
      return () => {
        const count = (mounted.get(key) || 1) - 1;
        if (count) mounted.set(key, count);else mounted.delete(key);
      };
    },
    pending: (activeOnly = false) => [...records.entries()].filter(([key, record]) => !record.recovered && (!activeOnly || mounted.has(key))),
    requireRecovery: key => {
      const record = records.get(key);
      if (record && !record.recovered) {
        records.set(key, { ...record, recovered: true });
        notify(key);
      }
    },
    resume: key => {
      if (resetSession) return;
      const record = records.get(key);
      if (record) {
        records.set(key, {
          ...record,
          recovered: false
        });
        notify(key);
      }
    },
    reviewConflict: key => {
      if (resetSession) return;
      const record = records.get(key);
      if (!record?.canonical) return;
      // La revisión explícita adopta la línea base más reciente conservando los campos editados por el usuario.
      const snapshot = copy(record.canonical);
      changedPaths(record.baseline, record.snapshot).forEach(path => assign(snapshot, path, at(record.snapshot, path)));
      records.set(key, {
        ...record,
        baseline: copy(record.canonical),
        snapshot,
        status: 'pending',
        message: '',
        canonical: undefined,
        conflicts: undefined,
        generation: ++generation
      });
      revision++;
      schedule();
      notify(key);
    },
    beginClose: () => {
      closing = true;
      state = { ...state, closing: true };
      notify();
    },
    resumeEditing: () => {
      closing = false;
      state = { ...state, closing: false };
      notify();
    },
    isBusy: ({ ignore = () => false } = {}) => Boolean(resetSession) || [...new Set([...inflight.keys(), ...discards.keys(), ...operations.keys()])].some(key => !ignore(key)),
    hasAnime: animeId => Boolean(getAnime(animeId)),
    isMounted: key => Boolean(mounted.get(key)),
    wasSaved: key => savedKeys.has(key),
    getResolution: key => resolutions.get(key),
    describe: key => {
      const record = records.get(key);
      if (!record) return i18n.t('errors.ratingDrafts.describeFallback');
      const anime = getAnime(record.animeId);
      const title = anime?.title || anime?.title_romaji || i18n.t('errors.ratingDrafts.seriesFallback', { id: record.animeId });
      const detail = record.scope === 'comment'
        ? i18n.t('errors.ratingDrafts.describeEpisodeComment', { target: record.target })
        : record.kind === 'episode'
          ? i18n.t('errors.ratingDrafts.describeEpisode', { target: record.target })
          : record.target === 'review'
            ? i18n.t('errors.ratingDrafts.describeSeriesReview')
            : i18n.t('errors.ratingDrafts.describeSeriesRating');
      return `${title} · ${detail}`;
    }
  };
}
