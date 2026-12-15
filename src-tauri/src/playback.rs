use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    process::Command,
};

use serde::Serialize;
use tauri::State;

use crate::secure_fs::{current_root, ensure_within_root, LibraryState, VIDEO_EXTENSIONS};

const DEFAULT_VIDEO_ASSOC_EXTENSIONS: &[&str] = &[".mkv", ".mp4", ".avi", ".webm", ".mov"];

#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;
#[cfg(windows)]
use windows_sys::Win32::Foundation::{CloseHandle, ERROR_MORE_DATA, S_FALSE};
#[cfg(windows)]
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
#[cfg(windows)]
use windows_sys::Win32::System::RestartManager::{
    CCH_RM_MAX_APP_NAME, CCH_RM_MAX_SVC_NAME, CCH_RM_SESSION_KEY, RM_PROCESS_INFO, RmEndSession,
    RmGetList, RmRegisterResources, RmStartSession,
};
#[cfg(windows)]
use windows_sys::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_TERMINATE,
};
#[cfg(windows)]
use windows_sys::Win32::UI::Shell::{
    AssocQueryStringW, ASSOCSTR_EXECUTABLE, ASSOCSTR_FRIENDLYAPPNAME,
};
#[cfg(windows)]
use winreg::{enums::*, RegKey};

#[cfg(windows)]
const INVALID_HANDLE_VALUE: windows_sys::Win32::Foundation::HANDLE = !0 as *mut _;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LockedMediaFileResult {
    path: String,
    process_name: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerStatus {
    is_running: bool,
    active_file: Option<LockedMediaFileResult>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerExecutableInfo {
    key: String,
    executable_path: String,
    process_name: String,
    display_name: String,
}

#[cfg(test)]
#[derive(Clone, Serialize, serde::Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MpvStatusResult {
    pub is_live: bool,
    #[serde(default)]
    pub sample_status: String,
    pub player: String,
    pub position_ms: u64,
    pub duration_ms: u64,
    pub state: String,
    pub filepath: Option<String>,
}

pub fn is_mpv_executable(executable_path: &Path) -> bool {
    let process_name = executable_path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    normalize_player_key(&player_key_from_process_name(process_name)) == "mpv"
}

fn normalize_process_name(name: &str) -> String {
    name.trim().to_lowercase().trim_end_matches(".exe").to_string()
}

fn normalize_player_key(key: &str) -> String {
    match normalize_process_name(key).as_str() {
        "mpv" => "mpv".into(),
        "vlc" => "vlc".into(),
        "mpc" | "mpc-hc" | "mpc-be" => "mpc".into(),
        "potplayer" => "potplayer".into(),
        _ => "other".into(),
    }
}

fn player_key_from_process_name(process_name: &str) -> String {
    let normalized = normalize_process_name(process_name);
    match normalized.as_str() {
        "mpv" => "mpv".into(),
        "vlc" => "vlc".into(),
        "mpc-hc64" | "mpc-hc" | "mpc-be64" | "mpc-be" => "mpc".into(),
        "potplayermini64" | "potplayermini" | "potplayer" => "potplayer".into(),
        _ => "other".into(),
    }
}

fn display_name_for_key(key: &str) -> String {
    match normalize_player_key(key).as_str() {
        "mpv" => "MPV".into(),
        "vlc" => "VLC".into(),
        "mpc" => "MPC".into(),
        "potplayer" => "PotPlayer".into(),
        _ => "Otro".into(),
    }
}

fn build_player_info(executable_path: PathBuf, fallback_key: Option<&str>) -> Option<PlayerExecutableInfo> {
    if !executable_path.is_file() {
        return None;
    }

    let normalized_path = fs::canonicalize(&executable_path).ok()?;
    let process_name = normalize_process_name(
        normalized_path
            .file_stem()
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or_default()
            .as_str(),
    );

    if process_name.is_empty() {
        return None;
    }

    let inferred_key = fallback_key
        .map(normalize_player_key)
        .filter(|key| key != "other")
        .unwrap_or_else(|| player_key_from_process_name(&process_name));
    let key = if inferred_key == "other" {
        player_key_from_process_name(&process_name)
    } else {
        inferred_key
    };

    Some(PlayerExecutableInfo {
        key: key.clone(),
        executable_path: normalized_path.to_string_lossy().to_string(),
        process_name,
        display_name: display_name_for_key(&key),
    })
}

fn expand_windows_env_vars(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after_start = &rest[start + 1..];
        if let Some(end) = after_start.find('%') {
            let var_name = &after_start[..end];
            if !var_name.is_empty() {
                if let Some(val) = std::env::var_os(var_name) {
                    out.push_str(&val.to_string_lossy());
                    rest = &after_start[end + 1..];
                    continue;
                }
            }
            out.push('%');
            out.push_str(var_name);
            out.push('%');
            rest = &after_start[end + 1..];
        } else {
            out.push('%');
            rest = after_start;
            break;
        }
    }
    out.push_str(rest);
    out
}

fn extract_exe_path_from_command(raw_command: &str) -> Option<PathBuf> {
    let expanded = expand_windows_env_vars(raw_command.trim());
    let trimmed = expanded.trim();
    if trimmed.is_empty() {
        return None;
    }

    let candidate = if let Some(after_quote) = trimmed.strip_prefix('"') {
        let end_quote = after_quote.find('"')?;
        after_quote[..end_quote].trim()
    } else {
        let lower = trimmed.to_ascii_lowercase();
        let mut found_end = None;
        let mut search_from = 0usize;
        while let Some(rel_idx) = lower[search_from..].find(".exe") {
            let abs_end = search_from + rel_idx + 4;
            let next_byte = lower.as_bytes().get(abs_end).copied();
            if next_byte.is_none() || next_byte.is_some_and(|b| b.is_ascii_whitespace() || b == b'"') {
                found_end = Some(abs_end);
                break;
            }
            search_from = abs_end;
        }
        if let Some(end) = found_end {
            trimmed[..end].trim()
        } else {
            trimmed.split_whitespace().next()?.trim()
        }
    };

    if !candidate.to_ascii_lowercase().ends_with(".exe") {
        return None;
    }

    Some(PathBuf::from(candidate))
}

fn is_ignored_player_executable(path: &Path, process_name: &str) -> bool {
    const IGNORED_STEMS: &[&str] = &[
        "rundll32",
        "cmd",
        "powershell",
        "pwsh",
        "conhost",
        "explorer",
        "msiexec",
        "regsvr32",
        "wscript",
        "cscript",
        "mshta",
        "applicationframehost",
        "wwahost",
        "dllhost",
        "svchost",
        "openwith",
        "msedge",
        "chrome",
        "firefox",
        "opera",
        "brave",
        "vivaldi",
        "iexplore",
        "notepad",
        "wordpad",
        "code",
        "zoku",
        "mkvtoolnix",
        "mkvtoolnix-gui",
        "mkvmerge",
        "mkvextract",
        "handbrake",
        "handbrakecli",
        "ffmpeg",
        "ffprobe",
        "aegisub",
        "subtitleedit",
        "mediainfo",
        "losslesscut",
        "avidemux",
        "shotcut",
        "kdenlive",
        "obs64",
        "obs32",
        "audacity",
        "virtualdub",
        "virtualdub2",
        "makemkv",
        "foobar2000",
        "winamp",
        "musicbee",
        "aimp",
        "spotify",
        "itunes",
    ];

    let normalized_stem = normalize_process_name(process_name);
    if normalized_stem.is_empty() || IGNORED_STEMS.contains(&normalized_stem.as_str()) {
        return true;
    }

    let path_lower = path.to_string_lossy().to_ascii_lowercase().replace('/', "\\");
    path_lower.contains("\\windows\\system32\\")
        || path_lower.contains("\\windows\\syswow64\\")
        || path_lower.contains("\\windowsapps\\")
}

fn known_video_player_display_name(process_name: &str) -> Option<&'static str> {
    match normalize_process_name(process_name).as_str() {
        "mpv" => Some("MPV"),
        "mpvnet" => Some("mpv.net"),
        "mpc-hc64" | "mpc-hc" | "mpc-be64" | "mpc-be" => Some("MPC"),
        "vlc" => Some("VLC"),
        "potplayermini64" | "potplayermini" | "potplayer" => Some("PotPlayer"),
        "wmplayer" => Some("Windows Media Player"),
        "smplayer" => Some("SMPlayer"),
        "kmplayer" | "kmplayer64" => Some("KMPlayer"),
        "gom" | "gom64" => Some("GOM Player"),
        "kodi" => Some("Kodi"),
        "zplayer" => Some("Zoom Player"),
        "bsplayer" => Some("BS.Player"),
        "5kplayer" => Some("5KPlayer"),
        "splash" => Some("Splash"),
        "powerdvd" => Some("PowerDVD"),
        "divx player" => Some("DivX Player"),
        "screenbox" => Some("Screenbox"),
        _ => None,
    }
}

fn sanitize_friendly_player_name(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches('"').trim();
    if trimmed.is_empty() || trimmed.starts_with('@') {
        return None;
    }
    let lowered = trimmed.to_ascii_lowercase();
    if matches!(
        lowered.as_str(),
        "otro" | "other" | "video" | "movie" | "media" | "open" | "play"
    ) {
        return None;
    }
    Some(trimmed.to_string())
}

fn fallback_discovered_display_name(executable_path: &Path, key: &str, process_name: &str) -> String {
    if normalize_player_key(key) != "other" {
        return display_name_for_key(key);
    }
    if let Some(known) = known_video_player_display_name(process_name) {
        return known.into();
    }
    executable_path
        .file_stem()
        .map(|value| value.to_string_lossy().trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| process_name.to_string())
}

#[cfg(windows)]
fn process_names_for_player_key(player_key: &str) -> &'static [&'static str] {
    match normalize_player_key(player_key).as_str() {
        "mpv" => &["mpv.exe"],
        "vlc" => &["vlc.exe"],
        "mpc" => &["mpc-hc64.exe", "mpc-hc.exe", "mpc-be64.exe", "mpc-be.exe"],
        "potplayer" => &["PotPlayerMini64.exe", "PotPlayerMini.exe", "PotPlayer.exe"],
        _ => &[],
    }
}

#[cfg(windows)]
fn common_install_candidates(player_key: &str) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    let env_roots = [
        std::env::var_os("PROGRAMFILES"),
        std::env::var_os("PROGRAMFILES(X86)"),
        std::env::var_os("LOCALAPPDATA"),
    ];

    let relative_paths: &[&str] = match normalize_player_key(player_key).as_str() {
        "mpv" => &["mpv\\mpv.exe"],
        "vlc" => &["VideoLAN\\VLC\\vlc.exe", "VLC\\vlc.exe"],
        "mpc" => &[
            "MPC-HC\\mpc-hc64.exe",
            "MPC-HC\\mpc-hc.exe",
            "MPC-BE x64\\mpc-be64.exe",
            "MPC-BE\\mpc-be.exe",
            "MPC-BE\\mpc-be64.exe",
        ],
        "potplayer" => &[
            "DAUM\\PotPlayer\\PotPlayerMini64.exe",
            "DAUM\\PotPlayer\\PotPlayerMini.exe",
            "PotPlayer\\PotPlayerMini64.exe",
            "PotPlayer\\PotPlayerMini.exe",
            "PotPlayer\\PotPlayer.exe",
        ],
        _ => &[],
    };

    for root in env_roots.into_iter().flatten() {
        let root_path = PathBuf::from(root);
        for relative in relative_paths {
            candidates.push(root_path.join(relative));
        }
    }

    candidates
}

#[cfg(windows)]
fn find_executable_in_app_paths(exe_name: &str) -> Option<PathBuf> {
    let hive_candidates = [
        RegKey::predef(HKEY_CURRENT_USER),
        RegKey::predef(HKEY_LOCAL_MACHINE),
    ];

    for hive in hive_candidates {
        let subkey_path = format!(r"Software\Microsoft\Windows\CurrentVersion\App Paths\{exe_name}");
        if let Ok(subkey) = hive.open_subkey(subkey_path) {
            if let Ok(value) = subkey.get_value::<String, _>("") {
                let candidate = PathBuf::from(value.trim_matches('"'));
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }

    None
}

#[cfg(windows)]
fn find_executable_in_path(exe_name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(exe_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

#[cfg(windows)]
fn find_known_player_installation(player_key: &str) -> Option<PlayerExecutableInfo> {
    let normalized_key = normalize_player_key(player_key);
    if normalized_key == "other" {
        return None;
    }

    for exe_name in process_names_for_player_key(&normalized_key) {
        if let Some(path) = find_executable_in_app_paths(exe_name).or_else(|| find_executable_in_path(exe_name)) {
            if let Some(info) = build_player_info(path, Some(&normalized_key)) {
                return Some(info);
            }
        }
    }

    for path in common_install_candidates(&normalized_key) {
        if let Some(info) = build_player_info(path, Some(&normalized_key)) {
            return Some(info);
        }
    }

    None
}

#[cfg(windows)]
fn to_wide_null(value: &str) -> Vec<u16> {
    Path::new(value)
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(windows)]
fn assoc_query_string(association: &str, query: i32) -> Option<String> {
    let association_wide = to_wide_null(association);
    let mut len = 0u32;

    let first = unsafe {
        AssocQueryStringW(
            0,
            query,
            association_wide.as_ptr(),
            std::ptr::null(),
            std::ptr::null_mut(),
            &mut len,
        )
    };

    if first != S_FALSE || len == 0 {
        return None;
    }

    let mut buffer = vec![0u16; len as usize];
    let result = unsafe {
        AssocQueryStringW(
            0,
            query,
            association_wide.as_ptr(),
            std::ptr::null(),
            buffer.as_mut_ptr(),
            &mut len,
        )
    };

    if result != 0 || len == 0 {
        return None;
    }

    let end = buffer.iter().position(|value| *value == 0).unwrap_or(buffer.len());
    let value = String::from_utf16_lossy(&buffer[..end])
        .trim()
        .trim_matches('"')
        .to_string();

    (!value.is_empty()).then_some(value)
}

#[cfg(windows)]
fn detect_default_player_from_associations() -> Option<PlayerExecutableInfo> {
    for extension in DEFAULT_VIDEO_ASSOC_EXTENSIONS {
        let Some(executable) = assoc_query_string(extension, ASSOCSTR_EXECUTABLE) else {
            continue;
        };
        let executable_path = PathBuf::from(executable);
        if !executable_path.is_file() {
            continue;
        }

        let friendly_name = assoc_query_string(extension, ASSOCSTR_FRIENDLYAPPNAME);
        let fallback_key = player_key_from_process_name(
            executable_path
                .file_stem()
                .map(|value| value.to_string_lossy().to_string())
                .unwrap_or_default()
                .as_str(),
        );
        let Some(mut info) = build_player_info(executable_path, Some(&fallback_key)) else {
            continue;
        };
        let resolved_path = PathBuf::from(&info.executable_path);
        if is_ignored_player_executable(&resolved_path, &info.process_name) {
            continue;
        }
        if let Some(known) = known_video_player_display_name(&info.process_name) {
            info.display_name = known.into();
        } else if let Some(name) = friendly_name.as_deref().and_then(sanitize_friendly_player_name) {
            info.display_name = name;
        } else if sanitize_friendly_player_name(&info.display_name).is_none() {
            info.display_name = fallback_discovered_display_name(&resolved_path, &info.key, &info.process_name);
        }
        return Some(info);
    }

    None
}

#[cfg(not(windows))]
fn detect_default_player_from_associations() -> Option<PlayerExecutableInfo> {
    None
}

#[cfg(windows)]
fn is_process_running(process_names: Vec<String>) -> bool {
    let normalized_targets: HashSet<String> = process_names
        .into_iter()
        .map(|name| normalize_process_name(&name))
        .filter(|name| !name.is_empty())
        .collect();

    if normalized_targets.is_empty() {
        return false;
    }

    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot.is_null() || snapshot == INVALID_HANDLE_VALUE {
        return false;
    }

    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;

    if unsafe { Process32FirstW(snapshot, &mut entry) } != 0 {
        loop {
            let name = String::from_utf16_lossy(&entry.szExeFile)
                .trim_matches(char::from(0))
                .to_string();

            if normalized_targets.contains(&normalize_process_name(&name)) {
                unsafe { CloseHandle(snapshot) };
                return true;
            }

            if unsafe { Process32NextW(snapshot, &mut entry) } == 0 {
                break;
            }
        }
    }

    unsafe { CloseHandle(snapshot) };
    false
}

#[cfg(not(windows))]
fn is_process_running(_process_names: Vec<String>) -> bool {
    false
}

pub(crate) fn is_video_file(path: &Path) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())
        .map(|value| VIDEO_EXTENSIONS.iter().any(|extension| extension == &value))
        .unwrap_or(false)
}

fn pick_preferred_process_name(
    locking_process_names: &[String],
    preferred_process_names: &[String],
) -> Option<String> {
    let locking_names = locking_process_names
        .iter()
        .map(|name| normalize_process_name(name))
        .collect::<HashSet<_>>();

    preferred_process_names
        .iter()
        .map(|name| normalize_process_name(name))
        .find(|name| locking_names.contains(name))
}

#[cfg(windows)]
pub(crate) fn get_locking_process_ids(path: &Path) -> Result<Vec<u32>, String> {
    let mut session_handle = 0u32;
    let mut session_key = [0u16; (CCH_RM_SESSION_KEY as usize) + 1];

    let start_result = unsafe { RmStartSession(&mut session_handle, 0, session_key.as_mut_ptr()) };
    if start_result != 0 {
        return Err(format!("Sesion RM fallo: {start_result}"));
    }

    let encoded_path = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let resources = [encoded_path.as_ptr()];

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
        return Err(format!("Registro RM fallo: {register_result}"));
    }

    let mut needed = 0u32;
    let mut count = 0u32;
    let mut reboot_reasons = 0u32;
    let first_result = unsafe {
        RmGetList(
            session_handle,
            &mut needed,
            &mut count,
            std::ptr::null_mut(),
            &mut reboot_reasons,
        )
    };

    let pids = if first_result == ERROR_MORE_DATA || (first_result == 0 && needed > 0) {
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
            return Err(format!("Consulta RM fallo: {second_result}"));
        }

        process_info
            .into_iter()
            .take(count as usize)
            .map(|info| info.Process.dwProcessId)
            .filter(|pid| *pid > 0)
            .collect::<Vec<_>>()
    } else if first_result == 0 {
        Vec::new()
    } else {
        unsafe { RmEndSession(session_handle) };
        return Err(format!("Consulta RM fallo: {first_result}"));
    };

    unsafe { RmEndSession(session_handle) };
    Ok(pids)
}

#[cfg(not(windows))]
pub(crate) fn get_locking_process_ids(_path: &Path) -> Result<Vec<u32>, String> {
    Err("El seguimiento de archivos abiertos no esta disponible en esta plataforma.".into())
}

#[cfg(windows)]
fn get_process_basename(pid: u32) -> Option<String> {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return None;
    }

    let mut buffer = vec![0u16; 32768];
    let mut buffer_len = buffer.len() as u32;
    let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut buffer_len) };
    unsafe { CloseHandle(handle) };

    if ok == 0 || buffer_len == 0 {
        return None;
    }

    let full_path = String::from_utf16_lossy(&buffer[..buffer_len as usize]);
    let basename = PathBuf::from(full_path)
        .file_stem()
        .map(|value| value.to_string_lossy().to_string())?;

    Some(normalize_process_name(&basename))
}

#[cfg(not(windows))]
fn get_process_basename(_pid: u32) -> Option<String> {
    None
}

fn get_locking_process_names(path: &Path) -> Vec<String> {
    match get_locking_process_ids(path) {
        Ok(pids) => pids.into_iter().filter_map(get_process_basename).collect(),
        Err(_) => Vec::new(),
    }
}

#[tauri::command]
pub async fn check_player_status(
    candidate_paths: Vec<String>,
    preferred_process_names: Vec<String>,
    state: State<'_, LibraryState>,
) -> Result<PlayerStatus, String> {
    let root = current_root(&state)?;

    tauri::async_runtime::spawn_blocking(move || {
        let preferred_names = preferred_process_names
            .into_iter()
            .map(|name| normalize_process_name(&name))
            .filter(|name| !name.is_empty())
            .collect::<Vec<_>>();

        let is_running = is_process_running(preferred_names.clone());
        if !is_running {
            return Ok(PlayerStatus {
                is_running: false,
                active_file: None,
            });
        }

        for candidate_path in candidate_paths {
            let canonical_path = match ensure_within_root(&root, Path::new(&candidate_path)) {
                Ok(path) => path,
                Err(_) => continue,
            };

            if !canonical_path.is_file() || !is_video_file(&canonical_path) {
                continue;
            }

            let locking_names = get_locking_process_names(&canonical_path);
            if let Some(process_name) = pick_preferred_process_name(&locking_names, &preferred_names)
            {
                return Ok(PlayerStatus {
                    is_running: true,
                    active_file: Some(LockedMediaFileResult {
                        path: canonical_path.to_string_lossy().to_string(),
                        process_name,
                    }),
                });
            }
        }

        Ok(PlayerStatus {
            is_running: true,
            active_file: None,
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(windows)]
fn read_command_exe_from_subkey(subkey: &RegKey) -> Option<PathBuf> {
    let cmd_key = subkey.open_subkey("shell\\open\\command").ok()?;
    let raw: String = cmd_key.get_value("").ok()?;
    extract_exe_path_from_command(&raw)
}

#[cfg(windows)]
fn push_discovered_player(
    results: &mut Vec<PlayerExecutableInfo>,
    seen_paths: &mut HashSet<String>,
    seen_processes: &mut HashSet<String>,
    seen_keys: &mut HashSet<String>,
    mut info: PlayerExecutableInfo,
    preferred_name: Option<&str>,
) {
    let path = PathBuf::from(&info.executable_path);
    if is_ignored_player_executable(&path, &info.process_name) {
        return;
    }

    let path_key = info.executable_path.to_ascii_lowercase();
    let proc_key = normalize_process_name(&info.process_name);
    if seen_paths.contains(&path_key) || seen_processes.contains(&proc_key) {
        return;
    }

    if (info.key == "mpv" || info.key == "mpc") && seen_keys.contains(&info.key) {
        return;
    }

    if let Some(name) = preferred_name.and_then(sanitize_friendly_player_name) {
        info.display_name = name;
    } else if info.key == "other" && sanitize_friendly_player_name(&info.display_name).is_none() {
        info.display_name = fallback_discovered_display_name(&path, &info.key, &info.process_name);
    }

    seen_paths.insert(path_key);
    seen_processes.insert(proc_key);
    if info.key != "other" {
        seen_keys.insert(info.key.clone());
    }
    results.push(info);
}

#[cfg(windows)]
fn collect_installed_players() -> Vec<PlayerExecutableInfo> {
    let mut results = Vec::new();
    let mut seen_paths = HashSet::new();
    let mut seen_processes = HashSet::new();
    let mut seen_keys = HashSet::new();

    for key in ["mpv", "mpc"] {
        if let Some(info) = find_known_player_installation(key) {
            push_discovered_player(&mut results, &mut seen_paths, &mut seen_processes, &mut seen_keys, info, None);
        }
    }

    if let Some(default_info) = detect_default_player_from_associations() {
        let preferred = default_info.display_name.clone();
        push_discovered_player(
            &mut results,
            &mut seen_paths,
            &mut seen_processes,
            &mut seen_keys,
            default_info,
            Some(&preferred),
        );
    }

    for key in ["vlc", "potplayer"] {
        if let Some(info) = find_known_player_installation(key) {
            push_discovered_player(&mut results, &mut seen_paths, &mut seen_processes, &mut seen_keys, info, None);
        }
    }

    for root in [std::env::var_os("PROGRAMFILES"), std::env::var_os("PROGRAMFILES(X86)"), std::env::var_os("LOCALAPPDATA")]
        .into_iter()
        .flatten()
    {
        let root_path = PathBuf::from(root);
        let extra_candidates: &[(&str, &str)] = &[
            ("Windows Media Player\\wmplayer.exe", "Windows Media Player"),
            ("mpv.net\\mpvnet.exe", "mpv.net"),
            ("Programs\\mpv.net\\mpvnet.exe", "mpv.net"),
            ("SMPlayer\\smplayer.exe", "SMPlayer"),
            ("KMPlayer\\KMPlayer64.exe", "KMPlayer"),
            ("KMPlayer\\KMPlayer.exe", "KMPlayer"),
            ("GOM\\GOMPlayer\\GOM64.exe", "GOM Player"),
            ("GOM\\GOMPlayer\\GOM.exe", "GOM Player"),
            ("Kodi\\kodi.exe", "Kodi"),
        ];
        for (rel, label) in extra_candidates {
            let candidate = root_path.join(rel);
            if let Some(info) = build_player_info(candidate, None) {
                push_discovered_player(
                    &mut results,
                    &mut seen_paths,
                    &mut seen_processes,
                    &mut seen_keys,
                    info,
                    Some(label),
                );
            }
        }
    }

    let mut discovered_extras: Vec<(PlayerExecutableInfo, Option<String>)> = Vec::new();

    for exe_name in ["mpvnet.exe", "smplayer.exe", "kodi.exe"] {
        if let Some(path) = find_executable_in_app_paths(exe_name).or_else(|| find_executable_in_path(exe_name)) {
            if let Some(info) = build_player_info(path, None) {
                let label = known_video_player_display_name(&info.process_name).map(str::to_string);
                discovered_extras.push((info, label));
            }
        }
    }

    for hive in [RegKey::predef(HKEY_LOCAL_MACHINE), RegKey::predef(HKEY_CURRENT_USER)] {
        if let Ok(media_clients) = hive.open_subkey(r"SOFTWARE\Clients\Media") {
            for subkey_name in media_clients.enum_keys().flatten() {
                if let Ok(client_key) = media_clients.open_subkey(&subkey_name) {
                    if let Ok(file_assocs) = client_key.open_subkey(r"Capabilities\FileAssociations") {
                        let supports_video = DEFAULT_VIDEO_ASSOC_EXTENSIONS
                            .iter()
                            .any(|ext| file_assocs.get_value::<String, _>(ext).is_ok());
                        if !supports_video {
                            continue;
                        }
                    }
                    if let Some(exe_path) = read_command_exe_from_subkey(&client_key) {
                        if let Some(info) = build_player_info(exe_path, None) {
                            let label = known_video_player_display_name(&info.process_name)
                                .map(str::to_string)
                                .or_else(|| sanitize_friendly_player_name(&subkey_name));
                            discovered_extras.push((info, label));
                        }
                    }
                }
            }
        }
    }

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let hkcr = RegKey::predef(HKEY_CLASSES_ROOT);
    let mut visited_progids = HashSet::new();

    for ext in DEFAULT_VIDEO_ASSOC_EXTENSIONS {
        let progid_sources = [
            hkcu.open_subkey(format!(r"Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\{ext}\OpenWithProgids")).ok(),
            hkcr.open_subkey(format!(r"{ext}\OpenWithProgids")).ok(),
        ];
        for source in progid_sources.into_iter().flatten() {
            for (prog_id, _) in source.enum_values().flatten() {
                if prog_id.is_empty() || !visited_progids.insert(prog_id.clone()) {
                    continue;
                }
                if let Ok(prog_key) = hkcr.open_subkey(&prog_id) {
                    if let Some(exe_path) = read_command_exe_from_subkey(&prog_key) {
                        if let Some(info) = build_player_info(exe_path, None) {
                            if let Some(known_label) = known_video_player_display_name(&info.process_name) {
                                discovered_extras.push((info, Some(known_label.to_string())));
                            }
                        }
                    }
                }
            }
        }

        if let Ok(open_with_list) = hkcu.open_subkey(format!(r"Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\{ext}\OpenWithList")) {
            for (val_name, _) in open_with_list.enum_values().flatten() {
                if val_name.eq_ignore_ascii_case("MRUList") {
                    continue;
                }
                if let Ok(exe_name) = open_with_list.get_value::<String, _>(&val_name) {
                    let exe_trimmed = exe_name.trim();
                    if exe_trimmed.is_empty() {
                        continue;
                    }
                    let app_subkey = hkcr.open_subkey(format!(r"Applications\{exe_trimmed}")).ok();
                    let exe_path = find_executable_in_app_paths(exe_trimmed)
                        .or_else(|| app_subkey.as_ref().and_then(read_command_exe_from_subkey));
                    if let Some(path) = exe_path {
                        if let Some(info) = build_player_info(path, None) {
                            if let Some(known_label) = known_video_player_display_name(&info.process_name) {
                                discovered_extras.push((info, Some(known_label.to_string())));
                            }
                        }
                    }
                }
            }
        }
    }

    discovered_extras.sort_by(|a, b| {
        let name_a = a.1.as_deref().unwrap_or(&a.0.display_name).to_ascii_lowercase();
        let name_b = b.1.as_deref().unwrap_or(&b.0.display_name).to_ascii_lowercase();
        name_a.cmp(&name_b)
    });

    for (info, label) in discovered_extras {
        push_discovered_player(
            &mut results,
            &mut seen_paths,
            &mut seen_processes,
            &mut seen_keys,
            info,
            label.as_deref(),
        );
    }

    results
}

#[cfg(windows)]
#[tauri::command]
pub async fn detect_installed_players() -> Result<Vec<PlayerExecutableInfo>, String> {
    tauri::async_runtime::spawn_blocking(collect_installed_players)
        .await
        .map_err(|error| error.to_string())
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn detect_installed_players() -> Result<Vec<PlayerExecutableInfo>, String> {
    Ok(Vec::new())
}

#[cfg(windows)]
#[tauri::command]
pub async fn detect_default_video_player() -> Result<Option<PlayerExecutableInfo>, String> {
    tauri::async_runtime::spawn_blocking(detect_default_player_from_associations)
        .await
        .map_err(|error| error.to_string())
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn detect_default_video_player() -> Result<Option<PlayerExecutableInfo>, String> {
    Ok(None)
}

#[cfg(windows)]
#[tauri::command]
pub async fn detect_known_player(player_key: String) -> Result<Option<PlayerExecutableInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || find_known_player_installation(&player_key))
        .await
        .map_err(|error| error.to_string())
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn detect_known_player(_player_key: String) -> Result<Option<PlayerExecutableInfo>, String> {
    Ok(None)
}

#[tauri::command]
pub async fn launch_configured_player(
    app: tauri::AppHandle,
    executable_path: String,
    media_path: String,
) -> Result<crate::player_tracking::PlayerLaunchResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;

        let state = app.state::<LibraryState>();
        let tracking = app.state::<crate::player_tracking::PlayerTrackingState>();
        let root = current_root(&state)?;
        let media_target = ensure_within_root(&root, Path::new(&media_path))?;
        if !media_target.is_file() || !is_video_file(&media_target) {
            return Err("Solo se pueden reproducir archivos de video dentro de la biblioteca.".into());
        }

        let executable_target = fs::canonicalize(Path::new(&executable_path))
            .map_err(|_| "No se pudo resolver el ejecutable configurado.".to_string())?;

        if !executable_target.is_file() {
            return Err(
                "La ruta configurada del reproductor no apunta a un archivo valido.".into(),
            );
        }

        if executable_target
            .extension()
            .and_then(|value| value.to_str())
            .map(|value| value.eq_ignore_ascii_case("exe"))
            != Some(true)
        {
            return Err("El reproductor configurado debe ser un ejecutable .exe.".into());
        }

        let mut command = Command::new(&executable_target);
        let (tracking_id, pipe) = crate::player_tracking::launch_identity(&executable_target);

        #[cfg(windows)]
        {
            if let Some(pipe) = pipe.as_ref() {
                command.arg(format!("--input-ipc-server={pipe}"));
            }
        }

        let child = command
            .arg(&media_target)
            .spawn()
            .map_err(|error| format!("No se pudo iniciar el reproductor configurado: {error}"))?;

        Ok(crate::player_tracking::register_launch(
            &tracking,
            tracking_id,
            executable_target,
            media_target,
            root,
            &child,
            pipe,
        ))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(windows)]
fn close_fallback_process_gracefully(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{WaitForSingleObject, PROCESS_SYNCHRONIZE};

    let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_TERMINATE, 0, pid) };
    if handle.is_null() {
        let probe = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if probe.is_null() {
            return true;
        }
        unsafe { CloseHandle(probe) };
        return false;
    }

    let closed = (|| {
        if unsafe { WaitForSingleObject(handle, 0) } == WAIT_OBJECT_0 {
            return true;
        }
        if crate::player_tracking::post_wm_close_to_pid(pid)
            && unsafe { WaitForSingleObject(handle, 1500) } != WAIT_TIMEOUT
        {
            return true;
        }
        if unsafe { TerminateProcess(handle, 0) } != 0 {
            return true;
        }
        (unsafe { WaitForSingleObject(handle, 0) }) == WAIT_OBJECT_0
    })();

    unsafe { CloseHandle(handle) };
    closed
}

#[cfg(not(windows))]
fn close_fallback_process_gracefully(_pid: u32) -> bool {
    false
}

#[tauri::command]
pub async fn close_configured_player(
    process_id: u32,
    media_path: String,
    preferred_process_names: Vec<String>,
    state: State<'_, LibraryState>,
    tracking: State<'_, crate::player_tracking::PlayerTrackingState>,
) -> Result<(), String> {
    let root = current_root(&state)?;
    let media_target = ensure_within_root(&root, Path::new(&media_path))?;
    if !media_target.is_file() || !is_video_file(&media_target) {
        return Err("El archivo activo ya no pertenece a la biblioteca.".into());
    }

    if let Some(terminated) = crate::player_tracking::close_verified_process(&tracking, process_id, &media_target).await {
        return if terminated { Ok(()) } else { Err("No se pudo cerrar el proceso verificado del reproductor.".into()) };
    }

    let preferred_names = preferred_process_names
        .into_iter()
        .map(|name| normalize_process_name(&name))
        .filter(|name| !name.is_empty())
        .collect::<HashSet<_>>();
    if preferred_names.is_empty() {
        return Err("No hay un reproductor configurado para cerrar.".into());
    }

    let mut candidate_pids = get_locking_process_ids(&media_target)?;
    candidate_pids.sort_unstable();
    candidate_pids.dedup();

    let target_pids = candidate_pids
        .into_iter()
        .filter(|pid| {
            get_process_basename(*pid)
                .map(|name| preferred_names.contains(&name))
                .unwrap_or(false)
        })
        .collect::<Vec<_>>();

    if target_pids.is_empty() {
        return Err("No se encontró el proceso del reproductor activo.".into());
    }

    let target_pid = if process_id > 0 {
        if target_pids.contains(&process_id) { process_id }
        else { return Err("El proceso seleccionado ya no tiene abierto el archivo activo.".into()); }
    } else if target_pids.len() == 1 { target_pids[0] }
        else { return Err("Hay varias instancias del reproductor; no se pudo identificar la activa.".into()); };
    let closed = tokio::task::spawn_blocking(move || close_fallback_process_gracefully(target_pid))
        .await
        .map_err(|error| format!("No se pudo cerrar el reproductor activo: {error}"))?;
    if !closed {
        return Err("No se pudo cerrar el reproductor activo.".into());
    }

    Ok(())
}

#[cfg(test)]
fn validate_telemetry_endpoint_url(raw_url: &str) -> Result<reqwest::Url, String> {
    let parsed = reqwest::Url::parse(raw_url).map_err(|e| format!("URL invalida: {}", e))?;

    if parsed.scheme() != "http" {
        return Err("Solo se permite protocolo http para interfaces locales".into());
    }

    let host = parsed.host_str().unwrap_or("");
    let is_local = host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]";
    if !is_local {
        return Err("Solo se permiten peticiones a localhost / 127.0.0.1".into());
    }

    let port = parsed.port().unwrap_or(0);
    if port == 0 {
        return Err("Puerto no especificado o invalido".into());
    }

    Ok(parsed)
}

#[cfg(test)]
pub fn parse_mpv_expand_text_response<I, S>(lines: I, request_id: u64) -> Option<MpvStatusResult>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    for line in lines {
        let text = line.as_ref().trim();
        if text.is_empty() {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(text) {
            if val.get("request_id").and_then(|r| r.as_u64()) == Some(request_id) {
                let response = val.get("data").and_then(|d| d.as_str());
                let fields = response.map(|value| value.splitn(4, '\u{1f}').collect::<Vec<_>>());
                let parsed = fields.as_ref().and_then(|fields| {
                    if fields.len() != 4 { return None; }
                    let position = fields[0].parse::<f64>().ok()?;
                    let duration = fields[1].parse::<f64>().ok()?;
                    let paused = match fields[2] { "yes" => true, "no" => false, _ => return None };
                    let filepath = fields[3].trim();
                    if !position.is_finite() || position < 0.0 ||
                        !duration.is_finite() || duration <= 0.0 || filepath.is_empty() {
                        return None;
                    }
                    Some((position, duration, paused, filepath.to_string()))
                });
                return Some(match parsed {
                    Some((position, duration, paused, filepath)) => MpvStatusResult {
                        is_live: true,
                        sample_status: "valid".to_string(),
                        player: "mpv".to_string(),
                        position_ms: (position * 1000.0).round() as u64,
                        duration_ms: (duration * 1000.0).round() as u64,
                        state: if paused { "Paused" } else { "Playing" }.to_string(),
                        filepath: Some(filepath),
                    },
                    None => MpvStatusResult {
                        is_live: true,
                        sample_status: "ambiguous".to_string(),
                        player: "mpv".to_string(),
                        position_ms: 0,
                        duration_ms: 0,
                        state: "Unknown".to_string(),
                        filepath: None,
                    },
                });
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::{
        is_video_file, normalize_player_key, normalize_process_name, pick_preferred_process_name,
        player_key_from_process_name,
    };
    use std::path::Path;

    #[test]
    fn normalize_process_name_strips_extension_and_case() {
        assert_eq!(normalize_process_name("VLC.EXE"), "vlc");
        assert_eq!(normalize_process_name(" mpv "), "mpv");
    }

    #[test]
    fn pick_preferred_process_name_respects_preference_order() {
        let locking = vec!["potplayermini64".to_string(), "vlc".to_string()];
        let preferred = vec!["vlc".to_string(), "potplayermini64".to_string()];

        assert_eq!(
            pick_preferred_process_name(&locking, &preferred),
            Some("vlc".to_string())
        );
    }

    #[test]
    fn is_video_file_accepts_supported_extensions() {
        assert!(is_video_file(Path::new("episode.mkv")));
        assert!(!is_video_file(Path::new("episode.part")));
    }

    #[test]
    fn mpc_family_maps_to_single_player_key() {
        assert_eq!(player_key_from_process_name("mpc-hc64"), "mpc");
        assert_eq!(player_key_from_process_name("mpc-be"), "mpc");
        assert_eq!(normalize_player_key("mpc-hc"), "mpc");
    }

    #[test]
    fn validate_telemetry_endpoint_url_accepts_local_endpoints() {
        use super::validate_telemetry_endpoint_url;

        assert!(validate_telemetry_endpoint_url("http://localhost:13579/variables.html").is_ok());
        assert!(validate_telemetry_endpoint_url("http://127.0.0.1:8080/requests/status.json").is_ok());
        assert!(validate_telemetry_endpoint_url("http://[::1]:13579/variables.html").is_ok());

        assert!(validate_telemetry_endpoint_url("https://localhost:13579/variables.html").is_err());
        assert!(validate_telemetry_endpoint_url("http://192.168.1.100:13579/variables.html").is_err());
        assert!(validate_telemetry_endpoint_url("http://google.com/test").is_err());
        assert!(validate_telemetry_endpoint_url("not a url").is_err());
    }

    #[test]
    fn is_mpv_executable_detects_mpv_binary() {
        use super::is_mpv_executable;
        assert!(is_mpv_executable(Path::new("C:/tools/mpv.exe")));
        assert!(is_mpv_executable(Path::new("mpv")));
        assert!(!is_mpv_executable(Path::new("C:/tools/vlc.exe")));
        assert!(!is_mpv_executable(Path::new("mpc-hc64.exe")));
    }

    #[test]
    fn parse_mpv_expand_text_uses_one_matching_response_and_validates_fields() {
        use super::parse_mpv_expand_text_response;
        let separator = '\u{1f}';
        let payload = format!("123.45{separator}1420{separator}no{separator}C:\\Anime\\Ep01.mkv");
        let sample_lines = vec![
            r#"{"event":"playback-restart"}"#.to_string(),
            serde_json::json!({"data": payload.clone(), "request_id": 41, "error":"success"}).to_string(),
            serde_json::json!({"data": payload, "request_id": 42, "error":"success"}).to_string(),
        ];
        let result = parse_mpv_expand_text_response(&sample_lines, 42).unwrap();
        assert_eq!(result.sample_status, "valid");
        assert_eq!(result.position_ms, 123450);
        assert_eq!(result.duration_ms, 1420000);
        assert_eq!(result.state, "Playing");
        assert_eq!(result.filepath, Some("C:\\Anime\\Ep01.mkv".to_string()));
    }

    #[test]
    fn parse_mpv_expand_text_returns_ambiguous_for_invalid_sample() {
        use super::parse_mpv_expand_text_response;
        let response = r#"{"data":"NaN\u001f0\u001fperhaps\u001f","request_id":42,"error":"success"}"#;
        let result = parse_mpv_expand_text_response([response], 42).unwrap();
        assert!(result.is_live);
        assert_eq!(result.sample_status, "ambiguous");
        assert_eq!(result.filepath, None);
    }

    #[test]
    fn parse_mpv_expand_text_rejects_each_invalid_field_and_accepts_paused() {
        use super::parse_mpv_expand_text_response;
        let separator = '\u{1f}';
        for payload in [
            format!("-1{separator}10{separator}no{separator}C:\\ep.mkv"),
            format!("1{separator}0{separator}no{separator}C:\\ep.mkv"),
            format!("NaN{separator}10{separator}no{separator}C:\\ep.mkv"),
            format!("1{separator}Infinity{separator}no{separator}C:\\ep.mkv"),
            format!("1{separator}10{separator}no{separator}"),
            format!("1{separator}10{separator}maybe{separator}C:\\ep.mkv"),
        ] {
            let response = serde_json::json!({"data": payload, "request_id": 42, "error":"success"}).to_string();
            assert_eq!(parse_mpv_expand_text_response([response], 42).unwrap().sample_status, "ambiguous");
        }

        let paused = format!("1{separator}10{separator}yes{separator}C:\\ep.mkv");
        let response = serde_json::json!({"data": paused, "request_id": 42, "error":"success"}).to_string();
        assert_eq!(parse_mpv_expand_text_response([response], 42).unwrap().state, "Paused");
    }

    #[test]
    fn extract_exe_path_from_command_handles_quoted_unquoted_and_env_vars() {
        use super::extract_exe_path_from_command;

        assert_eq!(
            extract_exe_path_from_command(r#""C:\Program Files\VideoLAN\VLC\vlc.exe" --started-from-file "%1""#),
            Some(Path::new(r"C:\Program Files\VideoLAN\VLC\vlc.exe").to_path_buf())
        );
        assert_eq!(
            extract_exe_path_from_command(r"C:\Program Files\Windows Media Player\wmplayer.exe /prefetch:6 %L"),
            Some(Path::new(r"C:\Program Files\Windows Media Player\wmplayer.exe").to_path_buf())
        );
        assert_eq!(extract_exe_path_from_command(r"C:\tools\not_an_exe.bat %1"), None);
    }

    #[test]
    fn ignored_executables_and_friendly_names_filter_noise() {
        use super::{is_ignored_player_executable, known_video_player_display_name, sanitize_friendly_player_name};

        assert!(is_ignored_player_executable(Path::new(r"C:\Windows\System32\rundll32.exe"), "rundll32"));
        assert!(is_ignored_player_executable(Path::new(r"C:\Program Files\Google\Chrome\chrome.exe"), "chrome"));
        assert!(is_ignored_player_executable(Path::new(r"C:\Program Files\WindowsApps\App\Video.exe"), "video"));
        assert!(is_ignored_player_executable(Path::new(r"C:\Program Files\MKVToolNix\mkvtoolnix-gui.exe"), "mkvtoolnix-gui"));
        assert!(is_ignored_player_executable(Path::new(r"C:\Program Files\HandBrake\HandBrake.exe"), "handbrake"));
        assert!(!is_ignored_player_executable(Path::new(r"C:\Program Files\DAUM\PotPlayer\PotPlayerMini64.exe"), "potplayermini64"));

        assert_eq!(known_video_player_display_name("mkvtoolnix-gui"), None);
        assert_eq!(known_video_player_display_name("mpvnet"), Some("mpv.net"));
        assert_eq!(known_video_player_display_name("smplayer"), Some("SMPlayer"));
        assert_eq!(known_video_player_display_name("wmplayer"), Some("Windows Media Player"));

        assert_eq!(sanitize_friendly_player_name("@%SystemRoot%\\System32\\unregmp2.exe,-9920"), None);
        assert_eq!(sanitize_friendly_player_name("Otro"), None);
        assert_eq!(sanitize_friendly_player_name("  VLC media player  "), Some("VLC media player".into()));
    }
}
