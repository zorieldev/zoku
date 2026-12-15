mod airing_reminders;
mod app_store;
mod atomic_file;
mod autostart;
mod backup;
mod discord_rpc;
mod playback;
mod player_tracking;
mod recent_activity;
mod release_check;
mod secure_fs;
mod settings_exit;
mod torrent;
mod tray;
mod xml_export;

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager, WindowEvent,
};
use tauri_plugin_opener::OpenerExt;

#[derive(Default)]
struct AppRuntimeState {
    is_quitting: AtomicBool,
    has_shown_once: AtomicBool,
}

fn restore_main_window<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        let first_show = !app
            .state::<AppRuntimeState>()
            .has_shown_once
            .swap(true, Ordering::SeqCst);
        let _ = window.show();
        if first_show {
            let _ = window.maximize();
        } else {
            let _ = window.unminimize();
        }
        let _ = window.set_focus();
        tray::schedule_taskbar_overlay_sync(app);
    }
}

#[tauri::command]
fn set_tray_language(app: tauri::AppHandle, language: String) -> Result<(), String> {
    let menu = tray::build_tray_menu(&app, &language).map_err(|error| error.to_string())?;
    if let Some(tray) = app.tray_by_id("main-tray") {
        tray.set_menu(Some(menu))
            .map_err(|error| error.to_string())?;
    }
    tray::refresh_tray_tooltip(&app, &language).map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(target_os = "windows")]
fn trim_working_set_windows() {
    std::thread::spawn(|| {
        use std::collections::HashSet;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        };
        use windows_sys::Win32::System::Threading::{
            GetCurrentProcess, GetCurrentProcessId, OpenProcess, SetProcessWorkingSetSize,
            PROCESS_SET_QUOTA,
        };

        const INVALID_HANDLE: windows_sys::Win32::Foundation::HANDLE = !0 as *mut _;

        unsafe {
            // 1. Recortar memoria física del proceso anfitrión de Rust (zoku.exe)
            SetProcessWorkingSetSize(GetCurrentProcess(), usize::MAX, usize::MAX);

            let current_pid = GetCurrentProcessId();
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot.is_null() || snapshot == INVALID_HANDLE {
                return;
            }

            let mut entry: PROCESSENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;

            let mut process_tree: Vec<(u32, u32)> = Vec::new();

            if Process32FirstW(snapshot, &mut entry) != 0 {
                loop {
                    process_tree.push((entry.th32ProcessID, entry.th32ParentProcessID));
                    if Process32NextW(snapshot, &mut entry) == 0 {
                        break;
                    }
                }
            }
            CloseHandle(snapshot);

            // 2. Localizar recursivamente los subprocesos hijos y nietos (WebView2 Manager, Renderer, GPU, etc.)
            let mut target_pids = HashSet::new();
            target_pids.insert(current_pid);

            let mut changed = true;
            while changed {
                changed = false;
                for &(pid, parent_pid) in &process_tree {
                    if target_pids.contains(&parent_pid) && !target_pids.contains(&pid) {
                        target_pids.insert(pid);
                        changed = true;
                    }
                }
            }

            // 3. Recortar la memoria de todos los subprocesos hijos de WebView2
            for pid in target_pids {
                if pid != current_pid && pid != 0 {
                    let handle = OpenProcess(PROCESS_SET_QUOTA, 0, pid);
                    if !handle.is_null() && handle != INVALID_HANDLE {
                        SetProcessWorkingSetSize(handle, usize::MAX, usize::MAX);
                        CloseHandle(handle);
                    }
                }
            }
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let client = reqwest::Client::builder()
        .build()
        .expect("Failed to build reqwest client");

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if !autostart::is_minimized_arg(argv.iter().skip(1)) {
                restore_main_window(app);
            }
        }))
        .manage(client)
        .manage(secure_fs::LibraryState::new())
        .manage(player_tracking::PlayerTrackingState::default())
        .manage(recent_activity::RecentActivityState::new())
        .manage(AppRuntimeState::default())
        .manage(settings_exit::ExitGuard::default())
        .manage(app_store::AppStoreState::default())
        .manage(backup::BackupState::default())
        .manage(airing_reminders::AiringRemindersState::new())
        .manage(discord_rpc::DiscordRpcState::new())
        .manage(tray::TrayBadgeState::default())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            if let Err(error) = settings_exit::preload_store(app.handle()) {
                eprintln!("Settings store unavailable: {error}");
            }
            let initial_lang = app_store::ui_language(app.handle());
            let menu = tray::build_tray_menu(app.handle(), &initial_lang)?;

            let mut tray = TrayIconBuilder::with_id("main-tray")
                .menu(&menu)
                .tooltip("Zoku")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "tray_open" => restore_main_window(app),
                    "tray_open_folder" => {
                        let library_state = app.state::<secure_fs::LibraryState>();
                        if let Ok(root) = secure_fs::current_root(&library_state) {
                            let _ = app.opener().open_path(root.to_string_lossy(), None::<&str>);
                        }
                    }
                    "tray_quit" => {
                        settings_exit::request_exit(app);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event: TrayIconEvent| match event {
                    TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    }
                    | TrayIconEvent::DoubleClick {
                        button: MouseButton::Left,
                        ..
                    } => restore_main_window(tray.app_handle()),
                    _ => {}
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                app.state::<tray::TrayBadgeState>().init_from_icon(&icon);
                tray = tray.icon(icon);
            }

            tray.build(app)?;

            if autostart::launched_minimized() {
                tray::mark_taskbar_overlay_dirty(app.handle());
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(8)).await;
                    if !handle
                        .state::<AppRuntimeState>()
                        .has_shown_once
                        .load(Ordering::SeqCst)
                    {
                        #[cfg(target_os = "windows")]
                        trim_working_set_windows();
                    }
                });
            } else {
                app.state::<AppRuntimeState>()
                    .has_shown_once
                    .store(true, Ordering::SeqCst);
                // Maximizar la ventana principal programáticamente para evitar bugs con los bordes
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.maximize();
                    let _ = window.set_focus();
                }
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }

            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    if !window.state::<AppRuntimeState>().is_quitting.load(Ordering::SeqCst) {
                        api.prevent_close();
                        if settings_exit::should_exit_on_close(window.app_handle()) {
                            settings_exit::request_exit(window.app_handle());
                            return;
                        }
                        tray::mark_taskbar_overlay_dirty(window.app_handle());
                        let _ = window.hide();
                        let _ = window.minimize();
                        #[cfg(target_os = "windows")]
                        trim_working_set_windows();
                    }
                }
                WindowEvent::Focused(true) => {
                    tray::sync_taskbar_overlay_if_dirty(window.app_handle());
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            settings_exit::prepare_settings_store,
            app_store::persist_app_store,
            app_store::load_rating_drafts,
            app_store::persist_rating_drafts,
            app_store::load_seasonal_cache,
            app_store::persist_seasonal_cache,
            app_store::clear_seasonal_cache,
            settings_exit::set_exit_guard_ready,
            settings_exit::resolve_exit_request,
            set_tray_language,
            tray::set_tray_unread_count,
            playback::check_player_status,
            playback::detect_default_video_player,
            playback::detect_known_player,
            playback::detect_installed_players,
            playback::launch_configured_player,
            playback::close_configured_player,
            player_tracking::start_player_tracking,
            player_tracking::update_player_tracking,
            player_tracking::replace_mpv_file,
            player_tracking::get_player_tracking_snapshot,
            player_tracking::stop_player_tracking,
            secure_fs::ensure_library_scope,
            secure_fs::scan_library_entries,
            secure_fs::secure_delete_path,
            secure_fs::open_library_folder,
            airing_reminders::sync_airing_reminders,
            recent_activity::load_recent_activity,
            recent_activity::commit_recent_activity,
            torrent::fetch_nyaa,
            torrent::query_anilist,
            xml_export::export_mal_xml,
            release_check::check_latest_release,
            autostart::get_autostart_status,
            autostart::set_autostart_config,
            discord_rpc::sync_discord_rpc,
            backup::list_backups,
            backup::create_backup,
            backup::run_scheduled_backup_if_due,
            backup::export_backup_file,
            backup::inspect_local_backup,
            backup::pick_and_inspect_backup_file,
            backup::restore_backup,
            backup::delete_local_backup,
            backup::open_backups_folder,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
