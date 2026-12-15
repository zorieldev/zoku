use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime, State};

pub(crate) const DOCUMENT_FILE: &str = "recent-activity.json";
const DOCUMENT_VERSION: u32 = 1;
const MAX_DOCUMENT_BYTES: u64 = 32 * 1024 * 1024;
const MAX_ENTRIES: usize = 50;
const MAX_BASELINE_ENTRIES: usize = 100_000;
const MAX_CLEARED_KEYS: usize = 50;
const MAX_PATH_UTF16: usize = 32_767;
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const MAX_TEMP_ATTEMPTS: u32 = 64;

/// Error serializable que viaja al frontend sin exponer detalles internos.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityError {
    pub code: String,
    pub message: String,
}

impl ActivityError {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }

    fn invalid(message: impl Into<String>) -> Self {
        Self::new("invalid", message)
    }

    fn corrupt(message: impl Into<String>) -> Self {
        Self::new("corrupt", message)
    }

    fn io(message: impl Into<String>) -> Self {
        Self::new("io", message)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityEntry {
    pub root_key: String,
    pub relative_path: String,
    pub file_name: String,
    pub at: i64,
    pub anime_id: Option<String>,
    pub episode_number: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InventoryEntry {
    pub relative_path: String,
    pub ready: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityBaseline {
    pub root_key: String,
    pub files: Vec<InventoryEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearedRoots {
    pub opened: Vec<String>,
    pub available: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentActivityDocument {
    pub version: u32,
    pub opened: Vec<ActivityEntry>,
    pub available: Vec<ActivityEntry>,
    pub baseline: Option<ActivityBaseline>,
    pub cleared: ClearedRoots,
}

impl Default for RecentActivityDocument {
    fn default() -> Self {
        Self {
            version: DOCUMENT_VERSION,
            opened: Vec::new(),
            available: Vec::new(),
            baseline: None,
            cleared: ClearedRoots {
                opened: Vec::new(),
                available: Vec::new(),
            },
        }
    }
}

fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

fn validate_root_key(value: &str, label: &str) -> Result<(), ActivityError> {
    if value.trim().is_empty() {
        return Err(ActivityError::invalid(format!(
            "La raiz de actividad \"{label}\" esta vacia."
        )));
    }
    if value.contains('\0') {
        return Err(ActivityError::invalid(format!(
            "La raiz de actividad \"{label}\" contiene caracteres invalidos."
        )));
    }
    if utf16_len(value) > MAX_PATH_UTF16 {
        return Err(ActivityError::invalid(format!(
            "La raiz de actividad \"{label}\" supera la longitud maxima permitida."
        )));
    }
    Ok(())
}

fn validate_relative_path(value: &str, label: &str) -> Result<(), ActivityError> {
    if value.is_empty() || utf16_len(value) > MAX_PATH_UTF16 {
        return Err(ActivityError::invalid(format!(
            "La ruta relativa de actividad \"{label}\" no es valida."
        )));
    }
    if value.contains('\0') || value.contains('\\') || value.starts_with('/') {
        return Err(ActivityError::invalid(format!(
            "La ruta relativa de actividad \"{label}\" no es valida."
        )));
    }

    let bytes = value.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
        return Err(ActivityError::invalid(format!(
            "La ruta relativa de actividad \"{label}\" no puede incluir una unidad."
        )));
    }

    for segment in value.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." || segment.contains(':') {
            return Err(ActivityError::invalid(format!(
                "La ruta relativa de actividad \"{label}\" no es valida."
            )));
        }
    }

    Ok(())
}

fn validate_entries(entries: &[ActivityEntry], label: &str) -> Result<(), ActivityError> {
    if entries.len() > MAX_ENTRIES {
        return Err(ActivityError::invalid(format!(
            "El historial \"{label}\" de actividad reciente supera el limite de {MAX_ENTRIES} entradas."
        )));
    }

    for (index, entry) in entries.iter().enumerate() {
        let entry_label = format!("{label}[{index}]");
        validate_root_key(&entry.root_key, &entry_label)?;
        validate_relative_path(&entry.relative_path, &entry_label)?;

        if entry.file_name.trim().is_empty()
            || entry.file_name.contains('\0')
            || entry.file_name.contains('/')
            || entry.file_name.contains('\\')
            || utf16_len(&entry.file_name) > MAX_PATH_UTF16
        {
            return Err(ActivityError::invalid(format!(
                "El nombre de archivo de actividad \"{entry_label}\" no es valido."
            )));
        }

        if entry.at < 0 || entry.at > MAX_SAFE_INTEGER {
            return Err(ActivityError::invalid(format!(
                "La marca de tiempo de actividad \"{entry_label}\" no es valida."
            )));
        }

        if let Some(anime_id) = entry.anime_id.as_deref() {
            if anime_id.trim().is_empty() || anime_id.contains('\0') {
                return Err(ActivityError::invalid(format!(
                    "El identificador de anime de actividad \"{entry_label}\" no es valido."
                )));
            }
        }

        if let Some(episode_number) = entry.episode_number {
            if !episode_number.is_finite() || episode_number < 0.0 {
                return Err(ActivityError::invalid(format!(
                    "El numero de episodio de actividad \"{entry_label}\" no es valido."
                )));
            }
        }
    }

    Ok(())
}

fn validate_cleared_keys(keys: &[String], label: &str) -> Result<(), ActivityError> {
    if keys.len() > MAX_CLEARED_KEYS {
        return Err(ActivityError::invalid(format!(
            "La lista de vaciados \"{label}\" supera el limite de {MAX_CLEARED_KEYS} raices."
        )));
    }

    for (index, key) in keys.iter().enumerate() {
        validate_root_key(key, &format!("{label}[{index}]"))?;
    }

    Ok(())
}

impl RecentActivityDocument {
    pub(crate) fn validate(&self) -> Result<(), ActivityError> {
        if self.version != DOCUMENT_VERSION {
            return Err(ActivityError::new(
                "version",
                format!("La version {} de actividad reciente no es compatible.", self.version),
            ));
        }

        validate_entries(&self.opened, "opened")?;
        validate_entries(&self.available, "available")?;

        if let Some(baseline) = self.baseline.as_ref() {
            validate_root_key(&baseline.root_key, "baseline")?;
            if baseline.files.len() > MAX_BASELINE_ENTRIES {
                return Err(ActivityError::invalid(format!(
                    "El inventario del baseline supera el limite de {MAX_BASELINE_ENTRIES} archivos."
                )));
            }
            for (index, file) in baseline.files.iter().enumerate() {
                validate_relative_path(&file.relative_path, &format!("baseline[{index}]"))?;
            }
        }

        validate_cleared_keys(&self.cleared.opened, "cleared.opened")?;
        validate_cleared_keys(&self.cleared.available, "cleared.available")?;

        Ok(())
    }
}

/// Estado compartido del registro: serializa lecturas y escrituras en un unico mutex.
#[derive(Default)]
pub struct RecentActivityState {
    io_lock: Arc<Mutex<()>>,
}

impl RecentActivityState {
    pub fn new() -> Self {
        Self::default()
    }

    pub(crate) fn io_lock(&self) -> Arc<Mutex<()>> {
        Arc::clone(&self.io_lock)
    }
}

pub(crate) fn document_path(dir: &Path) -> PathBuf {
    dir.join(DOCUMENT_FILE)
}

fn parse_document(bytes: &[u8]) -> Result<RecentActivityDocument, ActivityError> {
    let value: serde_json::Value = serde_json::from_slice(bytes).map_err(|error| {
        ActivityError::corrupt(format!(
            "El archivo de actividad reciente no es un JSON valido: {error}"
        ))
    })?;

    if let Some(version) = value.get("version").and_then(|value| value.as_i64()) {
        if version != i64::from(DOCUMENT_VERSION) {
            return Err(ActivityError::new(
                "version",
                format!("La version {version} de actividad reciente no es compatible."),
            ));
        }
    }

    serde_json::from_value(value).map_err(|error| {
        ActivityError::corrupt(format!(
            "El archivo de actividad reciente no tiene el formato esperado: {error}"
        ))
    })
}

fn corrupt_copy_path(path: &Path, attempt: u32) -> PathBuf {
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(DOCUMENT_FILE);
    if attempt == 0 {
        dir.join(format!("{file_name}.corrupt"))
    } else {
        dir.join(format!("{file_name}.corrupt-{attempt}"))
    }
}

fn preserve_corrupt_copy(path: &Path) -> Result<PathBuf, ActivityError> {
    for attempt in 0..100 {
        let candidate = corrupt_copy_path(path, attempt);
        match OpenOptions::new().write(true).create_new(true).open(&candidate) {
            Ok(mut target) => {
                let mut source = File::open(path).map_err(|error| {
                    ActivityError::io(format!(
                        "No se pudo leer el archivo de actividad reciente danado: {error}"
                    ))
                })?;
                io::copy(&mut source, &mut target).map_err(|error| {
                    ActivityError::io(format!(
                        "No se pudo guardar una copia del archivo de actividad reciente danado: {error}"
                    ))
                })?;
                target.sync_all().map_err(|error| {
                    ActivityError::io(format!(
                        "No se pudo sincronizar la copia del archivo de actividad reciente danado: {error}"
                    ))
                })?;
                return Ok(candidate);
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(ActivityError::io(format!(
                    "No se pudo guardar una copia del archivo de actividad reciente danado: {error}"
                )))
            }
        }
    }

    Err(ActivityError::io(
        "No se pudo encontrar un nombre libre para la copia del archivo de actividad reciente danado.",
    ))
}

pub(crate) fn read_document_at(dir: &Path) -> Result<RecentActivityDocument, ActivityError> {
    read_document_at_impl(dir, true)
}

pub(crate) fn read_document_readonly_at(
    dir: &Path,
) -> Result<RecentActivityDocument, ActivityError> {
    read_document_at_impl(dir, false)
}

fn read_document_at_impl(
    dir: &Path,
    preserve_corrupt: bool,
) -> Result<RecentActivityDocument, ActivityError> {
    let path = document_path(dir);

    let metadata = match fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Ok(RecentActivityDocument::default())
        }
        Err(error) => {
            return Err(ActivityError::io(format!(
                "No se pudo leer la actividad reciente: {error}"
            )))
        }
    };

    if !metadata.is_file() {
        return Err(ActivityError::io(
            "La ruta de actividad reciente no es un archivo valido.",
        ));
    }

    // Comprobar el tamano antes de reservar memoria o leer el contenido.
    if metadata.len() > MAX_DOCUMENT_BYTES {
        return Err(ActivityError::new(
            "size",
            "El archivo de actividad reciente supera el tamano maximo permitido.",
        ));
    }

    let file = File::open(&path).map_err(|error| {
        ActivityError::io(format!("No se pudo leer la actividad reciente: {error}"))
    })?;

    // Leer como maximo un byte por encima del limite para detectar crecimiento
    // concurrente sin reservar memoria sin cota.
    let mut bytes = Vec::new();
    let mut reader = file.take(MAX_DOCUMENT_BYTES + 1);
    reader.read_to_end(&mut bytes).map_err(|error| {
        ActivityError::io(format!("No se pudo leer la actividad reciente: {error}"))
    })?;

    if bytes.len() as u64 > MAX_DOCUMENT_BYTES {
        return Err(ActivityError::new(
            "size",
            "El archivo de actividad reciente supera el tamano maximo permitido.",
        ));
    }

    let document = match parse_document(&bytes) {
        Ok(document) => document,
        Err(error) if error.code == "version" => return Err(error),
        Err(error) => {
            if preserve_corrupt {
                preserve_corrupt_copy(&path)?;
            }
            return Err(ActivityError::corrupt(error.message));
        }
    };

    match document.validate() {
        Ok(()) => Ok(document),
        Err(error) if error.code == "version" => Err(error),
        Err(error) => {
            if preserve_corrupt {
                preserve_corrupt_copy(&path)?;
            }
            Err(ActivityError::corrupt(format!(
                "El archivo de actividad reciente no es valido: {}",
                error.message
            )))
        }
    }
}

fn write_temp_file(dir: &Path, bytes: &[u8]) -> Result<PathBuf, ActivityError> {
    for attempt in 0..MAX_TEMP_ATTEMPTS {
        let candidate = dir.join(format!(
            "{DOCUMENT_FILE}.{}.{}.tmp",
            std::process::id(),
            attempt
        ));

        match OpenOptions::new().write(true).create_new(true).open(&candidate) {
            Ok(mut file) => {
                let write_result = file.write_all(bytes).and_then(|_| file.sync_all());
                if let Err(error) = write_result {
                    drop(file);
                    let _ = fs::remove_file(&candidate);
                    return Err(ActivityError::io(format!(
                        "No se pudo escribir la actividad reciente: {error}"
                    )));
                }
                return Ok(candidate);
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(ActivityError::io(format!(
                    "No se pudo crear el archivo temporal de actividad reciente: {error}"
                )))
            }
        }
    }

    Err(ActivityError::io(
        "No se pudo crear un archivo temporal unico para la actividad reciente.",
    ))
}

#[cfg(windows)]
fn replace_file(source: &Path, target: &Path) -> Result<(), ActivityError> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, ReplaceFileW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
    }

    let source_wide = wide(source);
    let target_wide = wide(target);

    let replaced = unsafe {
        if target.exists() {
            ReplaceFileW(
                target_wide.as_ptr(),
                source_wide.as_ptr(),
                std::ptr::null(),
                0,
                std::ptr::null(),
                std::ptr::null(),
            )
        } else {
            MoveFileExW(
                source_wide.as_ptr(),
                target_wide.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        }
    };

    if replaced == 0 {
        return Err(ActivityError::io(format!(
            "No se pudo guardar la actividad reciente: {}",
            io::Error::last_os_error()
        )));
    }

    Ok(())
}

#[cfg(not(windows))]
fn replace_file(source: &Path, target: &Path) -> Result<(), ActivityError> {
    fs::rename(source, target).map_err(|error| {
        ActivityError::io(format!("No se pudo guardar la actividad reciente: {error}"))
    })
}

pub(crate) fn write_document_at(
    dir: &Path,
    document: &RecentActivityDocument,
) -> Result<(), ActivityError> {
    document.validate()?;

    let bytes = serde_json::to_vec(document).map_err(|error| {
        ActivityError::io(format!(
            "No se pudo serializar la actividad reciente: {error}"
        ))
    })?;

    if bytes.len() as u64 > MAX_DOCUMENT_BYTES {
        return Err(ActivityError::new(
            "size",
            "El documento de actividad reciente supera el tamano maximo permitido.",
        ));
    }

    fs::create_dir_all(dir).map_err(|error| {
        ActivityError::io(format!(
            "No se pudo preparar la carpeta de actividad reciente: {error}"
        ))
    })?;

    let target = document_path(dir);
    let temp = write_temp_file(dir, &bytes)?;

    if let Err(error) = replace_file(&temp, &target) {
        let _ = fs::remove_file(&temp);
        return Err(error);
    }

    Ok(())
}

fn activity_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, ActivityError> {
    app.path().app_data_dir().map_err(|error| {
        ActivityError::io(format!(
            "No se pudo resolver la carpeta de datos de Zoku: {error}"
        ))
    })
}

#[tauri::command]
pub async fn load_recent_activity<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, RecentActivityState>,
) -> Result<RecentActivityDocument, ActivityError> {
    let dir = activity_dir(&app)?;
    let io_lock = state.io_lock();

    tauri::async_runtime::spawn_blocking(move || {
        let _guard = io_lock.lock().map_err(|_| {
            ActivityError::io("El bloqueo de actividad reciente no esta disponible.")
        })?;
        read_document_at(&dir)
    })
    .await
    .map_err(|error| {
        ActivityError::io(format!(
            "No se pudo completar la lectura de actividad reciente: {error}"
        ))
    })?
}

#[tauri::command]
pub async fn commit_recent_activity<R: Runtime>(
    app: AppHandle<R>,
    document: RecentActivityDocument,
    state: State<'_, RecentActivityState>,
) -> Result<(), ActivityError> {
    document.validate()?;

    let dir = activity_dir(&app)?;
    let io_lock = state.io_lock();

    tauri::async_runtime::spawn_blocking(move || {
        let _guard = io_lock.lock().map_err(|_| {
            ActivityError::io("El bloqueo de actividad reciente no esta disponible.")
        })?;
        write_document_at(&dir, &document)
    })
    .await
    .map_err(|error| {
        ActivityError::io(format!(
            "No se pudo completar el guardado de actividad reciente: {error}"
        ))
    })?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "zoku-recent-activity-{}-{}-{}",
            std::process::id(),
            label,
            unique
        ));
        fs::create_dir_all(&dir).expect("crear carpeta temporal");
        dir
    }

    fn temp_files(dir: &Path) -> Vec<PathBuf> {
        fs::read_dir(dir)
            .expect("leer carpeta temporal")
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.path())
            .filter(|path| path.extension().and_then(|value| value.to_str()) == Some("tmp"))
            .collect()
    }

    fn entry(root_key: &str, relative_path: &str, at: i64) -> ActivityEntry {
        ActivityEntry {
            root_key: root_key.to_string(),
            relative_path: relative_path.to_string(),
            file_name: relative_path.rsplit('/').next().unwrap_or("ep.mkv").to_string(),
            at,
            anime_id: None,
            episode_number: None,
        }
    }

    fn sample_document() -> RecentActivityDocument {
        RecentActivityDocument {
            version: DOCUMENT_VERSION,
            opened: vec![entry("d:/anime", "show a/ep 01.mkv", 1_700_000_000_000)],
            available: vec![entry("d:/anime", "show a/ep 02.mkv", 1_700_000_001_000)],
            baseline: Some(ActivityBaseline {
                root_key: "d:/anime".to_string(),
                files: vec![
                    InventoryEntry {
                        relative_path: "show a/ep 01.mkv".to_string(),
                        ready: true,
                    },
                    InventoryEntry {
                        relative_path: "show a/ep 02.mkv.part".to_string(),
                        ready: false,
                    },
                ],
            }),
            cleared: ClearedRoots {
                opened: Vec::new(),
                available: vec!["e:/anime".to_string()],
            },
        }
    }

    #[test]
    fn missing_file_returns_empty_document() {
        let dir = temp_dir("missing");

        let document = read_document_at(&dir).expect("documento vacio");

        assert_eq!(document.version, DOCUMENT_VERSION);
        assert!(document.opened.is_empty());
        assert!(document.available.is_empty());
        assert!(document.baseline.is_none());
        assert!(document.cleared.opened.is_empty());
        assert!(document.cleared.available.is_empty());

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn commit_then_load_roundtrip_leaves_no_temp_files() {
        let dir = temp_dir("roundtrip");
        let document = sample_document();

        write_document_at(&dir, &document).expect("guardar documento");
        let loaded = read_document_at(&dir).expect("cargar documento");

        assert_eq!(loaded.opened, document.opened);
        assert_eq!(loaded.available, document.available);
        assert_eq!(loaded.baseline.as_ref().expect("baseline").root_key, "d:/anime");
        assert_eq!(loaded.cleared.available, vec!["e:/anime".to_string()]);
        assert!(temp_files(&dir).is_empty());

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn commit_creates_missing_directory() {
        let dir = temp_dir("new-dir");
        let nested = dir.join("nested").join("app-data");

        write_document_at(&nested, &RecentActivityDocument::default()).expect("guardar documento");
        assert!(document_path(&nested).is_file());
        assert!(temp_files(&nested).is_empty());

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn commit_rejects_invalid_document_and_preserves_previous_bytes() {
        let dir = temp_dir("invalid-commit");
        write_document_at(&dir, &sample_document()).expect("guardar documento valido");
        let original = fs::read(document_path(&dir)).expect("leer bytes originales");

        let mut invalid = sample_document();
        invalid.opened = vec![entry("d:/anime", "../escape.mkv", 1000)];

        let error = write_document_at(&dir, &invalid).expect_err("documento invalido");
        assert_eq!(error.code, "invalid");
        assert_eq!(fs::read(document_path(&dir)).expect("leer bytes"), original);
        assert!(temp_files(&dir).is_empty());

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn corrupt_file_is_copied_and_reported() {
        let dir = temp_dir("corrupt");
        let path = document_path(&dir);
        fs::write(&path, b"{ esto no es json valido").expect("escribir archivo corrupto");

        let error = read_document_at(&dir).expect_err("documento corrupto");
        assert_eq!(error.code, "corrupt");
        assert!(error.message.to_lowercase().contains("danado") || error.message.contains("valido"));
        assert!(dir.join(format!("{DOCUMENT_FILE}.corrupt")).is_file());
        assert_eq!(
            fs::read(&path).expect("leer original"),
            b"{ esto no es json valido"
        );

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn backup_failure_is_reported_as_io_and_keeps_original() {
        let dir = temp_dir("backup-failure");
        let path = document_path(&dir);
        let stored = b"{ esto no es json valido";

        fs::write(&path, stored).expect("escribir archivo corrupto");
        for attempt in 0..100 {
            fs::write(corrupt_copy_path(&path, attempt), b"ocupado")
                .expect("ocupar nombre de copia");
        }

        let error = read_document_at(&dir).expect_err("respaldo fallido");

        assert_eq!(error.code, "io");
        assert_eq!(fs::read(&path).expect("leer original"), stored);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn invalid_stored_document_is_preserved_without_overwrite() {
        let dir = temp_dir("invalid-stored");
        let path = document_path(&dir);
        let stored = br#"{"version":1,"opened":[{"rootKey":"d:/anime","relativePath":"../escape.mkv","fileName":"escape.mkv","at":1,"animeId":null,"episodeNumber":null}],"available":[],"baseline":null,"cleared":{"opened":[],"available":[]}}"#;
        fs::write(&path, stored).expect("escribir documento invalido");

        let error = read_document_at(&dir).expect_err("documento invalido");

        assert_eq!(error.code, "corrupt");
        assert!(dir.join(format!("{DOCUMENT_FILE}.corrupt")).is_file());
        assert_eq!(fs::read(&path).expect("leer original"), stored);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn future_version_is_reported_without_copy_or_reset() {
        let dir = temp_dir("future-version");
        let path = document_path(&dir);
        let stored = br#"{"version":2,"opened":[],"available":[],"baseline":null,"cleared":{"opened":[],"available":[]}}"#;
        fs::write(&path, stored).expect("escribir documento futuro");

        let error = read_document_at(&dir).expect_err("version futura");

        assert_eq!(error.code, "version");
        assert!(!dir.join(format!("{DOCUMENT_FILE}.corrupt")).exists());
        assert_eq!(fs::read(&path).expect("leer original"), stored);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn oversized_file_is_rejected_before_read() {
        let dir = temp_dir("oversized");
        let path = document_path(&dir);
        let file = File::create(&path).expect("crear archivo grande");
        file.set_len(MAX_DOCUMENT_BYTES + 1).expect("dimensionar archivo");
        drop(file);

        let error = read_document_at(&dir).expect_err("archivo demasiado grande");

        assert_eq!(error.code, "size");
        assert!(fs::read(&path)
            .map(|bytes| bytes.len() as u64 > MAX_DOCUMENT_BYTES)
            .expect("leer archivo"));

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn failed_replacement_cleans_temp_and_keeps_destination() {
        let dir = temp_dir("failed-replace");
        let target = document_path(&dir);
        fs::create_dir_all(&target).expect("crear destino ocupado");

        let error = write_document_at(&dir, &RecentActivityDocument::default())
            .expect_err("reemplazo fallido");

        assert_eq!(error.code, "io");
        assert!(target.is_dir());
        assert!(temp_files(&dir).is_empty());

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn validation_rejects_invalid_relative_paths() {
        for relative_path in [
            "../escape.mkv",
            "show/../escape.mkv",
            "show/./ep.mkv",
            "/absolute/ep.mkv",
            "\\rooted\\ep.mkv",
            "C:evil.mkv",
            "show/su:bad.mkv",
            "show//ep.mkv",
        ] {
            let document = RecentActivityDocument {
                opened: vec![entry("d:/anime", relative_path, 1000)],
                ..RecentActivityDocument::default()
            };
            assert_eq!(
                document.validate().expect_err(relative_path).code,
                "invalid",
                "deberia rechazar {relative_path}"
            );
        }
    }

    #[test]
    fn validation_rejects_limits_and_metadata() {
        let too_many = RecentActivityDocument {
            opened: (0..=MAX_ENTRIES)
                .map(|index| entry("d:/anime", &format!("show/ep {index}.mkv"), 1000))
                .collect(),
            ..RecentActivityDocument::default()
        };
        assert_eq!(too_many.validate().expect_err("limite").code, "invalid");

        let bad_time = RecentActivityDocument {
            opened: vec![entry("d:/anime", "show/ep.mkv", -1)],
            ..RecentActivityDocument::default()
        };
        assert_eq!(bad_time.validate().expect_err("tiempo").code, "invalid");

        let bad_episode = RecentActivityDocument {
            opened: vec![ActivityEntry {
                episode_number: Some(f64::NAN),
                ..entry("d:/anime", "show/ep.mkv", 1000)
            }],
            ..RecentActivityDocument::default()
        };
        assert_eq!(bad_episode.validate().expect_err("episodio").code, "invalid");

        let bad_baseline = RecentActivityDocument {
            baseline: Some(ActivityBaseline {
                root_key: "d:/anime".to_string(),
                files: vec![InventoryEntry {
                    relative_path: "show/../ep.mkv".to_string(),
                    ready: true,
                }],
            }),
            ..RecentActivityDocument::default()
        };
        assert_eq!(bad_baseline.validate().expect_err("baseline").code, "invalid");

        let bad_cleared = RecentActivityDocument {
            cleared: ClearedRoots {
                opened: (0..=MAX_CLEARED_KEYS)
                    .map(|index| format!("z:/root {index}"))
                    .collect(),
                available: Vec::new(),
            },
            ..RecentActivityDocument::default()
        };
        assert_eq!(bad_cleared.validate().expect_err("vaciados").code, "invalid");
    }

    #[test]
    fn validation_rejects_unknown_version() {
        let future = RecentActivityDocument {
            version: DOCUMENT_VERSION + 1,
            ..RecentActivityDocument::default()
        };

        assert_eq!(future.validate().expect_err("version").code, "version");
    }
}
