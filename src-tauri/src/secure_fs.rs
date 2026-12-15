use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

#[cfg(windows)]
use std::ffi::OsStr;
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;
#[cfg(windows)]
use windows_sys::Win32::Foundation::ERROR_MORE_DATA;
#[cfg(windows)]
use windows_sys::Win32::System::RestartManager::{
    CCH_RM_MAX_APP_NAME,
    CCH_RM_MAX_SVC_NAME,
    CCH_RM_SESSION_KEY,
    RM_PROCESS_INFO,
    RmEndSession,
    RmGetList,
    RmRegisterResources,
    RmStartSession,
};

use notify::{
    event::{CreateKind, EventKind, ModifyKind, RemoveKind, RenameMode},
    RecommendedWatcher, RecursiveMode, Watcher,
};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Runtime, State};
use tauri_plugin_opener::OpenerExt;

const WATCH_DEBOUNCE_MS: u64 = 800;
const MAX_SCAN_DEPTH: usize = 3;
pub(crate) const VIDEO_EXTENSIONS: &[&str] = &["mkv", "mp4", "avi", "webm", "mov"];
const TEMP_DOWNLOAD_EXTENSIONS: &[&str] = &["!qb", "part", "bc!"];
const SUBTITLE_EXTENSIONS: &[&str] = &["srt", "ass", "ssa", "vtt", "sub", "idx"];

pub struct LibraryState {
    root: Mutex<Option<PathBuf>>,
    watcher: Mutex<Option<LibraryWatcherHandle>>,
    scope_lock: Mutex<()>,
}

impl LibraryState {
    pub fn new() -> Self {
        Self {
            root: Mutex::new(None),
            watcher: Mutex::new(None),
            scope_lock: Mutex::new(()),
        }
    }
}

struct LibraryWatcherHandle {
    _watcher: RecommendedWatcher,
    task: tauri::async_runtime::JoinHandle<()>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryChangedEvent {
    root_path: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryScopeResult {
    root_path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryScanResult {
    directories: Vec<LibraryDirectoryEntry>,
    root_files: Vec<LibraryFileEntry>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryDirectoryEntry {
    name: String,
    path: String,
    files: Vec<LibraryFileEntry>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryFileEntry {
    name: String,
    path: String,
    modified_at_ms: Option<u64>,
}

pub(crate) fn canonicalize_directory(path: &Path) -> Result<PathBuf, String> {
    if path.as_os_str().is_empty() {
        return Err("La ruta de la biblioteca esta vacia.".into());
    }

    let canonical = fs::canonicalize(path)
        .map_err(|_| "No se pudo resolver la carpeta de biblioteca.".to_string())?;
    if !canonical.is_dir() {
        return Err("La ruta de biblioteca no es una carpeta valida.".into());
    }

    Ok(canonical)
}

pub(crate) fn canonicalize_existing_path(path: &Path) -> Result<PathBuf, String> {
    if path.as_os_str().is_empty() {
        return Err("La ruta objetivo esta vacia.".into());
    }

    fs::canonicalize(path)
        .map_err(|_| "La ruta objetivo no existe o no se pudo resolver.".to_string())
}

pub(crate) fn ensure_within_root(root: &Path, target: &Path) -> Result<PathBuf, String> {
    let canonical_root = canonicalize_directory(root)?;
    let canonical_target = canonicalize_existing_path(target)?;

    if !canonical_target.starts_with(&canonical_root) {
        return Err("La ruta objetivo esta fuera de la biblioteca autorizada.".into());
    }

    if canonical_target == canonical_root {
        return Err("No se permite realizar operaciones destructivas sobre la raiz de la biblioteca.".into());
    }

    Ok(canonical_target)
}

pub(crate) fn current_root(state: &State<'_, LibraryState>) -> Result<PathBuf, String> {
    let guard = state
        .root
        .lock()
        .map_err(|_| "No se pudo acceder al estado de seguridad de la biblioteca.".to_string())?;

    guard
        .clone()
        .ok_or_else(|| "No hay una biblioteca autorizada configurada.".to_string())
}

fn is_relevant_media_file(path: &Path) -> bool {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase());

    match extension.as_deref() {
        Some(value) => {
            VIDEO_EXTENSIONS.contains(&value) || TEMP_DOWNLOAD_EXTENSIONS.contains(&value)
        }
        None => false,
    }
}

fn is_relevant_extension(path: &Path) -> bool {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase());

    match extension.as_deref() {
        Some(value) => {
            VIDEO_EXTENSIONS.contains(&value) || TEMP_DOWNLOAD_EXTENSIONS.contains(&value)
        }
        None => true,
    }
}

fn is_subtitle_file(path: &Path) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .map(|value| SUBTITLE_EXTENSIONS.contains(&value.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn is_relevant_event_kind(kind: &EventKind) -> bool {
    matches!(
        kind,
        EventKind::Any
            | EventKind::Create(CreateKind::Any)
            | EventKind::Create(CreateKind::File)
            | EventKind::Create(CreateKind::Folder)
            | EventKind::Remove(RemoveKind::Any)
            | EventKind::Remove(RemoveKind::File)
            | EventKind::Remove(RemoveKind::Folder)
            | EventKind::Modify(ModifyKind::Any)
            | EventKind::Modify(ModifyKind::Data(_))
            | EventKind::Modify(ModifyKind::Metadata(_))
            | EventKind::Modify(ModifyKind::Name(RenameMode::Any))
            | EventKind::Modify(ModifyKind::Name(RenameMode::Both))
            | EventKind::Modify(ModifyKind::Name(RenameMode::From))
            | EventKind::Modify(ModifyKind::Name(RenameMode::To))
    )
}

fn should_emit_for_event(event: &notify::Event) -> bool {
    if !is_relevant_event_kind(&event.kind) {
        return false;
    }

    if event.paths.is_empty() {
        return true;
    }

    event.paths.iter().any(|path| {
        if path.extension().is_none() {
            return true;
        }

        is_relevant_extension(path)
    })
}

fn stop_library_watcher(state: &LibraryState) -> Result<(), String> {
    let existing = {
        let mut guard = state
            .watcher
            .lock()
            .map_err(|_| "No se pudo acceder al watcher de la biblioteca.".to_string())?;
        guard.take()
    };

    if let Some(handle) = existing {
        handle.task.abort();
        drop(handle);
    }

    Ok(())
}

fn start_library_watcher<R: Runtime>(
    app: &AppHandle<R>,
    state: &LibraryState,
    root: &Path,
) -> Result<(), String> {
    stop_library_watcher(state)?;

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<()>();
    let root_path = root.to_path_buf();
    let root_path_for_event = root_path.to_string_lossy().to_string();

    let mut watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        if let Ok(event) = result {
            if should_emit_for_event(&event) {
                let _ = tx.send(());
            }
        }
    })
    .map_err(|error| format!("No se pudo iniciar el watcher de biblioteca: {error}"))?;

    watcher
        .watch(&root_path, RecursiveMode::Recursive)
        .map_err(|error| format!("No se pudo observar la biblioteca seleccionada: {error}"))?;

    let app_handle = app.clone();
    let task = tauri::async_runtime::spawn(async move {
        while rx.recv().await.is_some() {
            let debounce = tokio::time::sleep(Duration::from_millis(WATCH_DEBOUNCE_MS));
            tokio::pin!(debounce);

            loop {
                tokio::select! {
                    _ = &mut debounce => {
                        let _ = app_handle.emit(
                            "library-changed",
                            LibraryChangedEvent {
                                root_path: root_path_for_event.clone(),
                            },
                        );
                        break;
                    }
                    maybe_signal = rx.recv() => {
                        if maybe_signal.is_none() {
                            return;
                        }
                        debounce
                            .as_mut()
                            .reset(tokio::time::Instant::now() + Duration::from_millis(WATCH_DEBOUNCE_MS));
                    }
                }
            }
        }
    });

    let mut guard = state
        .watcher
        .lock()
        .map_err(|_| "No se pudo acceder al watcher de la biblioteca.".to_string())?;
    *guard = Some(LibraryWatcherHandle {
        _watcher: watcher,
        task,
    });

    Ok(())
}

fn build_file_entry(name: String, path: &Path, metadata: &fs::Metadata) -> LibraryFileEntry {
    LibraryFileEntry {
        name,
        path: path.to_string_lossy().to_string(),
        modified_at_ms: metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis() as u64),
    }
}

fn scan_directory_recursive(
    directory: &Path,
    relative_prefix: &str,
    depth: usize,
    out: &mut Vec<LibraryDirectoryEntry>,
) -> Result<bool, String> {
    let mut direct_files = Vec::new();
    let mut child_dirs = Vec::new();

    let read_dir = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(_) if depth > 1 => return Ok(false),
        Err(error) => return Err(format!("No se pudo leer la carpeta de biblioteca: {error}")),
    };

    for entry in read_dir {
        let entry = entry.map_err(|error| format!("No se pudo inspeccionar la biblioteca: {error}"))?;
        let file_type = entry
            .file_type()
            .map_err(|error| format!("No se pudo leer el tipo de entrada de biblioteca: {error}"))?;
        if file_type.is_symlink() {
            continue;
        }

        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();

        if file_type.is_dir() {
            if depth < MAX_SCAN_DEPTH {
                child_dirs.push((name, path));
            }
            continue;
        }

        if file_type.is_file() && is_relevant_media_file(&path) {
            let metadata = entry
                .metadata()
                .map_err(|error| format!("No se pudo leer metadatos de biblioteca: {error}"))?;
            direct_files.push(build_file_entry(name, &path, &metadata));
        }
    }

    let mut child_entries = Vec::new();
    let mut any_child_had_files = false;
    for (child_name, child_path) in child_dirs {
        let child_prefix = format!("{relative_prefix}/{child_name}");
        if scan_directory_recursive(&child_path, &child_prefix, depth + 1, &mut child_entries)? {
            any_child_had_files = true;
        }
    }

    let has_direct_files = !direct_files.is_empty();
    let should_emit = if depth == 1 {
        has_direct_files || !any_child_had_files
    } else {
        has_direct_files
    };

    if should_emit {
        out.push(LibraryDirectoryEntry {
            name: relative_prefix.to_string(),
            path: directory.to_string_lossy().to_string(),
            files: direct_files,
        });
    }
    out.extend(child_entries);

    Ok(has_direct_files || any_child_had_files)
}

fn scan_library_root(root: &Path) -> Result<LibraryScanResult, String> {
    let mut directories = Vec::new();
    let mut root_files = Vec::new();

    for entry in fs::read_dir(root)
        .map_err(|error| format!("No se pudo leer la carpeta de biblioteca: {error}"))?
    {
        let entry =
            entry.map_err(|error| format!("No se pudo inspeccionar la biblioteca: {error}"))?;
        let file_type = entry
            .file_type()
            .map_err(|error| format!("No se pudo leer el tipo de entrada de biblioteca: {error}"))?;
        if file_type.is_symlink() {
            continue;
        }

        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();

        if file_type.is_dir() {
            scan_directory_recursive(&path, &name, 1, &mut directories)?;
            continue;
        }

        if file_type.is_file() && is_relevant_media_file(&path) {
            let metadata = entry
                .metadata()
                .map_err(|error| format!("No se pudo leer metadatos de biblioteca: {error}"))?;
            root_files.push(build_file_entry(name, &path, &metadata));
        }
    }

    Ok(LibraryScanResult {
        directories,
        root_files,
    })
}

#[cfg(windows)]
fn to_wide_null(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn read_wide_string(buffer: &[u16]) -> String {
    let end = buffer.iter().position(|value| *value == 0).unwrap_or(buffer.len());
    String::from_utf16_lossy(&buffer[..end]).trim().to_string()
}

#[cfg(windows)]
fn get_locking_process_names(path: &Path) -> Result<Vec<String>, String> {
    let mut session_handle = 0u32;
    let mut session_key = [0u16; (CCH_RM_SESSION_KEY as usize) + 1];

    let start_result = unsafe { RmStartSession(&mut session_handle, 0, session_key.as_mut_ptr()) };
    if start_result != 0 {
      return Err(format!("No se pudo iniciar la sesion de verificacion de bloqueo: {start_result}"));
    }

    let resource_path = to_wide_null(path.as_os_str());
    let resources = [resource_path.as_ptr()];

    let register_result = unsafe {
        RmRegisterResources(
            session_handle,
            resources.len() as u32,
            resources.as_ptr(),
            0,
            std::ptr::null(),
            0,
            std::ptr::null(),
        )
    };

    if register_result != 0 {
        unsafe { RmEndSession(session_handle) };
        return Err(format!("No se pudo registrar el recurso para verificar bloqueo: {register_result}"));
    }

    let mut needed = 0u32;
    let mut count = 0u32;
    let mut reboot_reasons = 0u32;
    let mut names = Vec::new();

    let first_result = unsafe {
        RmGetList(
            session_handle,
            &mut needed,
            &mut count,
            std::ptr::null_mut(),
            &mut reboot_reasons,
        )
    };

    if first_result == ERROR_MORE_DATA {
        let mut process_info = vec![
            RM_PROCESS_INFO {
                Process: unsafe { std::mem::zeroed() },
                strAppName: [0; (CCH_RM_MAX_APP_NAME as usize) + 1],
                strServiceShortName: [0; (CCH_RM_MAX_SVC_NAME as usize) + 1],
                ApplicationType: 0,
                AppStatus: 0,
                TSSessionId: 0,
                bRestartable: 0,
            };
            needed as usize
        ];
        count = needed;

        let second_result = unsafe {
            RmGetList(
                session_handle,
                &mut needed,
                &mut count,
                process_info.as_mut_ptr(),
                &mut reboot_reasons,
            )
        };

        if second_result != 0 {
            unsafe { RmEndSession(session_handle) };
            return Err(format!("No se pudo obtener la lista de procesos bloqueando el archivo: {second_result}"));
        }

        names = process_info
            .into_iter()
            .take(count as usize)
            .map(|info| read_wide_string(&info.strAppName))
            .filter(|name| !name.is_empty())
            .collect();
    } else if first_result != 0 {
        unsafe { RmEndSession(session_handle) };
        return Err(format!("No se pudo consultar si el archivo estaba en uso: {first_result}"));
    }

    unsafe { RmEndSession(session_handle) };
    Ok(names)
}

#[cfg(windows)]
fn ensure_file_not_in_use(path: &Path) -> Result<(), String> {
    let locking_processes = get_locking_process_names(path)?;
    if !locking_processes.is_empty() {
        return Err(format!(
            "El archivo esta siendo usado por otra aplicacion: {}",
            locking_processes.join(", ")
        ));
    }

    let mut options = fs::OpenOptions::new();
    options.read(true).share_mode(0);
    options
        .open(path)
        .map(|_| ())
        .map_err(|error| format!("El archivo esta siendo usado por otra aplicacion: {error}"))
}

#[cfg(not(windows))]
fn ensure_file_not_in_use(_path: &Path) -> Result<(), String> {
    Ok(())
}

fn ensure_path_not_in_use(path: &Path) -> Result<(), String> {
    if path.is_file() {
        return ensure_file_not_in_use(path);
    }

    if path.is_dir() {
        for entry in fs::read_dir(path)
            .map_err(|error| format!("No se pudo inspeccionar la carpeta para borrar: {error}"))?
        {
            let entry =
                entry.map_err(|error| format!("No se pudo inspeccionar la carpeta para borrar: {error}"))?;
            ensure_path_not_in_use(&entry.path())?;
        }
    }

    Ok(())
}

#[tauri::command]
pub async fn ensure_library_scope<R: Runtime>(
    app: AppHandle<R>,
    path: String,
) -> Result<LibraryScopeResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;

        let state = app.state::<LibraryState>();
        let _scope_guard = state
            .scope_lock
            .lock()
            .map_err(|_| "No se pudo sincronizar el cambio de alcance de la biblioteca.".to_string())?;
        let next_root = if path.trim().is_empty() {
            None
        } else {
            Some(canonicalize_directory(Path::new(&path))?)
        };

        if let Some(root) = next_root.as_deref() {
            start_library_watcher(&app, &state, root)?;
        } else {
            stop_library_watcher(&state)?;
        }

        let mut guard = state
            .root
            .lock()
            .map_err(|_| "No se pudo acceder al estado de seguridad de la biblioteca.".to_string())?;
        *guard = next_root;

        Ok(LibraryScopeResult {
            root_path: guard
                .as_ref()
                .map(|root| root.to_string_lossy().to_string())
                .unwrap_or_default(),
        })
    })
    .await
    .map_err(|error| format!("Error al configurar la biblioteca: {error}"))?
}

pub(crate) fn reset_library_scope(state: &LibraryState) -> Result<(), String> {
    let _scope_guard = state
        .scope_lock
        .lock()
        .map_err(|_| "No se pudo sincronizar el cambio de alcance de la biblioteca.".to_string())?;
    stop_library_watcher(state)?;
    let mut guard = state
        .root
        .lock()
        .map_err(|_| "No se pudo acceder al estado de seguridad de la biblioteca.".to_string())?;
    *guard = None;
    Ok(())
}

#[tauri::command]
pub async fn scan_library_entries(
    state: State<'_, LibraryState>,
) -> Result<LibraryScanResult, String> {
    let root = current_root(&state)?;

    tauri::async_runtime::spawn_blocking(move || scan_library_root(&root))
        .await
        .map_err(|error| format!("El escaneo de biblioteca fallo: {error}"))?
}

fn delete_path_within_root(
    root: &Path,
    path: &Path,
    recursive: bool,
    to_trash: bool,
    allow_subtitle_residuals: bool,
) -> Result<(), String> {
    let target = ensure_within_root(root, path)?;

    if target.is_file() {
        ensure_path_not_in_use(&target)?;
        if to_trash {
            trash::delete(&target)
                .map_err(|error| format!("No se pudo mover el archivo a la papelera: {error}"))?;
        } else {
            fs::remove_file(&target)
                .map_err(|error| format!("No se pudo borrar el archivo: {error}"))?;
        }
        return Ok(());
    }

    if target.is_dir() {
        if !recursive {
            let mut entries = Vec::new();
            for entry in fs::read_dir(&target)
                .map_err(|error| format!("No se pudo inspeccionar la carpeta: {error}"))?
            {
                let entry =
                    entry.map_err(|error| format!("No se pudo inspeccionar la carpeta: {error}"))?;
                let file_type = entry
                    .file_type()
                    .map_err(|error| format!("No se pudo inspeccionar la carpeta: {error}"))?;
                entries.push((entry.path(), file_type));
            }

            if !entries.is_empty() {
                if !allow_subtitle_residuals {
                    return Err("La carpeta no esta vacia.".into());
                }

                let only_subtitles = entries
                    .iter()
                    .all(|(entry_path, file_type)| file_type.is_file() && is_subtitle_file(entry_path));
                if !only_subtitles {
                    return Err(
                        "FOLDER_NOT_EMPTY_OTHER_FILES: La carpeta contiene otros archivos.".into(),
                    );
                }

                ensure_path_not_in_use(&target)?;

                if to_trash {
                    trash::delete(&target).map_err(|error| {
                        format!("No se pudo mover la carpeta a la papelera: {error}")
                    })?;
                } else {
                    for (entry_path, _) in &entries {
                        fs::remove_file(entry_path)
                            .map_err(|error| format!("No se pudo borrar el archivo: {error}"))?;
                    }
                    fs::remove_dir(&target)
                        .map_err(|error| format!("No se pudo borrar la carpeta: {error}"))?;
                }
                return Ok(());
            }
        }

        ensure_path_not_in_use(&target)?;

        if to_trash {
            trash::delete(&target)
                .map_err(|error| format!("No se pudo mover la carpeta a la papelera: {error}"))?;
        } else if recursive {
            fs::remove_dir_all(&target)
                .map_err(|error| format!("No se pudo borrar la carpeta: {error}"))?;
        } else {
            fs::remove_dir(&target)
                .map_err(|error| format!("No se pudo borrar la carpeta: {error}"))?;
        }
        return Ok(());
    }

    Err("La ruta objetivo no es un archivo ni una carpeta valida.".into())
}

#[tauri::command]
pub async fn secure_delete_path(
    path: String,
    recursive: bool,
    to_trash: Option<bool>,
    allow_subtitle_residuals: Option<bool>,
    state: State<'_, LibraryState>,
) -> Result<(), String> {
    let root = current_root(&state)?;
    let to_trash = to_trash.unwrap_or(false);
    let allow_subtitle_residuals = allow_subtitle_residuals.unwrap_or(false);

    tokio::task::spawn_blocking(move || {
        delete_path_within_root(
            &root,
            Path::new(&path),
            recursive,
            to_trash,
            allow_subtitle_residuals,
        )
    })
    .await
    .map_err(|error| format!("La operacion de borrado fallo: {error}"))?
}

fn resolve_openable_library_dir(root: &Path, raw_path: &str) -> Result<PathBuf, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("La ruta de la carpeta esta vacia.".into());
    }

    let target = ensure_within_root(root, Path::new(trimmed))?;
    if target.is_dir() {
        return Ok(target);
    }
    if target.is_file() {
        let parent = target
            .parent()
            .ok_or_else(|| "La carpeta no existe en disco.".to_string())?;
        return ensure_within_root(root, parent);
    }

    Err("La carpeta no existe en disco.".into())
}

fn format_path_for_opener(path: &Path) -> String {
    let raw = path.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{unc}");
        }
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            if stripped.as_bytes().get(1) == Some(&b':') {
                return stripped.to_string();
            }
        }
    }
    raw.into_owned()
}

#[tauri::command]
pub async fn open_library_folder(
    app: AppHandle,
    state: State<'_, LibraryState>,
    path: String,
) -> Result<(), String> {
    let root = current_root(&state)?;
    let target = tokio::task::spawn_blocking(move || resolve_openable_library_dir(&root, &path))
        .await
        .map_err(|error| format!("No se pudo validar la carpeta: {error}"))??;

    app.opener()
        .open_path(format_path_for_opener(&target), None::<&str>)
        .map_err(|error| format!("No se pudo abrir la carpeta: {error}"))
}

#[cfg(test)]
mod tests {
    use super::{
        current_root_for_test, delete_path_within_root, reset_library_scope,
        resolve_openable_library_dir, scan_library_root, LibraryState,
    };
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_root(label: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "zoku_secure_fs_{label}_{}_{}",
            std::process::id(),
            unique
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn scans_level1_empty_and_direct_and_nested_subfolders() {
        let root = make_temp_root("scan");
        fs::create_dir_all(root.join("AnimeA")).unwrap();
        fs::write(root.join("AnimeA/ep01.mkv"), b"video").unwrap();

        fs::create_dir_all(root.join("EmptySeries")).unwrap();

        fs::create_dir_all(root.join("Franchise/Season 1")).unwrap();
        fs::create_dir_all(root.join("Franchise/Season 2")).unwrap();
        fs::create_dir_all(root.join("Franchise/Extras")).unwrap();
        fs::write(root.join("Franchise/Season 1/s1e01.mkv"), b"v1").unwrap();
        fs::write(root.join("Franchise/Season 2/s2e01.mkv"), b"v2").unwrap();
        fs::write(root.join("Franchise/Extras/README"), b"docs").unwrap();
        fs::write(root.join("README"), b"root docs").unwrap();

        fs::create_dir_all(root.join("Mixed/OVA")).unwrap();
        fs::write(root.join("Mixed/ep01.mkv"), b"main").unwrap();
        fs::write(root.join("Mixed/OVA/ova01.mkv"), b"ova").unwrap();

        fs::create_dir_all(root.join("Deep/L2/L3/L4")).unwrap();
        fs::write(root.join("Deep/L2/L3/ep3.mkv"), b"l3").unwrap();
        fs::write(root.join("Deep/L2/L3/L4/ep4.mkv"), b"l4").unwrap();

        let result = scan_library_root(&root).unwrap();
        let names: Vec<&str> = result.directories.iter().map(|d| d.name.as_str()).collect();

        assert!(names.contains(&"AnimeA"));
        assert!(names.contains(&"EmptySeries"));
        assert!(!names.contains(&"Franchise"));
        assert!(names.contains(&"Franchise/Season 1"));
        assert!(names.contains(&"Franchise/Season 2"));
        assert!(!names.contains(&"Franchise/Extras"));
        assert!(result.root_files.is_empty());
        assert!(names.contains(&"Mixed"));
        assert!(names.contains(&"Mixed/OVA"));
        assert!(names.contains(&"Deep/L2/L3"));
        assert!(!names.contains(&"Deep/L2/L3/L4"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn delete_folder_allows_subtitle_residuals_only_when_opted_in() {
        let root = make_temp_root("subs");

        let sub_only = root.join("SubOnly");
        fs::create_dir_all(&sub_only).unwrap();
        fs::write(sub_only.join("ep01.srt"), b"1").unwrap();
        fs::write(sub_only.join("ep02.ass"), b"2").unwrap();

        let err_default = delete_path_within_root(&root, &sub_only, false, false, false).unwrap_err();
        assert_eq!(err_default, "La carpeta no esta vacia.");
        assert!(sub_only.exists());

        delete_path_within_root(&root, &sub_only, false, false, true).unwrap();
        assert!(!sub_only.exists());

        let mixed = root.join("WithOther");
        fs::create_dir_all(&mixed).unwrap();
        fs::write(mixed.join("ep01.srt"), b"1").unwrap();
        fs::write(mixed.join("notes.txt"), b"keep").unwrap();

        let err_other = delete_path_within_root(&root, &mixed, false, false, true).unwrap_err();
        assert!(err_other.contains("FOLDER_NOT_EMPTY_OTHER_FILES"));
        assert!(mixed.join("ep01.srt").exists());
        assert!(mixed.join("notes.txt").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_openable_library_dir_validates_root_and_existence() {
        let root = make_temp_root("open_dir");
        let outside = make_temp_root("open_outside");
        let series = root.join("Frieren");
        fs::create_dir_all(&series).unwrap();
        let file = series.join("ep01.mkv");
        fs::write(&file, b"video").unwrap();

        let canonical_series = fs::canonicalize(&series).unwrap();
        assert_eq!(
            resolve_openable_library_dir(&root, &series.to_string_lossy()).unwrap(),
            canonical_series
        );
        assert_eq!(
            resolve_openable_library_dir(&root, &file.to_string_lossy()).unwrap(),
            canonical_series
        );

        assert!(resolve_openable_library_dir(&root, "").is_err());
        assert!(resolve_openable_library_dir(&root, &outside.to_string_lossy()).is_err());
        assert!(resolve_openable_library_dir(&root, &root.join("Missing").to_string_lossy()).is_err());

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[cfg(windows)]
    #[test]
    fn format_path_for_opener_strips_verbatim_drive_and_unc_prefixes() {
        use super::format_path_for_opener;
        use std::path::Path;

        assert_eq!(
            format_path_for_opener(Path::new(r"\\?\C:\Anime\Frieren")),
            r"C:\Anime\Frieren"
        );
        assert_eq!(
            format_path_for_opener(Path::new(r"\\?\UNC\nas\anime\Frieren")),
            r"\\nas\anime\Frieren"
        );
        assert_eq!(
            format_path_for_opener(Path::new(r"D:\Media\Anime")),
            r"D:\Media\Anime"
        );
    }

    #[test]
    fn reset_library_scope_clears_authorized_root() {
        let root = make_temp_root("reset_scope");
        let state = LibraryState::new();
        {
            let mut guard = state.root.lock().unwrap();
            *guard = Some(root.clone());
        }
        assert!(current_root_for_test(&state).is_some());
        reset_library_scope(&state).unwrap();
        assert!(current_root_for_test(&state).is_none());
        let _ = fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
fn current_root_for_test(state: &LibraryState) -> Option<PathBuf> {
    state.root.lock().ok().and_then(|guard| guard.clone())
}
