use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Mutex,
    },
    time::Duration,
};

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, Runtime, State};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::watch,
};

pub(crate) const DEFAULT_CLIENT_ID: &str = "1580038301136724130";
pub(crate) const DEFAULT_LARGE_IMAGE_KEY: &str = "zoku_logo";
const MAX_FIELD_BYTES: usize = 128;
const MAX_IMAGE_URL_BYTES: usize = 256;
const MAX_FRAME_BYTES: usize = 1024 * 1024;
const PIPE_IO_TIMEOUT: Duration = Duration::from_secs(2);
const SHUTDOWN_CLEAR_TIMEOUT: Duration = Duration::from_millis(150);
const SHUTDOWN_WAIT_TIMEOUT: Duration = Duration::from_millis(250);
const RETRY_BACKOFF_SECS: &[u64] = &[5, 10, 15, 30];

const OP_HANDSHAKE: u32 = 0;
const OP_FRAME: u32 = 1;
const OP_CLOSE: u32 = 2;
const OP_PING: u32 = 3;
const OP_PONG: u32 = 4;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscordRpcActivityInput {
    pub details: String,
    pub state: String,
    pub large_image_url: Option<String>,
    pub large_text: Option<String>,
    pub small_text: Option<String>,
    pub start_timestamp_sec: Option<i64>,
    pub end_timestamp_sec: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscordRpcSyncPayload {
    pub enabled: bool,
    pub activity: Option<DiscordRpcActivityInput>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct WorkerDesired {
    enabled: bool,
    activity: Option<DiscordRpcActivityInput>,
    shutting_down: bool,
}

pub struct DiscordRpcState {
    tx: watch::Sender<WorkerDesired>,
    rx: Mutex<Option<watch::Receiver<WorkerDesired>>>,
    started: AtomicBool,
    shutdown_ack: Mutex<Option<mpsc::SyncSender<()>>>,
}

impl DiscordRpcState {
    pub fn new() -> Self {
        let (tx, rx) = watch::channel(WorkerDesired::default());
        Self {
            tx,
            rx: Mutex::new(Some(rx)),
            started: AtomicBool::new(false),
            shutdown_ack: Mutex::new(None),
        }
    }

    fn ensure_worker_started(&self, app: &AppHandle) {
        if self.started.swap(true, Ordering::SeqCst) {
            return;
        }
        let Some(rx) = self.rx.lock().ok().and_then(|mut guard| guard.take()) else {
            return;
        };
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            run_worker(app, rx).await;
        });
    }
}

impl Default for DiscordRpcState {
    fn default() -> Self {
        Self::new()
    }
}

fn is_valid_client_id(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 32
        && trimmed.bytes().all(|byte| byte.is_ascii_digit())
}

pub(crate) fn resolve_client_id() -> String {
    if let Ok(runtime_id) = std::env::var("ZOKU_DISCORD_CLIENT_ID") {
        let trimmed = runtime_id.trim();
        if is_valid_client_id(trimmed) {
            return trimmed.to_string();
        }
    }
    if let Some(compile_id) = option_env!("ZOKU_DISCORD_CLIENT_ID") {
        let trimmed = compile_id.trim();
        if is_valid_client_id(trimmed) {
            return trimmed.to_string();
        }
    }
    DEFAULT_CLIENT_ID.to_string()
}

pub(crate) fn truncate_utf8_bytes(input: &str, max_bytes: usize) -> String {
    let trimmed = input.trim();
    if trimmed.len() <= max_bytes {
        return trimmed.to_string();
    }
    if max_bytes == 0 {
        return String::new();
    }
    const ELLIPSIS: &str = "…";
    if max_bytes <= ELLIPSIS.len() {
        let mut end = max_bytes;
        while end > 0 && !trimmed.is_char_boundary(end) {
            end -= 1;
        }
        return trimmed[..end].to_string();
    }
    let target = max_bytes - ELLIPSIS.len();
    let mut end = target;
    while end > 0 && !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}{ELLIPSIS}", trimmed[..end].trim_end())
}

pub(crate) fn sanitize_rpc_text(input: &str) -> Option<String> {
    let cleaned = input
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>();
    let truncated = truncate_utf8_bytes(&cleaned, MAX_FIELD_BYTES);
    if truncated.is_empty() {
        return None;
    }
    if truncated.chars().count() < 2 {
        return Some(format!("{truncated} "));
    }
    Some(truncated)
}

pub(crate) fn sanitize_large_image(url: Option<&str>) -> String {
    let Some(raw) = url.map(str::trim).filter(|value| !value.is_empty()) else {
        return DEFAULT_LARGE_IMAGE_KEY.to_string();
    };
    let is_valid = raw.starts_with("https://")
        && raw.len() <= MAX_IMAGE_URL_BYTES
        && !raw.chars().any(|ch| ch.is_whitespace() || ch.is_control());
    if is_valid {
        raw.to_string()
    } else {
        DEFAULT_LARGE_IMAGE_KEY.to_string()
    }
}

pub(crate) fn build_set_activity_payload(
    pid: u32,
    activity: Option<&DiscordRpcActivityInput>,
    nonce: u64,
) -> Value {
    let Some(input) = activity else {
        return json!({
            "cmd": "SET_ACTIVITY",
            "args": {
                "pid": pid,
                "activity": Value::Null
            },
            "nonce": format!("zoku-{nonce}")
        });
    };

    let mut activity_obj = serde_json::Map::new();
    // ActivityType::Watching = 3 ("Watching Zoku")
    activity_obj.insert("type".to_string(), json!(3));

    if let Some(details) = sanitize_rpc_text(&input.details) {
        activity_obj.insert("details".to_string(), json!(details));
        // StatusDisplayType::Details = 2 shows the anime title instead of "Zoku" in the member list
        activity_obj.insert("status_display_type".to_string(), json!(2));
    }
    if let Some(state) = sanitize_rpc_text(&input.state) {
        activity_obj.insert("state".to_string(), json!(state));
    }

    let mut assets = serde_json::Map::new();
    let large_image = sanitize_large_image(input.large_image_url.as_deref());
    let uses_cover = large_image != DEFAULT_LARGE_IMAGE_KEY;
    assets.insert("large_image".to_string(), json!(large_image));
    if let Some(large_text) = input.large_text.as_deref().and_then(sanitize_rpc_text) {
        assets.insert("large_text".to_string(), json!(large_text));
    }
    if uses_cover {
        assets.insert("small_image".to_string(), json!(DEFAULT_LARGE_IMAGE_KEY));
        let small_text = input
            .small_text
            .as_deref()
            .and_then(sanitize_rpc_text)
            .unwrap_or_else(|| "Zoku".to_string());
        assets.insert("small_text".to_string(), json!(small_text));
    } else if let Some(small_text) = input.small_text.as_deref().and_then(sanitize_rpc_text) {
        assets.insert("small_text".to_string(), json!(small_text));
    }
    activity_obj.insert("assets".to_string(), Value::Object(assets));

    if let Some(start) = input.start_timestamp_sec.filter(|&ts| ts > 0) {
        let mut timestamps = serde_json::Map::new();
        timestamps.insert("start".to_string(), json!(start));
        if let Some(end) = input.end_timestamp_sec.filter(|&end| end > start) {
            timestamps.insert("end".to_string(), json!(end));
        }
        activity_obj.insert("timestamps".to_string(), Value::Object(timestamps));
    }

    json!({
        "cmd": "SET_ACTIVITY",
        "args": {
            "pid": pid,
            "activity": Value::Object(activity_obj)
        },
        "nonce": format!("zoku-{nonce}")
    })
}

pub(crate) fn encode_frame(opcode: u32, payload: &Value) -> Result<Vec<u8>, String> {
    let json_bytes = serde_json::to_vec(payload).map_err(|error| error.to_string())?;
    if json_bytes.len() > MAX_FRAME_BYTES {
        return Err("Discord RPC payload exceeds maximum frame size".to_string());
    }
    let len = json_bytes.len() as u32;
    let mut frame = Vec::with_capacity(8 + json_bytes.len());
    frame.extend_from_slice(&opcode.to_le_bytes());
    frame.extend_from_slice(&len.to_le_bytes());
    frame.extend_from_slice(&json_bytes);
    Ok(frame)
}

#[derive(Default)]
struct FrameReader {
    buf: Vec<u8>,
}

impl FrameReader {
    fn try_decode(&mut self) -> Result<Option<(u32, Value)>, String> {
        if self.buf.len() < 8 {
            return Ok(None);
        }
        let opcode = u32::from_le_bytes([self.buf[0], self.buf[1], self.buf[2], self.buf[3]]);
        let len = u32::from_le_bytes([self.buf[4], self.buf[5], self.buf[6], self.buf[7]]) as usize;
        if len > MAX_FRAME_BYTES {
            return Err("Discord RPC incoming frame exceeds limit".to_string());
        }
        let total = 8 + len;
        if self.buf.len() < total {
            return Ok(None);
        }
        let body: Value = serde_json::from_slice(&self.buf[8..total])
            .unwrap_or_else(|_| json!({}));
        self.buf.drain(..total);
        Ok(Some((opcode, body)))
    }

    // Cancel-safe: read_buf retains partial bytes inside self.buf across tokio::select! branches.
    async fn read_next<R: AsyncRead + Unpin>(
        &mut self,
        reader: &mut R,
    ) -> Result<(u32, Value), String> {
        loop {
            if let Some(frame) = self.try_decode()? {
                return Ok(frame);
            }
            let bytes_read = reader
                .read_buf(&mut self.buf)
                .await
                .map_err(|error| format!("Discord IPC read failed: {error}"))?;
            if bytes_read == 0 {
                return Err("Discord IPC connection closed".to_string());
            }
        }
    }
}

async fn write_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    opcode: u32,
    payload: &Value,
) -> Result<(), String> {
    let bytes = encode_frame(opcode, payload)?;
    tokio::time::timeout(PIPE_IO_TIMEOUT, writer.write_all(&bytes))
        .await
        .map_err(|_| "Discord IPC write timed out".to_string())?
        .map_err(|error| format!("Discord IPC write failed: {error}"))?;
    Ok(())
}

fn next_nonce() -> u64 {
    static NONCE: AtomicU64 = AtomicU64::new(1);
    NONCE.fetch_add(1, Ordering::Relaxed)
}

#[cfg(windows)]
struct RpcConnection {
    pipe: tokio::net::windows::named_pipe::NamedPipeClient,
    reader: FrameReader,
}

#[cfg(windows)]
impl RpcConnection {
    async fn connect_pipe(index: u8, client_id: &str) -> Result<Self, String> {
        use tokio::net::windows::named_pipe::ClientOptions;

        let pipe_path = format!(r"\\.\pipe\discord-ipc-{index}");
        let pipe = ClientOptions::new()
            .open(&pipe_path)
            .map_err(|error| error.to_string())?;
        let mut conn = Self {
            pipe,
            reader: FrameReader::default(),
        };
        let handshake = json!({
            "v": 1,
            "client_id": client_id
        });
        write_frame(&mut conn.pipe, OP_HANDSHAKE, &handshake).await?;
        let (opcode, body) = tokio::time::timeout(
            PIPE_IO_TIMEOUT,
            conn.reader.read_next(&mut conn.pipe),
        )
        .await
        .map_err(|_| "Discord IPC handshake timed out".to_string())??;

        if opcode == OP_CLOSE || body.get("evt").and_then(Value::as_str) == Some("ERROR") {
            return Err("Discord rejected IPC handshake".to_string());
        }
        if opcode == OP_FRAME {
            return Ok(conn);
        }
        Err("Discord returned unexpected handshake opcode".to_string())
    }

    async fn connect(client_id: &str) -> Result<Self, String> {
        let mut last_error = "Discord IPC pipe not found".to_string();
        for index in 0..10 {
            match Self::connect_pipe(index, client_id).await {
                Ok(conn) => return Ok(conn),
                Err(error) => {
                    last_error = error;
                }
            }
        }
        Err(last_error)
    }

    async fn send_activity(
        &mut self,
        activity: Option<&DiscordRpcActivityInput>,
    ) -> Result<(), String> {
        let payload = build_set_activity_payload(std::process::id(), activity, next_nonce());
        write_frame(&mut self.pipe, OP_FRAME, &payload).await?;

        for _ in 0..8 {
            let (opcode, body) = tokio::time::timeout(
                PIPE_IO_TIMEOUT,
                self.reader.read_next(&mut self.pipe),
            )
            .await
            .map_err(|_| "Discord IPC reply timed out".to_string())??;

            match opcode {
                OP_PING => {
                    write_frame(&mut self.pipe, OP_PONG, &body).await?;
                }
                OP_CLOSE => return Err("Discord closed IPC connection".to_string()),
                OP_FRAME => {
                    if body.get("evt").and_then(Value::as_str) == Some("ERROR") {
                        return Err("Discord returned RPC error".to_string());
                    }
                    return Ok(());
                }
                _ => {}
            }
        }
        Ok(())
    }

    async fn clear_best_effort(&mut self, timeout: Duration) {
        let payload = build_set_activity_payload(std::process::id(), None, next_nonce());
        if let Ok(bytes) = encode_frame(OP_FRAME, &payload) {
            let _ = tokio::time::timeout(timeout, self.pipe.write_all(&bytes)).await;
        }
    }

    async fn pump_incoming(&mut self) -> Result<(), String> {
        let (opcode, body) = self.reader.read_next(&mut self.pipe).await?;
        match opcode {
            OP_PING => write_frame(&mut self.pipe, OP_PONG, &body).await,
            OP_CLOSE => Err("Discord closed IPC connection".to_string()),
            _ => Ok(()),
        }
    }
}

#[cfg(windows)]
async fn wait_retry_backoff(
    rx: &mut watch::Receiver<WorkerDesired>,
    retry_idx: &mut usize,
) -> bool {
    let wait_secs = RETRY_BACKOFF_SECS
        .get(*retry_idx)
        .copied()
        .unwrap_or(*RETRY_BACKOFF_SECS.last().unwrap_or(&30));
    if *retry_idx + 1 < RETRY_BACKOFF_SECS.len() {
        *retry_idx += 1;
    }
    tokio::select! {
        _ = tokio::time::sleep(Duration::from_secs(wait_secs)) => true,
        changed = rx.changed() => changed.is_ok(),
    }
}

#[cfg(windows)]
async fn run_worker(app: AppHandle, mut rx: watch::Receiver<WorkerDesired>) {
    let client_id = resolve_client_id();
    let mut conn: Option<RpcConnection> = None;
    let mut last_sent: Option<DiscordRpcActivityInput> = None;
    let mut retry_idx: usize = 0;

    loop {
        let desired = rx.borrow_and_update().clone();
        if desired.shutting_down {
            if let Some(mut active) = conn.take() {
                active.clear_best_effort(SHUTDOWN_CLEAR_TIMEOUT).await;
            }
            if let Some(ack) = app
                .state::<DiscordRpcState>()
                .shutdown_ack
                .lock()
                .ok()
                .and_then(|mut guard| guard.take())
            {
                let _ = ack.send(());
            }
            break;
        }

        let target_activity = if desired.enabled {
            desired.activity
        } else {
            None
        };

        if target_activity.is_none() {
            if let Some(mut active) = conn.take() {
                let _ = tokio::time::timeout(PIPE_IO_TIMEOUT, active.send_activity(None)).await;
            }
            last_sent = None;
            retry_idx = 0;
            if rx.changed().await.is_err() {
                break;
            }
            continue;
        }

        let Some(ref activity) = target_activity else {
            continue;
        };

        if conn.is_none() {
            match RpcConnection::connect(&client_id).await {
                Ok(new_conn) => {
                    conn = Some(new_conn);
                    last_sent = None;
                }
                Err(_) => {
                    if !wait_retry_backoff(&mut rx, &mut retry_idx).await {
                        break;
                    }
                    continue;
                }
            }
        }

        if last_sent.as_ref() != Some(activity) {
            if let Some(active) = conn.as_mut() {
                match active.send_activity(Some(activity)).await {
                    Ok(()) => {
                        last_sent = Some(activity.clone());
                        retry_idx = 0;
                    }
                    Err(_) => {
                        conn = None;
                        last_sent = None;
                        if !wait_retry_backoff(&mut rx, &mut retry_idx).await {
                            break;
                        }
                        continue;
                    }
                }
            }
        }

        if let Some(active) = conn.as_mut() {
            tokio::select! {
                changed = rx.changed() => {
                    if changed.is_err() {
                        break;
                    }
                }
                incoming = active.pump_incoming() => {
                    if incoming.is_err() {
                        conn = None;
                        last_sent = None;
                        if !wait_retry_backoff(&mut rx, &mut retry_idx).await {
                            break;
                        }
                    }
                }
            }
        }
    }
}

#[cfg(not(windows))]
async fn run_worker(app: AppHandle, mut rx: watch::Receiver<WorkerDesired>) {
    loop {
        let desired = rx.borrow_and_update().clone();
        if desired.shutting_down {
            if let Some(ack) = app
                .state::<DiscordRpcState>()
                .shutdown_ack
                .lock()
                .ok()
                .and_then(|mut guard| guard.take())
            {
                let _ = ack.send(());
            }
            break;
        }
        if rx.changed().await.is_err() {
            break;
        }
    }
}

#[tauri::command]
pub fn sync_discord_rpc(
    app: AppHandle,
    state: State<'_, DiscordRpcState>,
    payload: DiscordRpcSyncPayload,
) -> Result<(), String> {
    if payload.enabled && payload.activity.is_some() {
        state.ensure_worker_started(&app);
    }
    let next = WorkerDesired {
        enabled: payload.enabled,
        activity: if payload.enabled { payload.activity } else { None },
        shutting_down: false,
    };
    if *state.tx.borrow() != next {
        let _ = state.tx.send(next);
    }
    Ok(())
}

pub(crate) fn clear_on_exit<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<DiscordRpcState>();
    if !state.started.load(Ordering::SeqCst) {
        return;
    }
    let (ack_tx, ack_rx) = mpsc::sync_channel(1);
    if let Ok(mut guard) = state.shutdown_ack.lock() {
        *guard = Some(ack_tx);
    }
    let _ = state.tx.send(WorkerDesired {
        enabled: false,
        activity: None,
        shutting_down: true,
    });
    let _ = ack_rx.recv_timeout(SHUTDOWN_WAIT_TIMEOUT);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncates_utf8_cleanly_within_byte_budget() {
        assert_eq!(truncate_utf8_bytes("  Frieren  ", 128), "Frieren");

        let japanese = "葬送のフリーレン".repeat(10);
        let out = truncate_utf8_bytes(&japanese, 32);
        assert!(out.len() <= 32);
        assert!(out.ends_with('…'));

        assert_eq!(sanitize_rpc_text("A"), Some("A ".to_string()));
        assert_eq!(sanitize_rpc_text("   \n "), None);
    }

    #[test]
    fn validates_large_image_https_url_or_falls_back() {
        assert_eq!(
            sanitize_large_image(Some("https://s4.anilist.co/file/cover.jpg")),
            "https://s4.anilist.co/file/cover.jpg"
        );
        assert_eq!(
            sanitize_large_image(Some("http://insecure.example/cover.jpg")),
            DEFAULT_LARGE_IMAGE_KEY
        );
        assert_eq!(
            sanitize_large_image(Some("https://bad url/cover.jpg")),
            DEFAULT_LARGE_IMAGE_KEY
        );
        assert_eq!(sanitize_large_image(None), DEFAULT_LARGE_IMAGE_KEY);
    }

    #[test]
    fn builds_watching_payload_and_respects_pause_and_clear() {
        let playing = DiscordRpcActivityInput {
            details: "Sousou no Frieren".into(),
            state: "Episodio 14 de 28".into(),
            large_image_url: Some("https://s4.anilist.co/cover.jpg".into()),
            large_text: Some("Sousou no Frieren".into()),
            small_text: None,
            start_timestamp_sec: Some(1_700_000_000),
            end_timestamp_sec: Some(1_700_001_440),
        };
        let payload = build_set_activity_payload(42, Some(&playing), 7);
        assert_eq!(payload["cmd"], "SET_ACTIVITY");
        assert_eq!(payload["args"]["pid"], 42);
        assert_eq!(payload["args"]["activity"]["type"], 3);
        assert_eq!(payload["args"]["activity"]["status_display_type"], 2);
        assert_eq!(payload["args"]["activity"]["details"], "Sousou no Frieren");
        assert_eq!(payload["args"]["activity"]["state"], "Episodio 14 de 28");
        assert_eq!(
            payload["args"]["activity"]["assets"]["large_image"],
            "https://s4.anilist.co/cover.jpg"
        );
        assert_eq!(
            payload["args"]["activity"]["assets"]["small_image"],
            DEFAULT_LARGE_IMAGE_KEY
        );
        assert_eq!(payload["args"]["activity"]["assets"]["small_text"], "Zoku");
        assert_eq!(payload["args"]["activity"]["timestamps"]["start"], 1_700_000_000);
        assert_eq!(payload["args"]["activity"]["timestamps"]["end"], 1_700_001_440);

        let fallback_only = DiscordRpcActivityInput {
            large_image_url: None,
            ..playing.clone()
        };
        let fallback_payload = build_set_activity_payload(42, Some(&fallback_only), 7);
        assert_eq!(
            fallback_payload["args"]["activity"]["assets"]["large_image"],
            DEFAULT_LARGE_IMAGE_KEY
        );
        assert!(fallback_payload["args"]["activity"]["assets"]
            .get("small_image")
            .is_none());

        let paused = DiscordRpcActivityInput {
            start_timestamp_sec: None,
            end_timestamp_sec: None,
            ..playing
        };
        let paused_payload = build_set_activity_payload(42, Some(&paused), 8);
        assert!(paused_payload["args"]["activity"].get("timestamps").is_none());

        let cleared = build_set_activity_payload(42, None, 9);
        assert_eq!(cleared["args"]["activity"], Value::Null);
    }

    #[tokio::test]
    async fn encodes_and_decodes_ipc_frames_over_duplex() {
        let (mut writer, mut reader_stream) = tokio::io::duplex(4096);
        let payload = json!({ "v": 1, "client_id": DEFAULT_CLIENT_ID });
        let bytes = encode_frame(OP_HANDSHAKE, &payload).unwrap();
        writer.write_all(&bytes[..5]).await.unwrap();
        writer.write_all(&bytes[5..]).await.unwrap();
        drop(writer);

        let mut reader = FrameReader::default();
        let (opcode, decoded) = reader.read_next(&mut reader_stream).await.unwrap();
        assert_eq!(opcode, OP_HANDSHAKE);
        assert_eq!(decoded["client_id"], DEFAULT_CLIENT_ID);
    }
}
