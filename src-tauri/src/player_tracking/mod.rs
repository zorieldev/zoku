mod mpc;
mod mpv;
mod process;

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::Serialize;
use tauri::{ipc::Channel, Manager, State};
use tokio::sync::watch;

use crate::secure_fs::{current_root, ensure_within_root, LibraryState};
pub(crate) use process::post_wm_close_to_pid;
use process::{same_path, ProcessIdentity};

fn now_ms() -> u64 {
    static EPOCH: OnceLock<Instant> = OnceLock::new();
    EPOCH.get_or_init(Instant::now).elapsed().as_millis() as u64
}

fn trace(event: &str, revision: u64, sequence: u64) {
    if std::env::var_os("ZOKU_TELEMETRY_TRACE").is_some() {
        eprintln!(
            "telemetry t={} rev={revision} seq={sequence} {event}",
            now_ms()
        );
    }
}

#[derive(Clone, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TrackingObservation {
    pub tracking_id: String,
    pub revision: u64,
    pub sequence: u64,
    pub kind: String,
    pub connection_status: String,
    pub player: String,
    pub filepath: Option<String>,
    pub state: String,
    pub position_ms: Option<f64>,
    pub duration_ms: Option<f64>,
    pub playback_rate: Option<f64>,
    pub rate_source: String,
    pub sample_age_ms: u64,
    pub observed_at_ms: u64,
    pub identity_confirmed: bool,
    pub is_running: Option<bool>,
    pub process_id: Option<u32>,
    pub is_live: bool,
    pub sample_status: String,
    pub max_extrapolation_ms: u64,
}

impl TrackingObservation {
    fn initial(descriptor: &LaunchDescriptor) -> Self {
        Self {
            tracking_id: descriptor.id.clone(),
            revision: 0,
            sequence: 0,
            kind: "connection".into(),
            connection_status: "connecting".into(),
            player: descriptor.player.clone(),
            filepath: None,
            state: "Unknown".into(),
            position_ms: None,
            duration_ms: None,
            playback_rate: None,
            rate_source: "unknown".into(),
            sample_age_ms: 0,
            observed_at_ms: now_ms(),
            identity_confirmed: false,
            is_running: descriptor.launched.as_ref().and_then(|p| p.running()),
            process_id: descriptor.launched.as_ref().map(|p| p.pid),
            is_live: false,
            sample_status: "unavailable".into(),
            max_extrapolation_ms: if descriptor.player == "mpv" {
                2500
            } else {
                1500
            },
        }
    }

    fn delivered(&self) -> Self {
        let mut result = self.clone();
        result.sample_age_ms = now_ms().saturating_sub(result.observed_at_ms);
        result
    }

    fn clear_position(&mut self) {
        self.position_ms = None;
        self.duration_ms = None;
        self.playback_rate = None;
        self.rate_source = "unknown".into();
    }

    fn update_file(&mut self, filepath: Option<String>, fallback: bool) -> bool {
        let changed = self.filepath != filepath;
        if changed {
            self.revision += 1;
            self.clear_position();
            if fallback {
                self.state = "Unknown".into();
            }
        }
        self.filepath = filepath;
        changed
    }
}

pub(crate) struct LaunchDescriptor {
    id: String,
    executable: PathBuf,
    expected_path: PathBuf,
    root: PathBuf,
    player: String,
    mpc_be: bool,
    pipe: Option<String>,
    launched: Option<Arc<ProcessIdentity>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerLaunchResult {
    pub process_id: u32,
    pub tracking_id: String,
}

pub(crate) fn launch_identity(executable: &Path) -> (String, Option<String>) {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let id = format!(
        "{:x}-{stamp:x}-{:x}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    let pipe =
        crate::playback::is_mpv_executable(executable).then(|| format!(r"\\.\pipe\zoku_mpv_{id}"));
    (id, pipe)
}

#[derive(Default)]
pub struct PlayerTrackingState {
    pending: Mutex<HashMap<String, Arc<LaunchDescriptor>>>,
    lifecycle: tokio::sync::Mutex<Option<ActiveTracking>>,
}

pub(crate) fn register_launch(
    tracking: &PlayerTrackingState,
    id: String,
    executable: PathBuf,
    expected_path: PathBuf,
    root: PathBuf,
    child: &std::process::Child,
    pipe: Option<String>,
) -> PlayerLaunchResult {
    let name = executable
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    let player = if name == "mpv" {
        "mpv"
    } else if name.starts_with("mpc-hc") || name.starts_with("mpc-be") {
        "mpc"
    } else if name == "vlc" {
        "vlc"
    } else {
        "other"
    }
    .to_string();
    let pid = child.id();
    let launched = ProcessIdentity::from_child(child, &executable)
        .ok()
        .map(Arc::new);
    let descriptor = Arc::new(LaunchDescriptor {
        id: id.clone(),
        executable,
        expected_path,
        root,
        player,
        mpc_be: name.starts_with("mpc-be"),
        pipe,
        launched,
    });
    if let Ok(mut pending) = tracking.pending.lock() {
        // Los lanzamientos pendientes no tienen hilos ni recursos más allá de un handle de proceso.
        if pending.len() >= 16 {
            pending.clear();
        }
        pending.insert(id.clone(), descriptor);
    }
    PlayerLaunchResult {
        process_id: pid,
        tracking_id: id,
    }
}

#[derive(Clone, Debug)]
struct TrackingConfig {
    candidates: Vec<PathBuf>,
    port: Option<u16>,
}

struct Shared {
    observation: TrackingObservation,
    channel: Channel<TrackingObservation>,
    actual: Option<Arc<ProcessIdentity>>,
}

impl Shared {
    fn publish(&mut self) {
        self.observation.sequence += 1;
        trace(
            &format!(
                "kind={} status={}",
                self.observation.kind, self.observation.sample_status
            ),
            self.observation.revision,
            self.observation.sequence,
        );
        let _ = self.channel.send(self.observation.delivered());
    }
}

struct ActiveTracking {
    id: String,
    descriptor: Arc<LaunchDescriptor>,
    shared: Arc<Mutex<Shared>>,
    cancel: watch::Sender<bool>,
    config: watch::Sender<TrackingConfig>,
    task: tauri::async_runtime::JoinHandle<()>,
}

fn validate_config(
    descriptor: &LaunchDescriptor,
    root: &Path,
    paths: Vec<String>,
    port: Option<u16>,
) -> Result<TrackingConfig, String> {
    if !same_path(root, &descriptor.root) {
        return Err("La biblioteca cambio; inicia nuevamente el seguimiento.".into());
    }
    if port == Some(0) {
        return Err("El puerto debe estar entre 1 y 65535.".into());
    }
    if paths.len() > 4096 {
        return Err("Demasiados archivos para seguimiento.".into());
    }
    let mut candidates = Vec::new();
    for path in paths {
        let canonical = ensure_within_root(root, Path::new(&path))?;
        if !canonical.is_file() || !crate::playback::is_video_file(&canonical) {
            return Err(
                "El seguimiento requiere archivos de video dentro de la biblioteca.".into(),
            );
        }
        if !candidates.contains(&canonical) {
            candidates.push(canonical);
        }
    }
    // El objetivo lanzado permanece como candidato válido incluso antes de recibir la lista completa desde la UI.
    if !candidates.contains(&descriptor.expected_path) {
        candidates.push(descriptor.expected_path.clone());
    }
    let port = if descriptor.player == "mpc" {
        Some(port.unwrap_or(13579))
    } else {
        port
    };
    Ok(TrackingConfig { candidates, port })
}

async fn cancel_active(active: ActiveTracking) {
    let _ = active.cancel.send(true);
    let _ = active.task.await;
}

fn resubscribe(
    current: &ActiveTracking,
    config: TrackingConfig,
    channel: Channel<TrackingObservation>,
) -> Result<(), String> {
    let _ = current.config.send(config);
    let mut shared = current
        .shared
        .lock()
        .map_err(|_| "Estado de seguimiento no disponible")?;
    shared.channel = channel;
    let _ = shared.channel.send(shared.observation.delivered());
    Ok(())
}

async fn stop_matching(active: &mut Option<ActiveTracking>, tracking_id: &str) {
    if active.as_ref().map(|active| active.id.as_str()) == Some(tracking_id) {
        if let Some(old) = active.take() {
            cancel_active(old).await;
        }
    }
}

#[tauri::command]
pub async fn start_player_tracking(
    tracking_id: String,
    candidate_paths: Vec<String>,
    port: Option<u16>,
    on_observation: Channel<TrackingObservation>,
    app: tauri::AppHandle,
    state: State<'_, LibraryState>,
    tracking: State<'_, PlayerTrackingState>,
) -> Result<(), String> {
    let mut active = tracking.lifecycle.lock().await;
    let root = current_root(&state)?;
    if let Some(current) = active.as_ref().filter(|current| current.id == tracking_id) {
        let config = match validate_config(&current.descriptor, &root, candidate_paths, port) {
            Ok(config) => config,
            Err(error) => {
                if !same_path(&root, &current.descriptor.root) {
                    if let Some(old) = active.take() {
                        cancel_active(old).await;
                    }
                }
                return Err(error);
            }
        };
        return resubscribe(current, config, on_observation);
    }
    let descriptor = tracking
        .pending
        .lock()
        .map_err(|_| "Estado de seguimiento no disponible")?
        .get(&tracking_id)
        .cloned()
        .ok_or("El inicio del reproductor ya no esta disponible.")?;
    let config = validate_config(&descriptor, &root, candidate_paths, port)?;
    if let Some(old) = active.take() {
        if let Ok(mut pending) = tracking.pending.lock() {
            pending.remove(&old.id);
        }
        cancel_active(old).await;
    }
    let observation = TrackingObservation::initial(&descriptor);
    let shared = Arc::new(Mutex::new(Shared {
        observation,
        channel: on_observation,
        actual: descriptor.launched.clone(),
    }));
    if let Ok(mut shared) = shared.lock() {
        shared.publish();
    }
    let (cancel, cancel_rx) = watch::channel(false);
    let (config_tx, config_rx) = watch::channel(config);
    let context = Worker {
        descriptor: descriptor.clone(),
        shared: shared.clone(),
        app,
        cancel: cancel_rx,
        config: config_rx,
        established: false,
    };
    let task = tauri::async_runtime::spawn(context.run());
    *active = Some(ActiveTracking {
        id: tracking_id,
        descriptor,
        shared,
        cancel,
        config: config_tx,
        task,
    });
    Ok(())
}

#[tauri::command]
pub async fn update_player_tracking(
    tracking_id: String,
    candidate_paths: Vec<String>,
    port: Option<u16>,
    state: State<'_, LibraryState>,
    tracking: State<'_, PlayerTrackingState>,
) -> Result<(), String> {
    let mut active = tracking.lifecycle.lock().await;
    let Some(current) = active.as_ref().filter(|current| current.id == tracking_id) else {
        return Ok(());
    };
    let root = current_root(&state)?;
    if !same_path(&root, &current.descriptor.root) {
        if let Some(old) = active.take() {
            cancel_active(old).await;
        }
        if let Ok(mut pending) = tracking.pending.lock() {
            pending.remove(&tracking_id);
        }
        return Err("La biblioteca cambio; se detuvo el seguimiento.".into());
    }
    let config = validate_config(&current.descriptor, &root, candidate_paths, port)?;
    let _ = current.config.send(config);
    Ok(())
}

#[tauri::command]
pub async fn replace_mpv_file(
    tracking_id: String,
    media_path: String,
    state: State<'_, LibraryState>,
    tracking: State<'_, PlayerTrackingState>,
) -> Result<bool, String> {
    let active = tracking.lifecycle.lock().await;
    let current = active
        .as_ref()
        .filter(|current| current.id == tracking_id)
        .ok_or("La sesión de MPV ya no está disponible.")?;
    let root = current_root(&state)?;
    if !same_path(&root, &current.descriptor.root) || current.descriptor.player != "mpv" {
        return Err("La sesión de reproducción cambió.".into());
    }
    let media = ensure_within_root(&root, Path::new(&media_path))?;
    if !media.is_file()
        || !crate::playback::is_video_file(&media)
        || !current
            .config
            .borrow()
            .candidates
            .iter()
            .any(|path| same_path(path, &media))
    {
        return Err("El episodio no pertenece a los archivos de esta sesión.".into());
    }
    let identity = {
        let shared = current
            .shared
            .lock()
            .map_err(|_| "Estado de MPV no disponible")?;
        shared
            .actual
            .clone()
            .or_else(|| current.descriptor.launched.clone())
    }
    .ok_or("No se pudo verificar la instancia de MPV.")?;
    if identity.running() == Some(false) {
        return Ok(false);
    }
    #[cfg(windows)]
    {
        let pipe_path = current
            .descriptor
            .pipe
            .as_deref()
            .ok_or("MPV no tiene conexión IPC.")?;
        let (pipe, owner) = mpv::open_pipe(pipe_path, &current.descriptor.executable)?;
        if owner.pid != identity.pid || owner.creation != identity.creation {
            return Err("La conexión pertenece a otra instancia de MPV.".into());
        }
        let mut stream = tokio::io::BufReader::new(pipe);
        tokio::time::timeout(
            Duration::from_secs(1),
            mpv::replace_file(&mut stream, &media.to_string_lossy()),
        )
        .await
        .map_err(|_| "MPV no confirmó el cambio de episodio. No se abrió otra instancia.")??;
        Ok(true)
    }
    #[cfg(not(windows))]
    {
        Err("El control de MPV no está disponible en esta plataforma.".into())
    }
}

#[tauri::command]
pub async fn get_player_tracking_snapshot(
    tracking_id: String,
    state: State<'_, LibraryState>,
    tracking: State<'_, PlayerTrackingState>,
) -> Result<Option<TrackingObservation>, String> {
    let mut active = tracking.lifecycle.lock().await;
    let root = current_root(&state).ok();
    tracking_snapshot(&tracking, &mut active, &tracking_id, root.as_deref()).await
}

async fn tracking_snapshot(
    tracking: &PlayerTrackingState,
    active: &mut Option<ActiveTracking>,
    tracking_id: &str,
    root: Option<&Path>,
) -> Result<Option<TrackingObservation>, String> {
    let invalid_root = active
        .as_ref()
        .filter(|active| active.id == tracking_id)
        .map(|active| {
            root.map(|root| !same_path(root, &active.descriptor.root))
                .unwrap_or(true)
        })
        .unwrap_or(false);
    if invalid_root {
        stop_matching(active, tracking_id).await;
        tracking
            .pending
            .lock()
            .map_err(|_| "Estado de seguimiento no disponible")?
            .remove(tracking_id);
        return Ok(None);
    }
    active
        .as_ref()
        .filter(|active| active.id == tracking_id)
        .map(|active| {
            active
                .shared
                .lock()
                .map(|shared| shared.observation.delivered())
                .map_err(|_| "Estado de seguimiento no disponible".into())
        })
        .transpose()
}

#[tauri::command]
pub async fn stop_player_tracking(
    tracking_id: String,
    tracking: State<'_, PlayerTrackingState>,
) -> Result<(), String> {
    let mut active = tracking.lifecycle.lock().await;
    stop_matching(&mut active, &tracking_id).await;
    tracking
        .pending
        .lock()
        .map_err(|_| "Estado de seguimiento no disponible")?
        .remove(&tracking_id);
    Ok(())
}

pub(crate) async fn close_verified_process(
    tracking: &PlayerTrackingState,
    pid: u32,
    media: &Path,
) -> Option<bool> {
    let (process, mpv_pipe) = verified_close_target_with_pipe(tracking, pid, media).await?;
    if process.running() == Some(false) {
        return Some(true);
    }

    let mut graceful_sent = false;

    #[cfg(windows)]
    if let Some((pipe_path, executable)) = mpv_pipe.as_ref() {
        if let Ok((pipe, owner)) = mpv::open_pipe(pipe_path, executable) {
            if owner.pid == process.pid && owner.creation == process.creation {
                let mut stream = tokio::io::BufReader::new(pipe);
                if tokio::time::timeout(
                    Duration::from_millis(500),
                    mpv::quit_player(&mut stream),
                )
                .await
                .map(|res| res.is_ok())
                .unwrap_or(false)
                {
                    graceful_sent = true;
                }
            }
        }
    }

    #[cfg(not(windows))]
    let _ = mpv_pipe;

    if !graceful_sent {
        graceful_sent = process.request_graceful_close();
    }

    if graceful_sent {
        for _ in 0..30 {
            if process.running() == Some(false) {
                return Some(true);
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        if process.running() == Some(false) {
            return Some(true);
        }
    }

    Some(process.terminate() || process.running() == Some(false))
}

#[allow(dead_code)]
async fn verified_close_target(
    tracking: &PlayerTrackingState,
    pid: u32,
    media: &Path,
) -> Option<Arc<ProcessIdentity>> {
    verified_close_target_with_pipe(tracking, pid, media)
        .await
        .map(|(process, _)| process)
}

async fn verified_close_target_with_pipe(
    tracking: &PlayerTrackingState,
    pid: u32,
    media: &Path,
) -> Option<(Arc<ProcessIdentity>, Option<(String, PathBuf)>)> {
    let active = tracking.lifecycle.lock().await;
    if let Some(current) = active.as_ref() {
        let shared = current.shared.lock().ok()?;
        if let Some(actual) = shared.actual.as_ref() {
            let config = current.config.borrow();
            if actual.pid == pid
                && config
                    .candidates
                    .iter()
                    .any(|candidate| same_path(candidate, media))
            {
                let mpv_pipe = if current.descriptor.player == "mpv" {
                    current
                        .descriptor
                        .pipe
                        .clone()
                        .map(|pipe| (pipe, current.descriptor.executable.clone()))
                } else {
                    None
                };
                return Some((actual.clone(), mpv_pipe));
            }
        }
    }
    let pending = tracking.pending.lock().ok()?;
    pending
        .values()
        .find(|descriptor| {
            same_path(media, &descriptor.expected_path)
                && descriptor.launched.as_ref().map(|process| process.pid) == Some(pid)
        })
        .and_then(|descriptor| {
            descriptor.launched.as_ref().map(|process| {
                let mpv_pipe = if descriptor.player == "mpv" {
                    descriptor
                        .pipe
                        .clone()
                        .map(|pipe| (pipe, descriptor.executable.clone()))
                } else {
                    None
                };
                (process.clone(), mpv_pipe)
            })
        })
}

#[derive(Clone, Debug)]
struct Sample {
    filepath: Option<String>,
    state: String,
    position: Option<f64>,
    duration: Option<f64>,
    rate: Option<f64>,
    estimated_rate: bool,
    at: u64,
}

impl Sample {
    fn coherent(&self) -> bool {
        self.filepath
            .as_ref()
            .map(|path| !path.is_empty())
            .unwrap_or(false)
            && matches!(
                self.state.as_str(),
                "Playing" | "Paused" | "Stopped" | "Ended"
            )
            && self
                .position
                .map(|value| value.is_finite() && value >= 0.0)
                .unwrap_or(false)
            && self
                .duration
                .map(|value| value.is_finite() && value > 0.0)
                .unwrap_or(false)
            && self
                .position
                .zip(self.duration)
                .map(|(position, duration)| position <= duration + 2000.0)
                .unwrap_or(false)
    }
}

struct Worker {
    descriptor: Arc<LaunchDescriptor>,
    shared: Arc<Mutex<Shared>>,
    app: tauri::AppHandle,
    cancel: watch::Receiver<bool>,
    config: watch::Receiver<TrackingConfig>,
    established: bool,
}

#[derive(Debug, PartialEq)]
enum Wake {
    Tick,
    Reconnect,
    Stop,
}

struct LockedIdentity {
    path: PathBuf,
    pid: u32,
    creation: u64,
    at: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ProcessKey {
    pid: u32,
    creation: u64,
}

impl From<&ProcessIdentity> for ProcessKey {
    fn from(process: &ProcessIdentity) -> Self {
        Self {
            pid: process.pid,
            creation: process.creation,
        }
    }
}

// Indica si una instancia reenviada aún requiere confirmar el archivo lanzado.
fn adoption_requirement(
    launched: Option<(ProcessKey, Option<bool>)>,
    established: Option<ProcessKey>,
    candidate: ProcessKey,
) -> Result<bool, String> {
    if let Some(current) = established {
        return if current == candidate {
            Ok(false)
        } else {
            Err("transport process identity changed".into())
        };
    }
    let Some((launch, running)) = launched else {
        return Err("launch process identity unavailable".into());
    };
    if launch == candidate {
        return Ok(false);
    }
    if running != Some(false) {
        return Err("another launch instance is still alive or indeterminate".into());
    }
    Ok(true)
}

fn verify_adoption(
    descriptor: &LaunchDescriptor,
    established: Option<&ProcessIdentity>,
    candidate: &ProcessIdentity,
    expected_confirmed: bool,
) -> Result<(), String> {
    let needs_expected = adoption_requirement(
        descriptor
            .launched
            .as_ref()
            .map(|process| (ProcessKey::from(process.as_ref()), process.running())),
        established.map(ProcessKey::from),
        ProcessKey::from(candidate),
    )?;
    if needs_expected && !expected_confirmed {
        return Err("forwarded media identity unconfirmed".into());
    }
    Ok(())
}

impl LockedIdentity {
    fn confirms(&self, path: &Path, pid: u32, creation: u64, at: u64) -> bool {
        same_path(&self.path, path)
            && self.pid == pid
            && self.creation == creation
            && at > self.at
            && at - self.at <= 4000
    }
}

impl Worker {
    fn running(&self) -> Option<bool> {
        self.shared
            .lock()
            .ok()
            .and_then(|shared| shared.actual.as_ref().and_then(|actual| actual.running()))
    }

    fn stopped(&self) -> bool {
        if *self.cancel.borrow() {
            return true;
        }
        let state = self.app.state::<LibraryState>();
        current_root(&state)
            .map(|root| !same_path(&root, &self.descriptor.root))
            .unwrap_or(true)
    }

    async fn wait(&mut self, duration: Duration) -> Wake {
        let deadline = tokio::time::Instant::now() + duration;
        let port = self.config.borrow().port;
        loop {
            if self.stopped() {
                return Wake::Stop;
            }
            tokio::select! {
                _ = self.cancel.changed() => return Wake::Stop,
                changed = self.config.changed() => {
                    if changed.is_err() { return Wake::Stop; }
                    if self.config.borrow_and_update().port != port { return Wake::Reconnect; }
                },
                _ = tokio::time::sleep_until(deadline.min(tokio::time::Instant::now() + Duration::from_secs(1))) => {
                    if tokio::time::Instant::now() >= deadline { return Wake::Tick; }
                },
            }
        }
    }

    fn binding_requirement(&self, candidate: &ProcessIdentity) -> Result<bool, String> {
        let shared = self
            .shared
            .lock()
            .map_err(|_| "tracking state unavailable")?;
        adoption_requirement(
            self.descriptor
                .launched
                .as_ref()
                .map(|process| (ProcessKey::from(process.as_ref()), process.running())),
            if self.established {
                shared.actual.as_deref().map(ProcessKey::from)
            } else {
                None
            },
            ProcessKey::from(candidate),
        )
    }

    fn expected_sample(&self, sample: &Sample) -> bool {
        sample.coherent()
            && sample
                .filepath
                .as_ref()
                .and_then(|path| ensure_within_root(&self.descriptor.root, Path::new(path)).ok())
                .map(|path| same_path(&path, &self.descriptor.expected_path))
                .unwrap_or(false)
    }

    fn bind(
        &mut self,
        identity: Arc<ProcessIdentity>,
        expected_confirmed: bool,
    ) -> Result<(), String> {
        let mut shared = self
            .shared
            .lock()
            .map_err(|_| "tracking state unavailable")?;
        if !same_path(&identity.executable, &self.descriptor.executable) {
            return Err("transport belongs to another executable".into());
        }
        verify_adoption(
            &self.descriptor,
            if self.established {
                shared.actual.as_deref()
            } else {
                None
            },
            &identity,
            expected_confirmed,
        )?;
        let pid = identity.pid;
        shared.actual = Some(identity);
        shared.observation.process_id = Some(pid);
        shared.observation.is_running = Some(true);
        self.established = true;
        Ok(())
    }

    fn connection(&mut self, live: bool, reconnect: bool) {
        if let Ok(mut shared) = self.shared.lock() {
            let running = shared.actual.as_ref().and_then(|actual| actual.running());
            let obs = &mut shared.observation;
            obs.kind = "connection".into();
            obs.connection_status = if live {
                "connected"
            } else if self.descriptor.player == "mpv" || self.descriptor.player == "mpc" {
                if reconnect {
                    "reconnecting"
                } else {
                    "connecting"
                }
            } else {
                "limited"
            }
            .into();
            obs.is_live = live;
            obs.is_running = running;
            if !live {
                obs.sample_status = "unavailable".into();
                // Preserva estados conocidos de pausa/carga; nunca inicia acumulación de respaldo.
                obs.clear_position();
            }
            shared.publish();
        }
    }

    fn revision(&mut self) {
        if let Ok(mut shared) = self.shared.lock() {
            shared.observation.revision += 1;
            shared.observation.identity_confirmed = false;
            shared.observation.clear_position();
            shared.observation.sample_status = "ambiguous".into();
        }
    }

    fn file_event(&mut self, state: &str) {
        self.revision();
        if let Ok(mut shared) = self.shared.lock() {
            let obs = &mut shared.observation;
            obs.kind = "transition".into();
            obs.state = state.into();
            obs.filepath = None;
            obs.is_live = true;
            shared.publish();
        }
    }

    fn ambiguous_live(&mut self) {
        if let Ok(mut shared) = self.shared.lock() {
            shared.observation.kind = "sample".into();
            shared.observation.sample_status = "ambiguous".into();
            shared.observation.connection_status = "connected".into();
            shared.observation.is_live = true;
            shared.observation.clear_position();
            shared.publish();
        }
    }

    fn accept_sample(&mut self, mut sample: Sample, confirm: bool) {
        let config = self.config.borrow().clone();
        let verified = sample
            .filepath
            .as_ref()
            .and_then(|path| ensure_within_root(&self.descriptor.root, Path::new(path)).ok())
            .filter(|path| {
                config
                    .candidates
                    .iter()
                    .any(|candidate| same_path(candidate, path))
            });
        if let Ok(mut shared) = self.shared.lock() {
            let running = shared.actual.as_ref().and_then(|actual| actual.running());
            let obs = &mut shared.observation;
            let filepath = verified
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned());
            let changed = obs.update_file(filepath, false);
            if changed && sample.estimated_rate {
                sample.rate = None;
                sample.estimated_rate = false;
            }
            obs.kind = if changed { "transition" } else { "sample" }.into();
            obs.is_live = true;
            obs.connection_status = "connected".into();
            obs.identity_confirmed = confirm && verified.is_some() && sample.coherent();
            obs.is_running = running;
            obs.state = sample.state;
            obs.observed_at_ms = sample.at;
            obs.sample_status = if obs.identity_confirmed {
                "valid"
            } else {
                "ambiguous"
            }
            .into();
            if obs.identity_confirmed {
                obs.position_ms = sample.position;
                obs.duration_ms = sample.duration;
                obs.playback_rate = sample.rate.filter(|rate| rate.is_finite() && *rate > 0.0);
                obs.rate_source = if obs.playback_rate.is_none() {
                    "unknown"
                } else if sample.estimated_rate {
                    "estimated"
                } else {
                    "confirmed"
                }
                .into();
            } else {
                obs.clear_position();
            }
            shared.publish();
        }
    }

    async fn fallback(&mut self, last: &mut Option<LockedIdentity>) {
        let descriptor = self.descriptor.clone();
        let candidates = self.config.borrow().candidates.clone();
        let actual = self
            .shared
            .lock()
            .ok()
            .and_then(|shared| shared.actual.clone());
        let bound = self.established;
        let cancel = self.cancel.clone();
        let result = tokio::task::spawn_blocking(move || {
            if !descriptor.root.is_dir() {
                return Err("library unavailable".to_string());
            }
            let mut found = None;
            let mut indeterminate = false;
            for candidate in candidates {
                if *cancel.borrow() {
                    return Err("tracking cancelled".into());
                }
                // Revalida cada candidato: los enlaces simbólicos y las unidades desconectadas pueden cambiar.
                let path = ensure_within_root(&descriptor.root, &candidate)?;
                for pid in crate::playback::get_locking_process_ids(&path)? {
                    if let Some(current) = &actual {
                        if bound && pid != current.pid {
                            continue;
                        }
                    }
                    match ProcessIdentity::open(pid, &descriptor.executable) {
                        Ok(identity) => {
                            let established = if bound { actual.as_deref() } else { None };
                            if verify_adoption(
                                &descriptor,
                                established,
                                &identity,
                                same_path(&path, &descriptor.expected_path),
                            )
                            .is_err()
                            {
                                continue;
                            }
                            if found.is_some() {
                                return Err("locked file identity ambiguous".into());
                            }
                            found = Some((path.clone(), Arc::new(identity)));
                        }
                        Err(error) if error != "transport belongs to another executable" => {
                            indeterminate = true
                        }
                        Err(_) => {}
                    }
                }
            }
            if indeterminate && found.is_none() {
                Err("locking process identity unavailable".into())
            } else {
                Ok(found)
            }
        })
        .await;
        if self.stopped() {
            return;
        }
        if let Ok(mut shared) = self.shared.lock() {
            let running = actual_running(&shared.actual);
            let obs = &mut shared.observation;
            obs.kind = "sample".into();
            obs.is_live = false;
            obs.connection_status = "limited".into();
            obs.clear_position();
            obs.identity_confirmed = false;
            match result {
                Ok(Ok(Some((path, identity)))) => {
                    let at = now_ms();
                    let confirmed = last
                        .as_ref()
                        .map(|old| old.confirms(&path, identity.pid, identity.creation, at))
                        .unwrap_or(false);
                    let filepath = path.to_string_lossy().into_owned();
                    obs.update_file(Some(filepath), true);
                    obs.identity_confirmed = confirmed;
                    obs.sample_status = if confirmed { "valid" } else { "ambiguous" }.into();
                    obs.observed_at_ms = at;
                    obs.is_running = identity.running();
                    obs.process_id = Some(identity.pid);
                    *last = Some(LockedIdentity {
                        path,
                        pid: identity.pid,
                        creation: identity.creation,
                        at,
                    });
                    shared.actual = Some(identity);
                    self.established = true;
                }
                Ok(Ok(None)) => {
                    obs.filepath = None;
                    obs.sample_status = "unavailable".into();
                    obs.is_running = running;
                    *last = None;
                }
                _ => {
                    obs.sample_status = "unavailable".into();
                    obs.is_running = None;
                    *last = None;
                }
            }
            shared.publish();
        }
    }

    async fn run(mut self) {
        let mut retry = 0usize;
        let mut fallback_at = Instant::now() - Duration::from_secs(3);
        let mut locked = None;
        let launched_at = Instant::now();
        'tracking: loop {
            if self.stopped() {
                break;
            }
            let telemetry = self.descriptor.player == "mpv" || self.descriptor.player == "mpc";
            if telemetry {
                let connected = if self.descriptor.player == "mpv" {
                    mpv::session(&mut self).await
                } else {
                    mpc::session(&mut self).await
                };
                match connected {
                    SessionEnd::Stop => break,
                    SessionEnd::Retry { healthy } => {
                        if healthy {
                            retry = 0;
                        }
                        let was_live = self
                            .shared
                            .lock()
                            .map(|shared| shared.observation.is_live)
                            .unwrap_or(false);
                        if was_live {
                            self.revision();
                            self.connection(false, true);
                            locked = None;
                        }
                    }
                }
            }
            // Los transportes rápidos no entran en respaldo mientras sigan sanos.
            if fallback_at.elapsed() >= Duration::from_secs(3) {
                self.fallback(&mut locked).await;
                fallback_at = Instant::now();
            }
            // Un lanzador reenviado puede salir antes de que la instancia existente exponga su transporte.
            if self.running() == Some(false)
                && (self.established || launched_at.elapsed() >= Duration::from_secs(10))
            {
                if let Ok(mut shared) = self.shared.lock() {
                    let obs = &mut shared.observation;
                    obs.kind = "processExited".into();
                    obs.connection_status = "exited".into();
                    obs.is_running = Some(false);
                    obs.is_live = false;
                    obs.state = "Stopped".into();
                    obs.clear_position();
                    obs.sample_status = "unavailable".into();
                    shared.publish();
                }
                break;
            }
            let delay = if telemetry {
                [500, 1000, 2000, 5000][retry.min(3)]
            } else {
                3000
            };
            retry = retry.saturating_add(1);
            let reconnect_at = Instant::now() + Duration::from_millis(delay);
            loop {
                let remaining = reconnect_at.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    break;
                }
                let fallback_due = Duration::from_secs(3).saturating_sub(fallback_at.elapsed());
                match self.wait(remaining.min(fallback_due)).await {
                    Wake::Stop => break 'tracking,
                    Wake::Reconnect => break,
                    Wake::Tick => {}
                }
                if fallback_at.elapsed() >= Duration::from_secs(3) {
                    self.fallback(&mut locked).await;
                    fallback_at = Instant::now();
                }
            }
        }
        let state = self.app.state::<LibraryState>();
        let root_changed = current_root(&state)
            .map(|root| !same_path(&root, &self.descriptor.root))
            .unwrap_or(true);
        if root_changed {
            if let Ok(mut shared) = self.shared.lock() {
                shared.observation.kind = "connection".into();
                shared.observation.connection_status = "limited".into();
                shared.observation.sample_status = "unavailable".into();
                shared.observation.filepath = None;
                shared.observation.identity_confirmed = false;
                shared.observation.is_live = false;
                shared.observation.clear_position();
                shared.publish();
            }
            if let Ok(mut pending) = self.app.state::<PlayerTrackingState>().pending.lock() {
                pending.remove(&self.descriptor.id);
            }
        }
        trace("worker stopped", 0, 0);
    }
}

fn actual_running(actual: &Option<Arc<ProcessIdentity>>) -> Option<bool> {
    actual.as_ref().and_then(|process| process.running())
}

enum SessionEnd {
    Stop,
    Retry { healthy: bool },
}

#[cfg(all(test, zoku_local_tracking_tests))]
#[path = "../../../TEST/player_tracking.rs"]
mod tests;
