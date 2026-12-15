use std::{collections::HashMap, sync::Arc, time::Duration};

use serde_json::{json, Value};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};

use super::{now_ms, trace, Sample, SessionEnd, Worker};

const MAX_MESSAGE_BYTES: usize = 128 * 1024;
const SNAPSHOT_TEMPLATE: &str = "${=time-pos}\u{1f}${=duration}\u{1f}${=pause}\u{1f}${=speed}\u{1f}${=seeking}\u{1f}${=paused-for-cache}\u{1f}${=eof-reached}\u{1f}${=path}";

// Una conexión breve dedicada a comandos deja intacto el flujo de observación.
pub(super) async fn replace_file<S: AsyncBufRead + AsyncWrite + Unpin>(
    stream: &mut S,
    path: &str,
) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(&json!({
        "command": ["loadfile", path, "replace"], "request_id": 1
    }))
    .map_err(|_| "MPV command encoding failed")?;
    bytes.push(b'\n');
    stream
        .write_all(&bytes)
        .await
        .map_err(|_| "MPV command write failed")?;
    let mut buffer = Vec::new();
    // Pueden intercalarse eventos con la respuesta del comando.
    for _ in 0..128 {
        let value = read_frame(stream, &mut buffer)
            .await?
            .ok_or("MPV command connection closed")?;
        if value.get("request_id").and_then(Value::as_u64) == Some(1) {
            return if value.get("error").and_then(Value::as_str) == Some("success") {
                Ok(())
            } else {
                Err("MPV rejected the file change".into())
            };
        }
    }
    Err("MPV command response unavailable".into())
}

pub(super) async fn quit_player<S: AsyncBufRead + AsyncWrite + Unpin>(
    stream: &mut S,
) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(&json!({
        "command": ["quit"], "request_id": 1
    }))
    .map_err(|_| "MPV command encoding failed")?;
    bytes.push(b'\n');
    stream
        .write_all(&bytes)
        .await
        .map_err(|_| "MPV command write failed")?;
    let _ = stream.flush().await;
    let mut buffer = Vec::new();
    for _ in 0..128 {
        match read_frame(stream, &mut buffer).await {
            Ok(Some(value)) => {
                if value.get("request_id").and_then(Value::as_u64) == Some(1) {
                    return if value.get("error").and_then(Value::as_str) == Some("success") {
                        Ok(())
                    } else {
                        Err("MPV rejected the quit command".into())
                    };
                }
            }
            Ok(None) => return Ok(()),
            Err(error)
                if error == "MPV read failed" || error == "MPV incomplete message" =>
            {
                return Ok(());
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

pub(super) async fn read_frame<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    buffer: &mut Vec<u8>,
) -> Result<Option<Value>, String> {
    loop {
        let bytes = reader.fill_buf().await.map_err(|_| "MPV read failed")?;
        if bytes.is_empty() {
            return if buffer.is_empty() {
                Ok(None)
            } else {
                Err("MPV incomplete message".into())
            };
        }
        let newline = bytes.iter().position(|byte| *byte == b'\n');
        let count = newline.map(|index| index + 1).unwrap_or(bytes.len());
        if buffer.len() + count > MAX_MESSAGE_BYTES {
            return Err("MPV message too large".into());
        }
        buffer.extend_from_slice(&bytes[..count]);
        reader.consume(count);
        if newline.is_some() {
            let frame = std::mem::take(buffer);
            return serde_json::from_slice(&frame)
                .map(Some)
                .map_err(|_| "MPV invalid JSON message".into());
        }
    }
}

fn number(value: &str) -> Option<f64> {
    value
        .parse::<f64>()
        .ok()
        .filter(|value| value.is_finite() && *value >= 0.0)
}

pub(super) fn parse_snapshot(value: &Value, at: u64) -> Option<Sample> {
    if value.get("error").and_then(Value::as_str) != Some("success") {
        return None;
    }
    let fields = value
        .get("data")?
        .as_str()?
        .splitn(8, '\u{1f}')
        .collect::<Vec<_>>();
    if fields.len() != 8 {
        return None;
    }
    let state = if fields[4] == "yes" || fields[5] == "yes" {
        "Loading"
    } else if fields[6] == "yes" {
        "Ended"
    } else {
        match fields[2] {
            "yes" => "Paused",
            "no" => "Playing",
            _ => "Unknown",
        }
    };
    let path = fields[7];
    Some(Sample {
        filepath: (!path.is_empty() && path != "(unavailable)" && path != "N/A")
            .then(|| path.to_string()),
        state: state.into(),
        position: number(fields[0]).map(|value| value * 1000.0),
        duration: number(fields[1])
            .filter(|value| *value > 0.0)
            .map(|value| value * 1000.0),
        rate: number(fields[3]).filter(|value| *value > 0.0),
        estimated_rate: false,
        at,
    })
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum RequestKind {
    Snapshot,
    Heartbeat,
    Subscription,
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Pending {
    pub kind: RequestKind,
    revision: u64,
    generation: u64,
    sent_at: u64,
}

#[derive(Default)]
pub(super) struct Requests {
    next: u64,
    pending: HashMap<u64, Pending>,
}

impl Requests {
    pub fn insert(
        &mut self,
        kind: RequestKind,
        revision: u64,
        generation: u64,
        at: u64,
    ) -> Result<u64, String> {
        if self.pending.len() >= 32 {
            return Err("MPV request queue full".into());
        }
        self.next += 1;
        self.pending.insert(
            self.next,
            Pending {
                kind,
                revision,
                generation,
                sent_at: at,
            },
        );
        Ok(self.next)
    }

    pub fn resolve(&mut self, value: &Value, revision: u64, generation: u64) -> Option<Pending> {
        let id = value.get("request_id")?.as_u64()?;
        let pending = self.pending.remove(&id)?;
        if pending.kind == RequestKind::Snapshot
            && (pending.revision != revision || pending.generation != generation)
        {
            return None;
        }
        Some(pending)
    }

    pub fn invalidate_samples(&mut self) {
        self.pending
            .retain(|_, pending| pending.kind != RequestKind::Snapshot);
    }
    pub fn has_snapshot(&self) -> bool {
        self.pending
            .values()
            .any(|pending| pending.kind == RequestKind::Snapshot)
    }
    pub fn expired(&self, at: u64) -> bool {
        self.pending
            .values()
            .any(|pending| at.saturating_sub(pending.sent_at) >= 1000)
    }
}

async fn send<W: AsyncWrite + Unpin>(
    writer: &mut W,
    requests: &mut Requests,
    command: Value,
    kind: RequestKind,
    revision: u64,
    generation: u64,
) -> Result<(), String> {
    let id = requests.insert(kind, revision, generation, now_ms())?;
    let mut bytes = serde_json::to_vec(&json!({"command": command, "request_id": id}))
        .map_err(|_| "MPV request encoding failed")?;
    bytes.push(b'\n');
    tokio::time::timeout(Duration::from_secs(1), writer.write_all(&bytes))
        .await
        .map_err(|_| "MPV write deadline exceeded")?
        .map_err(|_| "MPV write failed".into())
}

#[cfg(windows)]
pub(super) fn open_pipe(
    path: &str,
    executable: &std::path::Path,
) -> Result<
    (
        tokio::net::windows::named_pipe::NamedPipeClient,
        Arc<super::process::ProcessIdentity>,
    ),
    String,
> {
    use std::os::windows::io::AsRawHandle;
    let pipe = tokio::net::windows::named_pipe::ClientOptions::new()
        .open(path)
        .map_err(|_| "MPV pipe unavailable")?;
    let mut pid = 0;
    if unsafe {
        windows_sys::Win32::System::Pipes::GetNamedPipeServerProcessId(
            pipe.as_raw_handle() as _,
            &mut pid,
        )
    } == 0
    {
        return Err("MPV pipe owner unavailable".into());
    }
    // Verifica el servidor real del pipe, incluida una instancia previa que recibe un lanzamiento reenviado.
    let identity = Arc::new(super::process::ProcessIdentity::open(pid, executable)?);
    Ok((pipe, identity))
}

#[cfg(windows)]
pub(super) async fn session(worker: &mut Worker) -> SessionEnd {
    use tokio::io::BufReader;
    let Some(path) = worker.descriptor.pipe.clone() else {
        return SessionEnd::Retry { healthy: false };
    };
    let (pipe, identity) = match open_pipe(&path, &worker.descriptor.executable) {
        Ok(connection) => connection,
        Err(error) => {
            trace(&error, 0, 0);
            return SessionEnd::Retry { healthy: false };
        }
    };
    let mut needs_expected = match worker.binding_requirement(&identity) {
        Ok(required) => required,
        Err(error) => {
            trace(&error, 0, 0);
            return SessionEnd::Retry { healthy: false };
        }
    };
    if !needs_expected {
        if let Err(error) = worker.bind(identity.clone(), false) {
            trace(&error, 0, 0);
            return SessionEnd::Retry { healthy: false };
        }
    }
    worker.revision();
    worker.connection(true, false);
    let (reader, mut writer) = tokio::io::split(pipe);
    let mut reader = BufReader::new(reader);
    let mut buffer = Vec::new();
    let mut requests = Requests::default();
    let mut generation = 0u64;
    let mut revision = worker
        .shared
        .lock()
        .map(|shared| shared.observation.revision)
        .unwrap_or(0);
    for (index, property) in [
        "pause",
        "speed",
        "path",
        "duration",
        "seeking",
        "paused-for-cache",
    ]
    .iter()
    .enumerate()
    {
        if send(
            &mut writer,
            &mut requests,
            json!(["observe_property", index + 1, property]),
            RequestKind::Subscription,
            revision,
            generation,
        )
        .await
        .is_err()
        {
            return SessionEnd::Retry { healthy: false };
        }
    }
    for event in [
        "start-file",
        "file-loaded",
        "playback-restart",
        "end-file",
        "shutdown",
    ] {
        if send(
            &mut writer,
            &mut requests,
            json!(["enable_event", event]),
            RequestKind::Subscription,
            revision,
            generation,
        )
        .await
        .is_err()
        {
            return SessionEnd::Retry { healthy: false };
        }
    }
    let mut ticker = tokio::time::interval(Duration::from_millis(100));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut dirty = true;
    let mut playing = false;
    let mut seeking = false;
    let mut loading = false;
    let mut property_path: Option<String> = None;
    let mut last_query = 0;
    let mut last_heartbeat = now_ms();
    let mut received = 0u64;
    let port = worker.config.borrow().port;
    loop {
        if worker.stopped() {
            return SessionEnd::Stop;
        }
        if identity.running() == Some(false) {
            return SessionEnd::Retry {
                healthy: received > 0,
            };
        }
        let at = now_ms();
        if requests.expired(at) {
            trace("MPV request deadline exceeded", revision, received);
            return SessionEnd::Retry {
                healthy: received > 0,
            };
        }
        if !seeking
            && !loading
            && (dirty || (playing && at.saturating_sub(last_query) >= 2000))
            && !requests.has_snapshot()
        {
            if send(
                &mut writer,
                &mut requests,
                json!(["expand-text", SNAPSHOT_TEMPLATE]),
                RequestKind::Snapshot,
                revision,
                generation,
            )
            .await
            .is_err()
            {
                return SessionEnd::Retry {
                    healthy: received > 0,
                };
            }
            last_query = at;
            dirty = false;
            last_heartbeat = at;
        } else if !playing && at.saturating_sub(last_heartbeat) >= 5000 {
            // El latido confirma que sigue activo sin refrescar la antigüedad de una posición en pausa.
            if send(
                &mut writer,
                &mut requests,
                json!(["get_property", "pause"]),
                RequestKind::Heartbeat,
                revision,
                generation,
            )
            .await
            .is_err()
            {
                return SessionEnd::Retry {
                    healthy: received > 0,
                };
            }
            last_heartbeat = at;
        }
        let message = tokio::select! {
            _ = worker.cancel.changed() => return SessionEnd::Stop,
            changed = worker.config.changed() => {
                if changed.is_err() { return SessionEnd::Stop; }
                if worker.config.borrow_and_update().port != port { return SessionEnd::Retry { healthy: received > 0 }; }
                continue;
            },
            _ = ticker.tick() => continue,
            result = read_frame(&mut reader, &mut buffer) => match result {
                Ok(Some(value)) => value,
                Ok(None) => return SessionEnd::Retry { healthy: received > 0 },
                Err(error) => { trace(&error, revision, received); return SessionEnd::Retry { healthy: received > 0 }; }
            }
        };
        if worker.stopped() {
            return SessionEnd::Stop;
        }
        if requests.expired(now_ms()) {
            return SessionEnd::Retry {
                healthy: received > 0,
            };
        }
        received += 1;
        if let Some(pending) = requests.resolve(&message, revision, generation) {
            trace(
                &format!(
                    "mpv received={received} pending={} rtt={}",
                    requests.pending.len(),
                    now_ms().saturating_sub(pending.sent_at)
                ),
                revision,
                received,
            );
            match pending.kind {
                RequestKind::Snapshot => {
                    if let Some(sample) = parse_snapshot(
                        &message,
                        pending.sent_at + now_ms().saturating_sub(pending.sent_at) / 2,
                    ) {
                        if needs_expected {
                            if let Err(error) =
                                worker.bind(identity.clone(), worker.expected_sample(&sample))
                            {
                                trace(&error, revision, received);
                                return SessionEnd::Retry {
                                    healthy: received > 0,
                                };
                            }
                            needs_expected = false;
                        }
                        playing = sample.state == "Playing";
                        worker.accept_sample(sample, true);
                        revision = worker
                            .shared
                            .lock()
                            .map(|shared| shared.observation.revision)
                            .unwrap_or(revision);
                    } else {
                        worker.ambiguous_live();
                    }
                }
                RequestKind::Heartbeat => worker.connection(true, false),
                RequestKind::Subscription => {}
            }
            continue;
        }
        let event = message
            .get("event")
            .and_then(Value::as_str)
            .unwrap_or_default();
        match event {
            "start-file" => {
                loading = true;
                playing = false;
                worker.file_event("Loading");
            }
            "file-loaded" | "playback-restart" => {
                loading = false;
                seeking = false;
                dirty = true;
            }
            "end-file" => {
                loading = false;
                seeking = false;
                playing = false;
                dirty = false;
                let reason = message.get("reason").and_then(Value::as_str);
                worker.file_event(if reason == Some("eof") {
                    "Ended"
                } else {
                    "Stopped"
                });
            }
            "shutdown" => {
                return SessionEnd::Retry {
                    healthy: received > 0,
                }
            }
            "property-change" => {
                let name = message
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let data = message.get("data");
                match name {
                    "path" => {
                        let path = data
                            .and_then(Value::as_str)
                            .filter(|path| !path.is_empty())
                            .map(str::to_owned);
                        if property_path != path {
                            property_path = path;
                            worker.file_event("Loading");
                            // La siguiente instantánea coherente determina si la carga ha finalizado.
                            loading = false;
                            dirty = true;
                        }
                    }
                    "seeking" | "paused-for-cache" => {
                        let pending = data.and_then(Value::as_bool).unwrap_or(false);
                        if name == "seeking" {
                            seeking = pending;
                        } else {
                            loading = pending;
                        }
                        dirty = true;
                        if pending {
                            playing = false;
                            if let Ok(mut shared) = worker.shared.lock() {
                                shared.observation.state = "Loading".into();
                                shared.observation.clear_position();
                                shared.observation.sample_status = "ambiguous".into();
                                shared.observation.kind = "connection".into();
                                shared.publish();
                            }
                        }
                    }
                    "pause" => {
                        playing = data.and_then(Value::as_bool) == Some(false);
                        dirty = true;
                        if let Some(paused) = data.and_then(Value::as_bool) {
                            if let Ok(mut shared) = worker.shared.lock() {
                                shared.observation.state =
                                    if paused { "Paused" } else { "Playing" }.into();
                                shared.observation.clear_position();
                                shared.observation.sample_status = "ambiguous".into();
                                shared.observation.kind = "connection".into();
                                shared.publish();
                            }
                        }
                    }
                    "speed" | "duration" => dirty = true,
                    _ => continue,
                }
            }
            _ => continue,
        }
        generation += 1;
        requests.invalidate_samples();
        revision = worker
            .shared
            .lock()
            .map(|shared| shared.observation.revision)
            .unwrap_or(revision);
    }
}

#[cfg(not(windows))]
pub(super) async fn session(_worker: &mut Worker) -> SessionEnd {
    SessionEnd::Retry { healthy: false }
}

#[cfg(test)]
mod tests {
    use super::quit_player;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn quit_player_writes_quit_and_accepts_success() {
        let (client, mut server) = tokio::io::duplex(512);
        let mut client = tokio::io::BufReader::new(client);

        let server_task = tokio::spawn(async move {
            let mut buf = [0u8; 128];
            let n = server.read(&mut buf).await.unwrap();
            let sent = std::str::from_utf8(&buf[..n]).unwrap().to_string();
            server
                .write_all(b"{\"request_id\":1,\"error\":\"success\"}\n")
                .await
                .unwrap();
            sent
        });

        quit_player(&mut client).await.unwrap();
        let sent = server_task.await.unwrap();
        let parsed: serde_json::Value = serde_json::from_str(sent.trim()).unwrap();
        assert_eq!(parsed["command"], serde_json::json!(["quit"]));
        assert_eq!(parsed["request_id"], 1);
    }

    #[tokio::test]
    async fn quit_player_accepts_immediate_eof() {
        let (client, mut server) = tokio::io::duplex(512);
        let mut client = tokio::io::BufReader::new(client);

        let server_task = tokio::spawn(async move {
            let mut buf = [0u8; 128];
            let n = server.read(&mut buf).await.unwrap();
            let sent = std::str::from_utf8(&buf[..n]).unwrap().to_string();
            drop(server);
            sent
        });

        quit_player(&mut client).await.unwrap();
        let sent = server_task.await.unwrap();
        let parsed: serde_json::Value = serde_json::from_str(sent.trim()).unwrap();
        assert_eq!(parsed["command"], serde_json::json!(["quit"]));
    }
}
