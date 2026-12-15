use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::{restore_main_window, AppRuntimeState};

#[derive(Default)]
pub(crate) struct ExitGuard {
    state: Mutex<ExitGuardState>,
}

#[derive(Default)]
struct ExitGuardState {
    armed: bool,
    pending: Option<u64>,
    next_id: u64,
}

impl ExitGuardState {
    fn arm(&mut self) -> Option<u64> {
        self.armed = true;
        self.pending
    }

    fn request(&mut self) -> Result<Option<u64>, &'static str> {
        if !self.armed {
            return Ok(None);
        }
        if let Some(request_id) = self.pending {
            return Ok(Some(request_id));
        }
        self.next_id = self
            .next_id
            .checked_add(1)
            .ok_or("Exit request ID exhausted")?;
        self.pending = Some(self.next_id);
        Ok(self.pending)
    }

    fn consume(&mut self, request_id: u64) -> bool {
        if self.pending != Some(request_id) {
            return false;
        }
        self.pending = None;
        true
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExitRequested {
    request_id: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExitGuardReady {
    pending_request_id: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ExitDecision {
    Exit,
    Cancel,
}

pub(crate) fn preload_store<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    crate::app_store::load_store(app).map(|_| ())
}

#[cfg(test)]
fn validate_store_bytes(bytes: &[u8]) -> Result<(), String> {
    crate::app_store::validate_store_bytes(bytes)
}

#[tauri::command]
pub(crate) async fn prepare_settings_store(
    app: AppHandle,
) -> Result<serde_json::Map<String, Value>, String> {
    tauri::async_runtime::spawn_blocking(move || crate::app_store::load_store(&app))
        .await
        .map_err(|error| error.to_string())?
}

pub(crate) fn exits_on_close(settings: Option<&Value>) -> bool {
    settings
        .and_then(|value| value.get("closeBehavior"))
        .and_then(Value::as_str)
        == Some("exit")
}

pub(crate) fn should_exit_on_close<R: Runtime>(app: &AppHandle<R>) -> bool {
    crate::app_store::exit_on_close(app)
}

pub(crate) fn request_exit<R: Runtime>(app: &AppHandle<R>) {
    let runtime = app.state::<AppRuntimeState>();
    if runtime
        .is_quitting
        .load(std::sync::atomic::Ordering::SeqCst)
    {
        return;
    }
    let guard = app.state::<ExitGuard>();
    let request_id = match guard.state.lock() {
        Ok(mut state) => state.request(),
        Err(_) => Err("Exit guard lock unavailable"),
    };
    match request_id {
        Ok(None) => {
            runtime
                .is_quitting
                .store(true, std::sync::atomic::Ordering::SeqCst);
            crate::discord_rpc::clear_on_exit(app);
            app.exit(0);
        }
        Ok(Some(request_id)) => {
            restore_main_window(app);
            if let Err(error) = app.emit("app-exit-requested", ExitRequested { request_id }) {
                // Conservar el ID pendiente para que otro montaje o intento de cierre pueda recuperarlo.
                eprintln!("Could not deliver exit request: {error}");
            }
        }
        Err(error) => eprintln!("Could not request exit: {error}"),
    }
}

#[tauri::command]
pub(crate) fn set_exit_guard_ready(
    guard: tauri::State<'_, ExitGuard>,
) -> Result<ExitGuardReady, String> {
    let mut state = guard
        .state
        .lock()
        .map_err(|_| "Exit guard lock unavailable".to_string())?;
    Ok(ExitGuardReady {
        pending_request_id: state.arm(),
    })
}

#[tauri::command]
pub(crate) fn resolve_exit_request(
    app: AppHandle,
    guard: tauri::State<'_, ExitGuard>,
    request_id: u64,
    decision: ExitDecision,
) -> Result<(), String> {
    {
        let mut state = guard
            .state
            .lock()
            .map_err(|_| "Exit guard lock unavailable".to_string())?;
        if !state.consume(request_id) {
            return Ok(());
        }
        if matches!(decision, ExitDecision::Exit) {
            app.state::<AppRuntimeState>()
                .is_quitting
                .store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }
    if matches!(decision, ExitDecision::Exit) {
        crate::discord_rpc::clear_on_exit(&app);
        app.exit(0);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_explicit_exit_closes_the_application() {
        assert!(exits_on_close(Some(&json!({"closeBehavior": "exit"}))));
        for settings in [
            None,
            Some(json!(null)),
            Some(json!({})),
            Some(json!({"closeBehavior": "tray"})),
            Some(json!({"closeBehavior": true})),
            Some(json!({"closeBehavior": "EXIT"})),
        ] {
            assert!(!exits_on_close(settings.as_ref()));
        }
    }

    #[test]
    fn unarmed_guard_allows_exit_without_creating_a_request() {
        let mut state = ExitGuardState::default();
        assert_eq!(state.request(), Ok(None));
        assert_eq!(state.pending, None);
    }

    #[test]
    fn repeated_requests_coalesce_and_remount_recovers_pending_id() {
        let mut state = ExitGuardState::default();
        assert_eq!(state.arm(), None);
        assert_eq!(state.request(), Ok(Some(1)));
        assert_eq!(state.request(), Ok(Some(1)));
        assert_eq!(state.arm(), Some(1));
        assert!(state.armed);
    }

    #[test]
    fn resolution_consumes_only_the_current_id_once() {
        let mut state = ExitGuardState::default();
        state.arm();
        assert_eq!(state.request(), Ok(Some(1)));
        assert!(!state.consume(0));
        assert_eq!(state.pending, Some(1));
        assert!(state.consume(1));
        assert!(!state.consume(1));
        assert_eq!(state.request(), Ok(Some(2)));
        assert!(!state.consume(1));
        assert_eq!(state.pending, Some(2));
    }

    #[test]
    fn bridge_payloads_use_camel_case() {
        assert_eq!(
            serde_json::to_value(ExitRequested { request_id: 3 }).unwrap(),
            json!({"requestId": 3})
        );
        assert_eq!(
            serde_json::to_value(ExitGuardReady {
                pending_request_id: Some(3)
            })
            .unwrap(),
            json!({"pendingRequestId": 3})
        );
        assert!(matches!(
            serde_json::from_value::<ExitDecision>(json!("cancel")).unwrap(),
            ExitDecision::Cancel
        ));
        assert!(serde_json::from_value::<ExitDecision>(json!("allow")).is_err());
    }

    #[test]
    fn validates_the_store_object_before_loading() {
        assert!(validate_store_bytes(br#"{}"#).is_ok());
        assert!(
            validate_store_bytes(br#"{"settings":{"closeBehavior":"tray"},"library":[]}"#).is_ok()
        );
        for bytes in [b"".as_slice(), b"null", b"[]", b"{\"settings\":", b"false"] {
            assert!(validate_store_bytes(bytes).is_err());
        }
    }
}
