use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[cfg(windows)]
use winreg::{
    enums::{HKEY_CURRENT_USER, KEY_READ, KEY_SET_VALUE, KEY_WRITE},
    RegKey,
};

#[cfg(windows)]
const RUN_KEY_PATH: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(windows)]
const STARTUP_APPROVED_PATH: &str =
    r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
#[cfg(windows)]
const VALUE_NAME: &str = "Zoku";
pub(crate) const MINIMIZED_ARG: &str = "--minimized";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AutostartStatus {
    pub supported: bool,
    pub enabled: bool,
    pub minimized: bool,
    pub disabled_by_system: bool,
    pub executable_matches: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AutostartError {
    pub code: String,
    pub message: String,
}

impl AutostartError {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }
}

pub(crate) fn is_minimized_arg<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter()
        .any(|arg| arg.as_ref().trim() == MINIMIZED_ARG)
}

pub(crate) fn launched_minimized() -> bool {
    is_minimized_arg(std::env::args().skip(1))
}

pub(crate) fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path.to_path_buf()
    }
}

pub(crate) fn format_run_command(exe_path: &Path, minimized: bool) -> Result<String, AutostartError> {
    let clean = strip_verbatim_prefix(exe_path);
    let text = clean.to_string_lossy();
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(AutostartError::new(
            "invalid_executable",
            "No se pudo determinar la ruta del ejecutable.",
        ));
    }
    if trimmed.contains('"') || trimmed.chars().any(|ch| ch.is_control()) {
        return Err(AutostartError::new(
            "invalid_executable",
            "La ruta del ejecutable contiene caracteres no permitidos.",
        ));
    }
    if minimized {
        Ok(format!("\"{trimmed}\" {MINIMIZED_ARG}"))
    } else {
        Ok(format!("\"{trimmed}\""))
    }
}

pub(crate) fn parse_run_command(raw: &str) -> Option<(PathBuf, bool)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let (exe_str, rest) = if let Some(after_quote) = trimmed.strip_prefix('"') {
        let end = after_quote.find('"')?;
        (&after_quote[..end], &after_quote[end + 1..])
    } else {
        let split_at = trimmed
            .char_indices()
            .find(|(_, ch)| ch.is_whitespace())
            .map(|(idx, _)| idx)
            .unwrap_or(trimmed.len());
        (&trimmed[..split_at], &trimmed[split_at..])
    };

    let exe_trimmed = exe_str.trim();
    if exe_trimmed.is_empty() {
        return None;
    }

    let minimized = is_minimized_arg(rest.split_whitespace());
    Some((strip_verbatim_prefix(Path::new(exe_trimmed)), minimized))
}

/// Windows StartupApproved\Run stores a 12-byte REG_BINARY where byte 0 holds the state:
/// bit 0 == 1 (e.g. 0x01, 0x03) indicates the entry is disabled by Task Manager / System,
/// while even values (e.g. 0x02, 0x06) indicate it is enabled.
pub(crate) fn is_startup_approved_disabled(bytes: &[u8]) -> bool {
    bytes.first().is_some_and(|first| (first & 1) == 1)
}

#[cfg(windows)]
fn paths_match(left: &Path, right: &Path) -> bool {
    let a = strip_verbatim_prefix(left)
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase();
    let b = strip_verbatim_prefix(right)
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase();
    !a.is_empty() && a == b
}

#[cfg(windows)]
fn current_executable_path() -> Result<PathBuf, AutostartError> {
    let exe = std::env::current_exe().map_err(|error| {
        AutostartError::new(
            "executable_unavailable",
            format!("No se pudo obtener la ruta del ejecutable: {error}"),
        )
    })?;
    Ok(strip_verbatim_prefix(&exe))
}

#[cfg(windows)]
fn read_startup_approved_disabled() -> bool {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let Ok(key) = hkcu.open_subkey_with_flags(STARTUP_APPROVED_PATH, KEY_READ) else {
        return false;
    };
    let Ok(value) = key.get_raw_value(VALUE_NAME) else {
        return false;
    };
    is_startup_approved_disabled(&value.bytes)
}

#[cfg(windows)]
fn clear_startup_approved_override() {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok(key) = hkcu.open_subkey_with_flags(STARTUP_APPROVED_PATH, KEY_SET_VALUE) {
        let _ = key.delete_value(VALUE_NAME);
    }
}

#[cfg(windows)]
fn read_autostart_status_sync() -> Result<AutostartStatus, AutostartError> {
    let current_exe = current_executable_path()?;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let run_key = match hkcu.open_subkey_with_flags(RUN_KEY_PATH, KEY_READ) {
        Ok(key) => key,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(AutostartStatus {
                supported: true,
                enabled: false,
                minimized: true,
                disabled_by_system: false,
                executable_matches: false,
            });
        }
        Err(error) => {
            return Err(AutostartError::new(
                "registry_read_failed",
                format!("No se pudo leer el inicio automático en el registro: {error}"),
            ));
        }
    };

    let raw_command: String = match run_key.get_value(VALUE_NAME) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(AutostartStatus {
                supported: true,
                enabled: false,
                minimized: true,
                disabled_by_system: false,
                executable_matches: false,
            });
        }
        Err(error) => {
            return Err(AutostartError::new(
                "registry_read_failed",
                format!("No se pudo leer la entrada de inicio automático: {error}"),
            ));
        }
    };

    let parsed = parse_run_command(&raw_command);
    let (enabled, minimized, executable_matches) = match parsed {
        Some((exe, minimized)) => (true, minimized, paths_match(&exe, &current_exe)),
        None => (false, true, false),
    };
    let disabled_by_system = enabled && read_startup_approved_disabled();

    Ok(AutostartStatus {
        supported: true,
        enabled,
        minimized,
        disabled_by_system,
        executable_matches,
    })
}

#[cfg(not(windows))]
fn read_autostart_status_sync() -> Result<AutostartStatus, AutostartError> {
    Ok(AutostartStatus {
        supported: false,
        enabled: false,
        minimized: true,
        disabled_by_system: false,
        executable_matches: false,
    })
}

#[cfg(windows)]
fn set_autostart_config_sync(
    enabled: bool,
    minimized: bool,
) -> Result<AutostartStatus, AutostartError> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if enabled {
        let exe = current_executable_path()?;
        let command = format_run_command(&exe, minimized)?;
        let (run_key, _) = hkcu
            .create_subkey_with_flags(RUN_KEY_PATH, KEY_WRITE)
            .map_err(|error| {
                AutostartError::new(
                    "registry_write_failed",
                    format!("No se pudo abrir la clave de inicio de Windows: {error}"),
                )
            })?;
        run_key.set_value(VALUE_NAME, &command).map_err(|error| {
            AutostartError::new(
                "registry_write_failed",
                format!("No se pudo guardar el inicio con Windows: {error}"),
            )
        })?;
        clear_startup_approved_override();
    } else {
        match hkcu.open_subkey_with_flags(RUN_KEY_PATH, KEY_SET_VALUE) {
            Ok(run_key) => match run_key.delete_value(VALUE_NAME) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    return Err(AutostartError::new(
                        "registry_write_failed",
                        format!("No se pudo quitar el inicio con Windows: {error}"),
                    ));
                }
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(AutostartError::new(
                    "registry_write_failed",
                    format!("No se pudo abrir la clave de inicio de Windows: {error}"),
                ));
            }
        }
    }

    read_autostart_status_sync()
}

#[cfg(not(windows))]
fn set_autostart_config_sync(
    _enabled: bool,
    _minimized: bool,
) -> Result<AutostartStatus, AutostartError> {
    Err(AutostartError::new(
        "unsupported_platform",
        "El inicio automático solo está disponible en Windows.",
    ))
}

#[tauri::command]
pub async fn get_autostart_status() -> Result<AutostartStatus, AutostartError> {
    tauri::async_runtime::spawn_blocking(read_autostart_status_sync)
        .await
        .map_err(|error| AutostartError::new("task_failed", error.to_string()))?
}

#[tauri::command]
pub async fn set_autostart_config(
    enabled: bool,
    minimized: bool,
) -> Result<AutostartStatus, AutostartError> {
    tauri::async_runtime::spawn_blocking(move || set_autostart_config_sync(enabled, minimized))
        .await
        .map_err(|error| AutostartError::new("task_failed", error.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_minimized_flag_cleanly() {
        assert!(is_minimized_arg(["--minimized"]));
        assert!(is_minimized_arg(["--other", " --minimized "]));
        assert!(!is_minimized_arg(["--minimized=false"]));
        assert!(!is_minimized_arg(Vec::<&str>::new()));
    }

    #[test]
    fn strips_windows_verbatim_prefixes() {
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\C:\Program Files\Zoku\zoku.exe")),
            PathBuf::from(r"C:\Program Files\Zoku\zoku.exe")
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\UNC\server\share\zoku.exe")),
            PathBuf::from(r"\\server\share\zoku.exe")
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"D:\Apps\zoku.exe")),
            PathBuf::from(r"D:\Apps\zoku.exe")
        );
    }

    #[test]
    fn formats_and_parses_run_command_with_spaces_and_flag() {
        let path = Path::new(r"\\?\C:\Program Files\Zoku App\zoku.exe");
        let cmd_min = format_run_command(path, true).unwrap();
        assert_eq!(cmd_min, r#""C:\Program Files\Zoku App\zoku.exe" --minimized"#);
        assert_eq!(
            parse_run_command(&cmd_min),
            Some((PathBuf::from(r"C:\Program Files\Zoku App\zoku.exe"), true))
        );

        let cmd_normal = format_run_command(path, false).unwrap();
        assert_eq!(cmd_normal, r#""C:\Program Files\Zoku App\zoku.exe""#);
        assert_eq!(
            parse_run_command(&cmd_normal),
            Some((PathBuf::from(r"C:\Program Files\Zoku App\zoku.exe"), false))
        );
    }

    #[test]
    fn parses_unquoted_run_commands_and_rejects_unsafe_paths() {
        assert_eq!(
            parse_run_command(r"C:\Zoku\zoku.exe --minimized"),
            Some((PathBuf::from(r"C:\Zoku\zoku.exe"), true))
        );
        assert_eq!(parse_run_command(""), None);
        assert_eq!(parse_run_command(r#""C:\Zoku\unclosed.exe"#), None);
        assert!(format_run_command(Path::new(""), true).is_err());
        assert!(format_run_command(Path::new("C:\\Zoku\"bad\\zoku.exe"), false).is_err());
    }

    #[test]
    fn detects_startup_approved_disabled_bytes() {
        assert!(!is_startup_approved_disabled(&[]));
        assert!(!is_startup_approved_disabled(&[0x02, 0, 0, 0]));
        assert!(!is_startup_approved_disabled(&[0x06, 0, 0, 0]));
        assert!(is_startup_approved_disabled(&[0x03, 0, 0, 0]));
        assert!(is_startup_approved_disabled(&[0x01, 0, 0, 0]));
    }
}
