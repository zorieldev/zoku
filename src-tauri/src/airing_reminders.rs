use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::watch;

const MAX_LATE_WINDOW_MS: u64 = 15 * 60 * 1000;
const MAX_SLEEP_SLICE_MS: u64 = 60_000;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiringReminderItem {
    pub anime_id: String,
    pub title: String,
    pub body: String,
    pub episode: u32,
    pub airing_at_ms: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiringReminderFiredPayload {
    pub anime_id: String,
    pub episode: u32,
    pub aired_at_ms: u64,
}

pub struct AiringRemindersState {
    tx: watch::Sender<Vec<AiringReminderItem>>,
    rx: Mutex<Option<watch::Receiver<Vec<AiringReminderItem>>>>,
    notified: Arc<Mutex<HashMap<String, u32>>>,
    started: AtomicBool,
}

impl AiringRemindersState {
    pub fn new() -> Self {
        let (tx, rx) = watch::channel(Vec::new());
        Self {
            tx,
            rx: Mutex::new(Some(rx)),
            notified: Arc::new(Mutex::new(HashMap::new())),
            started: AtomicBool::new(false),
        }
    }

    fn ensure_worker_started(&self, app: &AppHandle) {
        if self.started.swap(true, Ordering::SeqCst) {
            return;
        }
        let Some(mut rx) = self.rx.lock().ok().and_then(|mut guard| guard.take()) else {
            return;
        };
        let notified = Arc::clone(&self.notified);
        let app = app.clone();

        tauri::async_runtime::spawn(async move {
            loop {
                let items = rx.borrow_and_update().clone();
                let now_ms = current_unix_ms();
                let (due, next_wait_ms) = {
                    let guard = notified.lock().ok();
                    let empty = HashMap::new();
                    let map = guard.as_deref().unwrap_or(&empty);
                    partition_reminders(&items, map, now_ms, MAX_LATE_WINDOW_MS)
                };

                for item in due {
                    let already_notified = notified
                        .lock()
                        .ok()
                        .and_then(|guard| guard.get(&item.anime_id).copied())
                        .unwrap_or(0);
                    if already_notified >= item.episode {
                        continue;
                    }

                    match app
                        .notification()
                        .builder()
                        .title(&item.title)
                        .body(&item.body)
                        .show()
                    {
                        Ok(()) => {
                            if let Ok(mut guard) = notified.lock() {
                                guard.insert(item.anime_id.clone(), item.episode);
                            }
                            let _ = app.emit(
                                "airing-reminder-fired",
                                AiringReminderFiredPayload {
                                    anime_id: item.anime_id,
                                    episode: item.episode,
                                    aired_at_ms: item.airing_at_ms,
                                },
                            );
                        }
                        Err(err) => {
                            eprintln!(
                                "[airing_reminders] notification failed for {}: {err}",
                                item.anime_id
                            );
                        }
                    }
                }

                match next_wait_ms {
                    Some(wait_ms) => {
                        let sleep_ms = wait_ms.clamp(250, MAX_SLEEP_SLICE_MS);
                        tokio::select! {
                            _ = tokio::time::sleep(Duration::from_millis(sleep_ms)) => {}
                            changed = rx.changed() => {
                                if changed.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                    None => {
                        if rx.changed().await.is_err() {
                            break;
                        }
                    }
                }
            }
        });
    }
}

fn current_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn partition_reminders(
    items: &[AiringReminderItem],
    notified: &HashMap<String, u32>,
    now_ms: u64,
    max_late_window_ms: u64,
) -> (Vec<AiringReminderItem>, Option<u64>) {
    let mut due = Vec::new();
    let mut next_wait_ms: Option<u64> = None;

    for item in items {
        if item.anime_id.is_empty() || item.episode == 0 || item.airing_at_ms == 0 {
            continue;
        }
        let already_notified = notified.get(&item.anime_id).copied().unwrap_or(0);
        if already_notified >= item.episode {
            continue;
        }

        if item.airing_at_ms <= now_ms {
            if now_ms - item.airing_at_ms <= max_late_window_ms {
                due.push(item.clone());
            }
        } else {
            let delta = item.airing_at_ms - now_ms;
            next_wait_ms = Some(match next_wait_ms {
                Some(current) => current.min(delta),
                None => delta,
            });
        }
    }

    (due, next_wait_ms)
}

fn sanitize_reminders(reminders: Vec<AiringReminderItem>) -> Vec<AiringReminderItem> {
    let mut deduped: HashMap<String, AiringReminderItem> = HashMap::new();
    for item in reminders {
        let anime_id = item.anime_id.trim().to_string();
        let title = item.title.trim().to_string();
        let body = item.body.trim().to_string();
        if anime_id.is_empty() || title.is_empty() || item.episode == 0 || item.airing_at_ms == 0 {
            continue;
        }
        let candidate = AiringReminderItem {
            anime_id: anime_id.clone(),
            title,
            body,
            episode: item.episode,
            airing_at_ms: item.airing_at_ms,
        };
        match deduped.get(&anime_id) {
            Some(existing) if existing.episode >= candidate.episode => {}
            _ => {
                deduped.insert(anime_id, candidate);
            }
        }
    }
    deduped.into_values().collect()
}

#[tauri::command]
pub fn sync_airing_reminders(
    app: AppHandle,
    state: State<'_, AiringRemindersState>,
    reminders: Vec<AiringReminderItem>,
) -> Result<(), String> {
    let sanitized = sanitize_reminders(reminders);
    state.tx.send_replace(sanitized);
    state.ensure_worker_started(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{partition_reminders, AiringReminderItem, MAX_LATE_WINDOW_MS};
    use std::collections::HashMap;

    fn make_item(id: &str, ep: u32, airing_at_ms: u64) -> AiringReminderItem {
        AiringReminderItem {
            anime_id: id.into(),
            title: format!("Anime {id}"),
            body: format!("Episode {ep}"),
            episode: ep,
            airing_at_ms,
        }
    }

    #[test]
    fn partitions_due_stale_deduped_and_future_reminders() {
        let now = 1_000_000_000;
        let items = vec![
            make_item("due", 4, now - 10_000),
            make_item("stale", 2, now - MAX_LATE_WINDOW_MS - 1),
            make_item("dedup", 5, now - 1_000),
            make_item("future_near", 6, now + 45_000),
            make_item("future_far", 7, now + 120_000),
        ];
        let mut notified = HashMap::new();
        notified.insert("dedup".into(), 5);

        let (due, next_wait) = partition_reminders(&items, &notified, now, MAX_LATE_WINDOW_MS);
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].anime_id, "due");
        assert_eq!(next_wait, Some(45_000));
    }

    #[test]
    fn empty_list_returns_no_due_and_none_wait() {
        let (due, next_wait) = partition_reminders(&[], &HashMap::new(), 1_000_000, MAX_LATE_WINDOW_MS);
        assert!(due.is_empty());
        assert_eq!(next_wait, None);
    }
}
