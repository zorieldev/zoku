use crate::atomic_file::atomic_write;
use std::{
    fs, io,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};

use serde_json::{Map, Value};
use tauri::{AppHandle, Manager, Runtime};

pub(crate) const STORE_FILE: &str = "zoku-data.json";
pub(crate) const DRAFT_FILE: &str = "rating-drafts.json";
pub(crate) const SEASONAL_CACHE_FILE: &str = "seasonal-cache.json";
const MAX_SEASONAL_CACHE_BYTES: usize = 16 * 1024 * 1024;

#[derive(Default)]
pub(crate) struct AppStoreState {
    document: Mutex<Option<Map<String, Value>>>,
    drafts: Mutex<()>,
    seasonal_cache: Mutex<()>,
    exit_on_close: AtomicBool,
}

impl AppStoreState {
    pub(crate) fn lock_document(
        &self,
    ) -> Result<std::sync::MutexGuard<'_, Option<Map<String, Value>>>, String> {
        self.document
            .lock()
            .map_err(|_| "Store lock unavailable".to_string())
    }

    pub(crate) fn lock_drafts(&self) -> Result<std::sync::MutexGuard<'_, ()>, String> {
        self.drafts
            .lock()
            .map_err(|_| "Draft lock unavailable".to_string())
    }

    pub(crate) fn set_exit_on_close(&self, value: bool) {
        self.exit_on_close.store(value, Ordering::Release);
    }
}

fn read_object(path: &Path) -> Result<Map<String, Value>, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice::<Map<String, Value>>(&bytes)
            .map_err(|error| format!("No se pudo leer {}: {error}", path.display())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Map::new()),
        Err(error) => Err(format!("No se pudo leer {}: {error}", path.display())),
    }
}

pub(crate) fn validate_main(document: &Map<String, Value>) -> Result<(), String> {
    for key in ["myAnimes", "localFiles", "settings"] {
        if document.get(key).is_some_and(|value| !value.is_object()) {
            return Err(format!(
                "Campo inválido: {key}. El archivo se conserva sin modificar."
            ));
        }
    }
    if document
        .get("inboxItems")
        .is_some_and(|value| !value.is_array())
    {
        return Err("Bandeja inválida".into());
    }
    if document
        .get("folderPath")
        .is_some_and(|value| !value.is_string())
    {
        return Err("Ruta de biblioteca inválida".into());
    }
    Ok(())
}

pub(crate) fn load_store<R: Runtime>(app: &AppHandle<R>) -> Result<Map<String, Value>, String> {
    let state = app.state::<AppStoreState>();
    let mut current = state
        .document
        .lock()
        .map_err(|_| "Store lock unavailable")?;
    if let Some(document) = current.as_ref() {
        return Ok(document.clone());
    }
    let document = read_object(
        &app.path()
            .app_data_dir()
            .map_err(|error| error.to_string())?
            .join(STORE_FILE),
    )?;
    validate_main(&document)?;
    state.exit_on_close.store(
        crate::settings_exit::exits_on_close(document.get("settings")),
        Ordering::Release,
    );
    *current = Some(document.clone());
    Ok(document)
}

pub(crate) fn exit_on_close<R: Runtime>(app: &AppHandle<R>) -> bool {
    // Los eventos de ventana no deben esperar escrituras JSON en el hilo de UI.
    app.state::<AppStoreState>()
        .exit_on_close
        .load(Ordering::Acquire)
}

pub(crate) fn ui_language<R: Runtime>(app: &AppHandle<R>) -> String {
    let state = app.state::<AppStoreState>();
    let Ok(guard) = state.document.lock() else {
        return "es".to_string();
    };
    let Some(doc) = guard.as_ref() else {
        return "es".to_string();
    };
    match doc
        .get("settings")
        .and_then(|s| s.get("uiLanguage"))
        .and_then(Value::as_str)
    {
        Some("en") => "en".to_string(),
        _ => "es".to_string(),
    }
}

#[tauri::command]
pub(crate) async fn persist_app_store(
    app: AppHandle,
    document: Map<String, Value>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppStoreState>();
        let mut current = state
            .document
            .lock()
            .map_err(|_| "Store lock unavailable")?;
        if current.is_none() {
            return Err("El store no se pudo cargar; no se sobrescribirán sus datos".into());
        }
        validate_main(&document)?;
        let bytes = serde_json::to_vec(&document).map_err(|error| error.to_string())?;
        atomic_write(
            &app.path()
                .app_data_dir()
                .map_err(|error| error.to_string())?
                .join(STORE_FILE),
            &bytes,
        )?;
        let exit_on_close = crate::settings_exit::exits_on_close(document.get("settings"));
        *current = Some(document);
        state.exit_on_close.store(exit_on_close, Ordering::Release);
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

pub(crate) fn validate_drafts(document: &Map<String, Value>) -> Result<(), String> {
    if document.get("version").and_then(Value::as_u64) != Some(1)
        || !document.get("records").is_some_and(Value::is_array)
        || document
            .get("retiredRecords")
            .is_some_and(|records| !records.is_array())
    {
        return Err(
            "Formato de borradores desconocido. El archivo se conserva sin modificar.".into(),
        );
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn load_rating_drafts(app: AppHandle) -> Result<Map<String, Value>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppStoreState>();
        let _lock = state.drafts.lock().map_err(|_| "Draft lock unavailable")?;
        let path = app
            .path()
            .app_data_dir()
            .map_err(|error| error.to_string())?
            .join(DRAFT_FILE);
        let document = match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice::<Map<String, Value>>(&bytes)
                .map_err(|error| error.to_string())?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                serde_json::from_value(serde_json::json!({"version": 1, "records": []}))
                    .map_err(|error| error.to_string())?
            }
            Err(error) => return Err(error.to_string()),
        };
        validate_drafts(&document)?;
        Ok(document)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn persist_rating_drafts(
    app: AppHandle,
    document: Map<String, Value>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        validate_drafts(&document)?;
        let state = app.state::<AppStoreState>();
        let _lock = state.drafts.lock().map_err(|_| "Draft lock unavailable")?;
        let path = app
            .path()
            .app_data_dir()
            .map_err(|error| error.to_string())?
            .join(DRAFT_FILE);
        // No convertir un documento ilegible o de una versión futura en uno vacío.
        match fs::read(&path) {
            Ok(bytes) => validate_drafts(
                &serde_json::from_slice(&bytes).map_err(|error| error.to_string())?,
            )?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
        let bytes = serde_json::to_vec(&document).map_err(|error| error.to_string())?;
        if bytes.len() > 16 * 1024 * 1024 {
            return Err("Los borradores superan el tamaño permitido".into());
        }
        atomic_write(&path, &bytes)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn validate_seasonal_cache(cache: &Value) -> Result<(), String> {
    let obj = cache
        .as_object()
        .ok_or_else(|| "Caché estacional inválida: se esperaba un objeto.".to_string())?;
    if !obj.get("data").is_some_and(Value::is_array) {
        return Err("Caché estacional inválida: campo data debe ser un array.".into());
    }
    let valid_ts = obj
        .get("timestamp")
        .and_then(Value::as_f64)
        .is_some_and(|value| value.is_finite() && value >= 0.0);
    if !valid_ts {
        return Err("Caché estacional inválida: timestamp inválido.".into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn load_seasonal_cache(app: AppHandle) -> Result<Option<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppStoreState>();
        let _lock = state
            .seasonal_cache
            .lock()
            .map_err(|_| "Seasonal cache lock unavailable")?;
        let path = app
            .path()
            .app_data_dir()
            .map_err(|error| error.to_string())?
            .join(SEASONAL_CACHE_FILE);
        let metadata = match fs::metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                eprintln!("No se pudo inspeccionar {}: {error}", path.display());
                return Ok(None);
            }
        };
        if metadata.len() > MAX_SEASONAL_CACHE_BYTES as u64 {
            eprintln!("Caché estacional excede el límite permitido: {}", path.display());
            return Ok(None);
        }
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                eprintln!("No se pudo leer {}: {error}", path.display());
                return Ok(None);
            }
        };
        let value = match serde_json::from_slice::<Value>(&bytes) {
            Ok(value) => value,
            Err(error) => {
                eprintln!("Caché estacional corrupta {}: {error}", path.display());
                return Ok(None);
            }
        };
        if let Err(error) = validate_seasonal_cache(&value) {
            eprintln!("Caché estacional inválida {}: {error}", path.display());
            return Ok(None);
        }
        Ok(Some(value))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn persist_seasonal_cache(
    app: AppHandle,
    cache: Value,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        validate_seasonal_cache(&cache)?;
        let bytes = serde_json::to_vec(&cache).map_err(|error| error.to_string())?;
        if bytes.len() > MAX_SEASONAL_CACHE_BYTES {
            return Err("La caché estacional supera el tamaño permitido".into());
        }
        let state = app.state::<AppStoreState>();
        let _lock = state
            .seasonal_cache
            .lock()
            .map_err(|_| "Seasonal cache lock unavailable")?;
        let path = app
            .path()
            .app_data_dir()
            .map_err(|error| error.to_string())?
            .join(SEASONAL_CACHE_FILE);
        atomic_write(&path, &bytes)
    })
    .await
    .map_err(|error| error.to_string())?
}

pub(crate) fn clear_seasonal_cache_sync<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let state = app.state::<AppStoreState>();
    let _lock = state
        .seasonal_cache
        .lock()
        .map_err(|_| "Seasonal cache lock unavailable")?;
    let path = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join(SEASONAL_CACHE_FILE);
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
pub(crate) async fn clear_seasonal_cache(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || clear_seasonal_cache_sync(&app))
        .await
        .map_err(|error| error.to_string())?
}

// Mantiene la firma para el contrato de validación del store en pruebas.
#[cfg(test)]
pub(crate) fn validate_store_bytes(bytes: &[u8]) -> Result<(), String> {
    serde_json::from_slice::<std::collections::HashMap<String, Value>>(bytes)
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::validate_seasonal_cache;
    use serde_json::json;

    #[test]
    fn seasonal_cache_validation_accepts_valid_payload_and_rejects_invalid() {
        assert!(validate_seasonal_cache(&json!({ "data": [], "timestamp": 1700000000000_u64 })).is_ok());
        assert!(validate_seasonal_cache(&json!({ "data": [{"id": 1}], "timestamp": 0 })).is_ok());
        assert!(validate_seasonal_cache(&json!(null)).is_err());
        assert!(validate_seasonal_cache(&json!({ "data": {}, "timestamp": 1 })).is_err());
        assert!(validate_seasonal_cache(&json!({ "data": [], "timestamp": -1 })).is_err());
        assert!(validate_seasonal_cache(&json!({ "data": [] })).is_err());
    }
}
