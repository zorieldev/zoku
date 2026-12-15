import { invoke } from '@tauri-apps/api/core';

import { emptyRecentActivity, validateRecentActivity } from '../utils/recentActivity';

/**
 * recentActivity.js (servicio)
 *
 * Servicio serializado del registro de actividad reciente. Mantiene el documento
 * confirmado en disco y un candidato pendiente cuando el guardado falla, sin tocar
 * el store global ni bloquear su cola. Todas las mutaciones pasan por una unica
 * cola propia: el valor de un productor se resuelve solo cuando el commit durable
 * termina. La fase de integracion con React queda fuera de este modulo.
 */

const DEFAULT_TIMEOUT_MS = 2000;
const MAX_TIMEOUT_MS = 2000;

const ERROR_MESSAGES = Object.freeze({
  corrupt: 'El registro de actividad reciente esta danado y requiere recuperacion explicita.',
  version: 'La version del registro de actividad reciente no es compatible.',
  invalid: 'El registro de actividad reciente no es valido.',
  io: 'No se pudo acceder al registro de actividad reciente.',
  size: 'El registro de actividad reciente supera el tamano maximo permitido.',
  timeout: 'La operacion de actividad reciente agoto el tiempo de espera.',
  not_loaded: 'El registro de actividad reciente aun no esta disponible.',
  closed: 'El registro de actividad reciente no admite nuevas mutaciones.',
  not_recoverable: 'El registro de actividad reciente no admite recuperacion.',
  unknown: 'Ocurrio un error inesperado en el registro de actividad reciente.',
});

const ERROR_CODES = new Set([
  'corrupt',
  'version',
  'invalid',
  'io',
  'size',
  'timeout',
  'not_loaded',
  'closed',
  'not_recoverable',
]);

function errorFor(code) {
  const safeCode = ERROR_CODES.has(code) ? code : 'unknown';
  return Object.freeze({ code: safeCode, message: ERROR_MESSAGES[safeCode] });
}

/**
 * Convierte cualquier fallo en la forma estable { code, message }, sin filtrar el
 * mensaje crudo del backend a la UI.
 */
function normalizeError(error) {
  const code = typeof error?.code === 'string' && ERROR_CODES.has(error.code) ? error.code : 'unknown';
  return errorFor(code);
}

function stringArraysEqual(first, second) {
  if (first === second) return true;
  if (!Array.isArray(first) || !Array.isArray(second) || first.length !== second.length) {
    return false;
  }
  for (let i = 0; i < first.length; i += 1) {
    if (first[i] !== second[i]) return false;
  }
  return true;
}

function activityEntriesEqual(first, second) {
  if (first === second) return true;
  if (!Array.isArray(first) || !Array.isArray(second) || first.length !== second.length) {
    return false;
  }
  for (let i = 0; i < first.length; i += 1) {
    const a = first[i];
    const b = second[i];
    if (a === b) continue;
    if (
      !a ||
      !b ||
      a.rootKey !== b.rootKey ||
      a.relativePath !== b.relativePath ||
      a.fileName !== b.fileName ||
      a.at !== b.at ||
      (a.animeId ?? null) !== (b.animeId ?? null) ||
      (a.episodeNumber ?? null) !== (b.episodeNumber ?? null)
    ) {
      return false;
    }
  }
  return true;
}

function baselinesEqual(first, second) {
  if (first === second) return true;
  if (first == null || second == null) return first == null && second == null;
  if (first.rootKey !== second.rootKey) return false;
  const aFiles = first.files;
  const bFiles = second.files;
  if (aFiles === bFiles) return true;
  if (!Array.isArray(aFiles) || !Array.isArray(bFiles) || aFiles.length !== bFiles.length) {
    return false;
  }
  for (let i = 0; i < aFiles.length; i += 1) {
    const a = aFiles[i];
    const b = bFiles[i];
    if (a === b) continue;
    if (!a || !b || a.relativePath !== b.relativePath || a.ready !== b.ready) return false;
  }
  return true;
}

/**
 * Comparación estructural O(N) para evitar serializaciones y copias ordenadas en el hilo principal.
 */
function areRecentActivityDocsEqual(first, second) {
  if (first === second) return true;
  if (!first || !second) return false;
  return (
    first.version === second.version &&
    activityEntriesEqual(first.opened, second.opened) &&
    activityEntriesEqual(first.available, second.available) &&
    baselinesEqual(first.baseline, second.baseline) &&
    stringArraysEqual(first.cleared?.opened, second.cleared?.opened) &&
    stringArraysEqual(first.cleared?.available, second.cleared?.available)
  );
}

function normalizeTimeout(value, fallback = DEFAULT_TIMEOUT_MS) {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(value, MAX_TIMEOUT_MS));
}

async function defaultLoadDocument() {
  return invoke('load_recent_activity');
}

async function defaultCommitDocument(document) {
  return invoke('commit_recent_activity', { document });
}

export function createRecentActivityService({
  loadDocument = defaultLoadDocument,
  commitDocument = defaultCommitDocument,
} = {}) {
  let durable = null;
  let pendingDoc = null;
  let loadError = null;
  let saveError = null;
  let loading = false;
  let generation = 0;
  let hydrationToken = 0;
  let admissionClosed = false;
  let loadPromise = null;
  let resetPromise = null;

  const queue = [];
  const idleWaiters = [];
  const listeners = new Set();
  let running = false;

  let snapshot = buildSnapshot();

  function buildSnapshot() {
    return Object.freeze({
      document: pendingDoc !== null ? pendingDoc : durable,
      loading,
      error: saveError !== null ? saveError : loadError,
      pending: pendingDoc !== null,
      busy: running || queue.length > 0,
      generation,
    });
  }

  function sameSnapshot(first, second) {
    return (
      first.document === second.document &&
      first.loading === second.loading &&
      first.error === second.error &&
      first.pending === second.pending &&
      first.busy === second.busy &&
      first.generation === second.generation
    );
  }

  function emit() {
    const current = snapshot;
    for (const listener of [...listeners]) {
      try {
        listener(current);
      } catch {
        // Un listener defectuoso no interrumpe al resto ni la cola.
      }
    }
  }

  function update() {
    const next = buildSnapshot();
    if (sameSnapshot(snapshot, next)) return;
    snapshot = next;
    emit();
  }

  function notifyIdle() {
    if (running || queue.length > 0) return;
    const waiters = idleWaiters.splice(0, idleWaiters.length);
    for (const waiter of waiters) waiter();
  }

  function enqueue(run, key = null) {
    let resolveTask;
    let rejectTask;
    const promise = new Promise((resolve, reject) => {
      resolveTask = resolve;
      rejectTask = reject;
    });

    // Coalescer solo tareas aun no ejecutadas con la misma clave. La tarea en
    // curso nunca se cancela y las tareas sin clave (aperturas, eliminaciones,
    // Undo y resets) conservan su lugar en la cola.
    if (key !== null && key !== undefined) {
      for (let index = queue.length - 1; index >= 0; index -= 1) {
        if (queue[index].key === key) {
          const [coalesced] = queue.splice(index, 1);
          coalesced.resolve(undefined);
        }
      }
    }

    queue.push({ run, key, resolve: resolveTask, reject: rejectTask });
    update();
    if (!running) {
      void drain();
    }
    return promise;
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (queue.length > 0) {
        const task = queue.shift();
        try {
          task.resolve(await task.run());
        } catch (error) {
          task.reject(error);
        }
      }
    } finally {
      running = false;
      notifyIdle();
      update();
    }
  }

  function waitForIdle(timeoutMs) {
    if (!running && queue.length === 0) return Promise.resolve('idle');
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (status) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        const index = idleWaiters.indexOf(waiter);
        if (index !== -1) idleWaiters.splice(index, 1);
        resolve(status);
      };
      const waiter = () => finish('idle');
      timer = setTimeout(() => finish('timeout'), timeoutMs);
      idleWaiters.push(waiter);
    });
  }

  async function runMutation(transform, isCurrent) {
    if (typeof isCurrent === 'function' && !isCurrent()) return undefined;

    const base = pendingDoc !== null ? pendingDoc : durable;
    if (base === null) throw errorFor('not_loaded');

    const produced = transform(base);
    if (!produced || typeof produced !== 'object' || !('document' in produced)) {
      throw errorFor('invalid');
    }

    let candidate;
    try {
      candidate = validateRecentActivity(produced.document);
    } catch {
      throw errorFor('invalid');
    }
    const value = produced.value;

    if (areRecentActivityDocsEqual(candidate, durable)) {
      if (pendingDoc !== null) {
        pendingDoc = null;
        saveError = null;
        update();
      }
      return value;
    }

    pendingDoc = candidate;
    update();

    try {
      await commitDocument(candidate);
    } catch (error) {
      const normalized = normalizeError(error);
      saveError = normalized;
      update();
      throw normalized;
    }

    durable = candidate;
    pendingDoc = null;
    saveError = null;
    update();

    if (typeof isCurrent === 'function' && !isCurrent()) return undefined;
    return value;
  }

  async function persistPending() {
    if (pendingDoc === null) return { saved: true };
    const candidate = pendingDoc;

    try {
      await commitDocument(candidate);
    } catch (error) {
      const normalized = normalizeError(error);
      saveError = normalized;
      update();
      return { saved: false, error: normalized };
    }

    durable = candidate;
    pendingDoc = null;
    saveError = null;
    update();
    return { saved: true };
  }

  function getSnapshot() {
    return snapshot;
  }

  function getGeneration() {
    return generation;
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('El listener de actividad reciente debe ser una funcion.');
    }
    listeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      listeners.delete(listener);
    };
  }

  function load() {
    if (loadPromise !== null) return loadPromise;
    if (admissionClosed) return Promise.resolve(snapshot);

    const token = ++hydrationToken;
    loading = true;
    loadError = null;
    update();

    const task = enqueue(async () => {
      let failure = null;
      try {
        const raw = await loadDocument();
        if (token !== hydrationToken) return;
        try {
          durable = validateRecentActivity(raw);
          loadError = null;
        } catch {
          failure = errorFor('corrupt');
        }
      } catch (error) {
        if (token !== hydrationToken) return;
        failure = normalizeError(error);
      }

      if (token !== hydrationToken) return;
      loading = false;
      if (failure !== null) loadError = failure;
      update();
    });

    const chained = task.then(() => {
      if (loadPromise === chained) loadPromise = null;
      return snapshot;
    });
    loadPromise = chained;
    return chained;
  }

  function mutate(transform, { isCurrent, coalesceKey } = {}) {
    if (typeof transform !== 'function') return Promise.reject(errorFor('invalid'));
    if (admissionClosed) return Promise.reject(errorFor('closed'));
    // Con una carga inicial en curso la base aparecera al ejecutar la cola:
    // rechazar aqui perderia aperturas ya aceptadas.
    if (durable === null && !loading && loadPromise === null) {
      return Promise.reject(loadError !== null ? loadError : errorFor('not_loaded'));
    }
    return enqueue(() => runMutation(transform, isCurrent), coalesceKey ?? null);
  }

  function retry() {
    if (pendingDoc === null) return Promise.resolve({ saved: true });
    return enqueue(() => persistPending());
  }

  function beginClose() {
    if (admissionClosed) return;
    admissionClosed = true;
    generation += 1;
    update();
  }

  function resume() {
    if (!admissionClosed) return;
    admissionClosed = false;
    update();
  }

  async function performReset(limit) {
    admissionClosed = true;
    generation += 1;
    hydrationToken += 1;
    loadPromise = null;
    loading = false;
    update();

    const status = await waitForIdle(limit);
    if (status === 'timeout') {
      admissionClosed = false;
      update();
      throw errorFor('timeout');
    }

    return enqueue(async () => {
      let empty;
      try {
        empty = validateRecentActivity(emptyRecentActivity());
      } catch {
        throw errorFor('invalid');
      }

      try {
        await commitDocument(empty);
      } catch (error) {
        const normalized = normalizeError(error);
        saveError = normalized;
        update();
        throw normalized;
      }

      durable = empty;
      pendingDoc = null;
      saveError = null;
      loadError = null;
      generation += 1;
      update();
      return snapshot;
    });
  }

  function reset({ timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (resetPromise !== null) return resetPromise;

    const attempt = performReset(normalizeTimeout(timeoutMs));
    const tracked = attempt.finally(() => {
      if (resetPromise === tracked) resetPromise = null;
    });
    resetPromise = tracked;
    return tracked;
  }

  function recoverCorrupt() {
    if (admissionClosed) return Promise.reject(errorFor('closed'));
    if (loadError === null || loadError.code !== 'corrupt') {
      return Promise.reject(errorFor('not_recoverable'));
    }

    return enqueue(async () => {
      let empty;
      try {
        empty = validateRecentActivity(emptyRecentActivity());
      } catch {
        throw errorFor('invalid');
      }

      try {
        await commitDocument(empty);
      } catch (error) {
        const normalized = normalizeError(error);
        saveError = normalized;
        update();
        throw normalized;
      }

      durable = empty;
      pendingDoc = null;
      saveError = null;
      loadError = null;
      update();
      return snapshot;
    });
  }

  async function flushForExit({ timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const limit = normalizeTimeout(timeoutMs);
    const startedAt = Date.now();
    const remaining = () => Math.max(0, limit - (Date.now() - startedAt));

    let status = await waitForIdle(remaining());
    if (status === 'idle' && pendingDoc !== null) {
      const attempt = enqueue(() => persistPending());
      attempt.catch(() => {});
      status = await waitForIdle(remaining());
    }

    if (status === 'timeout') return { saved: false, timedOut: true };
    return { saved: pendingDoc === null, timedOut: false };
  }

  async function drainForRestore({ timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    admissionClosed = true;
    generation += 1;
    hydrationToken += 1;
    loadPromise = null;
    loading = false;
    update();

    const status = await waitForIdle(normalizeTimeout(timeoutMs));
    if (status === 'timeout') {
      admissionClosed = false;
      update();
      throw errorFor('timeout');
    }
  }

  async function reload({ timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    admissionClosed = true;
    generation += 1;
    hydrationToken += 1;
    loadPromise = null;
    loading = false;
    update();

    const status = await waitForIdle(normalizeTimeout(timeoutMs));
    if (status === 'timeout') {
      admissionClosed = false;
      update();
      throw errorFor('timeout');
    }

    durable = null;
    pendingDoc = null;
    saveError = null;
    loadError = null;
    admissionClosed = false;
    update();
    return load();
  }

  return {
    getSnapshot,
    subscribe,
    load,
    reload,
    mutate,
    retry,
    reset,
    beginClose,
    drainForRestore,
    resume,
    flushForExit,
    getGeneration,
    recoverCorrupt,
  };
}
