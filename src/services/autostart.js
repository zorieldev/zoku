import { invoke } from '@tauri-apps/api/core';

function isTauriRuntime() {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

const UNSUPPORTED_STATUS = Object.freeze({
  supported: false,
  enabled: false,
  minimized: true,
  disabledBySystem: false,
  executableMatches: true,
});

export async function getAutostartStatus() {
  if (!isTauriRuntime()) {
    return { ...UNSUPPORTED_STATUS };
  }
  return invoke('get_autostart_status');
}

export async function setAutostartConfig({ enabled, minimized }) {
  if (!isTauriRuntime()) {
    return {
      ...UNSUPPORTED_STATUS,
      enabled: Boolean(enabled),
      minimized: Boolean(minimized),
    };
  }
  return invoke('set_autostart_config', {
    enabled: Boolean(enabled),
    minimized: Boolean(minimized),
  });
}
