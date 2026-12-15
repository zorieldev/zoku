import { invoke } from '@tauri-apps/api/core';
import { markTiming } from '../utils/devTiming';
import { stripLocalFilesForPersistence } from '../utils/localFilesPersistence';
let document = null;
let initializing = null;
let queue = Promise.resolve();
let autoSaveTimer = null;
let generation = 0;
let persistedGeneration = 0;
function enqueue(operation) {
  const pending = queue.then(operation);
  queue = pending.catch(() => {});
  return pending;
}
function buildPersistPayload(value) {
  if (!value || typeof value !== 'object') return value;
  if (!value.localFiles || typeof value.localFiles !== 'object') return value;
  const strippedLocalFiles = stripLocalFilesForPersistence(value.localFiles);
  if (strippedLocalFiles === value.localFiles) return value;
  return {
    ...value,
    localFiles: strippedLocalFiles,
  };
}
function stripValuesForStorage(values) {
  if (!values || typeof values !== 'object' || !Object.hasOwn(values, 'localFiles')) {
    return values;
  }
  const strippedLocalFiles = stripLocalFilesForPersistence(values.localFiles);
  if (strippedLocalFiles === values.localFiles) return values;
  return {
    ...values,
    localFiles: strippedLocalFiles,
  };
}
export async function initStore(timing) {
  markTiming(timing, 'initStart');
  if (document === null) {
    initializing ??= invoke('prepare_settings_store').then(value => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Store inválido');
      document = value;
      return document;
    }).finally(() => {
      initializing = null;
    });
    await initializing;
  }
  markTiming(timing, 'initEnd');
  return document;
}
async function persist(timing, value = document, targetGeneration = generation) {
  clearTimeout(autoSaveTimer);
  autoSaveTimer = null;
  const payload = buildPersistPayload(value);
  markTiming(timing, 'nativeSaveStart');
  await invoke('persist_app_store', {
    document: payload
  });
  persistedGeneration = targetGeneration;
  markTiming(timing, 'nativeSaveEnd');
}
function scheduleSave() {
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => {
    autoSaveTimer = null;
    void enqueue(() => persistedGeneration === generation ? undefined : persist()).catch(error => {
      console.error('[Store] Escritura pendiente; se reintentará al guardar o salir:', error);
      window.dispatchEvent(new CustomEvent('zoku:store-write-failed'));
    });
  }, 100);
}
export async function getStore(key, optionsOrTiming) {
  const isOptions =
    optionsOrTiming &&
    typeof optionsOrTiming === 'object' &&
    ('clone' in optionsOrTiming || 'timing' in optionsOrTiming);
  const timing = isOptions ? optionsOrTiming.timing : optionsOrTiming;
  const clone = isOptions && optionsOrTiming.clone !== undefined ? Boolean(optionsOrTiming.clone) : true;
  await initStore(timing);
  return clone ? structuredClone(document[key]) : document[key];
}
export async function setStoreValues(values, {
  awaitSave = false,
  timing
} = {}) {
  const snapshot = structuredClone(stripValuesForStorage(values));
  await initStore(timing);
  return enqueue(async () => {
    markTiming(timing, 'nativeSetStart');
    const next = {
      ...document,
      ...snapshot
    };
    const nextGeneration = generation + 1;
    markTiming(timing, 'nativeSetEnd');
    if (!awaitSave && !Object.hasOwn(snapshot, 'settings')) {
      document = next;
      generation = nextGeneration;
      scheduleSave();
      return;
    }
    await persist(timing, next, nextGeneration);
    document = next;
    generation = nextGeneration;
  });
}
export function setStore(key, value, options) {
  return setStoreValues({
    [key]: value
  }, options);
}
export async function saveStore(timing) {
  await initStore(timing);
  return enqueue(() => (persistedGeneration === generation ? undefined : persist(timing)));
}
export function resetStoreCache() {
  clearTimeout(autoSaveTimer);
  autoSaveTimer = null;
  return enqueue(() => {
    clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
    document = null;
    initializing = null;
    generation += 1;
    persistedGeneration = generation;
  });
}

export async function clearStore() {
  await initStore();
  return enqueue(async () => {
    const nextGeneration = generation + 1;
    await persist(undefined, {}, nextGeneration);
    document = {};
    generation = nextGeneration;
  });
}
