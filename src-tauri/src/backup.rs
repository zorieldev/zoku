use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::{
    app_store::{
        clear_seasonal_cache_sync, validate_drafts, validate_main, AppStoreState, DRAFT_FILE,
        STORE_FILE,
    },
    atomic_file::atomic_write,
    recent_activity::{
        read_document_readonly_at as read_recent_activity_readonly_at,
        write_document_at as write_recent_activity_at, RecentActivityDocument, RecentActivityState,
        DOCUMENT_FILE as RECENT_ACTIVITY_FILE,
    },
};

const BACKUP_FORMAT: &str = "zoku-backup";
const BACKUP_VERSION: u64 = 1;
const MAX_BACKUP_BYTES: usize = 64 * 1024 * 1024;
const BACKUPS_DIR_NAME: &str = "backups";
const WEEKLY_INTERVAL_MS: u64 = 7 * 86_400_000;
const MONTHLY_INTERVAL_MS: u64 = 30 * 86_400_000;
const WEEKLY_KEEP: usize = 8;
const MONTHLY_KEEP: usize = 12;
const SAFETY_KEEP: usize = 5;

static BACKUP_NONCE: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
pub(crate) struct BackupState {
    op_lock: Mutex<()>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupError {
    pub code: String,
    pub message: String,
}

impl BackupError {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }

    fn invalid_format(message: impl Into<String>) -> Self {
        Self::new("invalid_format", message)
    }

    fn unsupported_version(message: impl Into<String>) -> Self {
        Self::new("unsupported_version", message)
    }

    fn checksum_mismatch(message: impl Into<String>) -> Self {
        Self::new("checksum_mismatch", message)
    }

    fn invalid_payload(message: impl Into<String>) -> Self {
        Self::new("invalid_payload", message)
    }

    fn not_found(message: impl Into<String>) -> Self {
        Self::new("not_found", message)
    }

    fn size_limit(message: impl Into<String>) -> Self {
        Self::new("size_limit", message)
    }

    fn io(message: impl Into<String>) -> Self {
        Self::new("io", message)
    }

    fn safety_backup_failed(message: impl Into<String>) -> Self {
        Self::new("safety_backup_failed", message)
    }

    fn busy(message: impl Into<String>) -> Self {
        Self::new("busy", message)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSummary {
    pub series_count: usize,
    pub episode_ratings_count: usize,
    pub series_reviews_count: usize,
    pub drafts_count: usize,
    pub recent_activity_count: usize,
    pub has_folder_path: bool,
    pub folder_path: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupListItem {
    pub id: String,
    pub file_name: String,
    pub created_at: String,
    pub created_at_ms: u64,
    pub reason: String,
    pub app_version: String,
    pub size_bytes: u64,
    pub summary: BackupSummary,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupInspection {
    pub source: String,
    pub backup_id: Option<String>,
    pub file_path: Option<String>,
    pub file_name: String,
    pub created_at: String,
    pub created_at_ms: u64,
    pub reason: String,
    pub app_version: String,
    pub size_bytes: u64,
    pub summary: BackupSummary,
    pub folder_path_exists: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportBackupResult {
    pub path: String,
    pub file_name: String,
    pub size_bytes: u64,
    pub created_at: String,
    pub summary: BackupSummary,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledBackupResult {
    pub status: String,
    pub backup: Option<BackupListItem>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreBackupResult {
    pub safety_backup_id: Option<String>,
    pub summary: BackupSummary,
    pub restored_folder_path: String,
    pub folder_path_exists: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RestoreSource {
    Local {
        #[serde(rename = "backupId")]
        backup_id: String,
    },
    External {
        path: String,
    },
}

#[derive(Clone, Debug)]
struct ValidatedBackup {
    created_at: String,
    created_at_ms: u64,
    reason: String,
    app_version: String,
    dedup_hash: String,
    summary: BackupSummary,
    store: Map<String, Value>,
    rating_drafts: Map<String, Value>,
    recent_activity: RecentActivityDocument,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BackupFrequency {
    Weekly,
    Monthly,
}

struct AutoBackupPolicy {
    enabled: bool,
    frequency: BackupFrequency,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z.rem_euclid(146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let mut y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    if m <= 2 {
        y += 1;
    }
    (y, m as u32, d as u32)
}

fn utc_parts(epoch_ms: u64) -> (i64, u32, u32, u32, u32, u32) {
    let total_secs = (epoch_ms / 1000) as i64;
    let days = total_secs.div_euclid(86_400);
    let rem_secs = total_secs.rem_euclid(86_400) as u32;
    let (year, month, day) = civil_from_days(days);
    let hour = rem_secs / 3600;
    let minute = (rem_secs % 3600) / 60;
    let second = rem_secs % 60;
    (year, month, day, hour, minute, second)
}

pub(crate) fn format_utc_iso(epoch_ms: u64) -> String {
    let (year, month, day, hour, minute, second) = utc_parts(epoch_ms);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

pub(crate) fn format_filename_stamp(epoch_ms: u64) -> String {
    let (year, month, day, hour, minute, second) = utc_parts(epoch_ms);
    format!("{year:04}-{month:02}-{day:02}_{hour:02}-{minute:02}-{second:02}")
}

fn format_export_filename(epoch_ms: u64) -> String {
    let (year, month, day, _, _, _) = utc_parts(epoch_ms);
    format!("zoku-backup-{year:04}-{month:02}-{day:02}.json")
}

// Implementación estándar FIPS 180-4 SHA-256 en Rust puro para evitar dependencias externas.
pub(crate) fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    let mut state: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(((data.len() + 9 + 63) / 64) * 64);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() + 8) % 64 != 0 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    let mut hex = String::with_capacity(64);
    for word in state {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{word:08x}");
    }
    hex
}

fn write_canonical_json(value: &Value, out: &mut Vec<u8>) -> Result<(), BackupError> {
    match value {
        Value::Null => out.extend_from_slice(b"null"),
        Value::Bool(true) => out.extend_from_slice(b"true"),
        Value::Bool(false) => out.extend_from_slice(b"false"),
        Value::Number(num) => {
            serde_json::to_writer(&mut *out, num).map_err(|e| BackupError::io(e.to_string()))?
        }
        Value::String(text) => {
            serde_json::to_writer(&mut *out, text).map_err(|e| BackupError::io(e.to_string()))?
        }
        Value::Array(items) => {
            out.push(b'[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(b',');
                }
                write_canonical_json(item, out)?;
            }
            out.push(b']');
        }
        Value::Object(map) => {
            let sorted: BTreeMap<&String, &Value> = map.iter().collect();
            out.push(b'{');
            for (idx, (key, val)) in sorted.into_iter().enumerate() {
                if idx > 0 {
                    out.push(b',');
                }
                serde_json::to_writer(&mut *out, key).map_err(|e| BackupError::io(e.to_string()))?;
                out.push(b':');
                write_canonical_json(val, out)?;
            }
            out.push(b'}');
        }
    }
    Ok(())
}

fn canonical_sha256_prefixed(value: &Value) -> Result<String, BackupError> {
    let mut bytes = Vec::new();
    write_canonical_json(value, &mut bytes)?;
    Ok(format!("sha256:{}", sha256_hex(&bytes)))
}

fn build_files_value(
    store: &Map<String, Value>,
    rating_drafts: &Map<String, Value>,
    recent_activity: &RecentActivityDocument,
) -> Result<Value, BackupError> {
    let recent_value = serde_json::to_value(recent_activity)
        .map_err(|error| BackupError::invalid_payload(error.to_string()))?;
    let mut files = Map::new();
    files.insert("store".to_string(), Value::Object(store.clone()));
    files.insert(
        "ratingDrafts".to_string(),
        Value::Object(rating_drafts.clone()),
    );
    files.insert("recentActivity".to_string(), recent_value);
    Ok(Value::Object(files))
}

fn compute_dedup_hash(
    store: &Map<String, Value>,
    rating_drafts: &Map<String, Value>,
    recent_activity: &RecentActivityDocument,
) -> Result<String, BackupError> {
    let mut store_for_dedup = store.clone();
    if let Some(Value::Object(settings)) = store_for_dedup.get_mut("settings") {
        settings.remove("backup");
    }
    let files_value = build_files_value(&store_for_dedup, rating_drafts, recent_activity)?;
    canonical_sha256_prefixed(&files_value)
}

fn compute_summary(
    store: &Map<String, Value>,
    rating_drafts: &Map<String, Value>,
    recent_activity: &RecentActivityDocument,
) -> BackupSummary {
    let my_animes = store.get("myAnimes").and_then(Value::as_object);
    let series_count = my_animes.map_or(0, |map| map.len());
    let mut episode_ratings_count = 0usize;
    let mut series_reviews_count = 0usize;

    if let Some(map) = my_animes {
        for entry in map.values() {
            if let Some(ep_ratings) = entry.get("episodeRatings").and_then(Value::as_object) {
                episode_ratings_count += ep_ratings.len();
            }
            if entry
                .get("seriesReview")
                .and_then(Value::as_str)
                .is_some_and(|text| !text.trim().is_empty())
            {
                series_reviews_count += 1;
            }
        }
    }

    let drafts_count = rating_drafts
        .get("records")
        .and_then(Value::as_array)
        .map_or(0, |items| items.len());

    let recent_activity_count = recent_activity.opened.len() + recent_activity.available.len();
    let folder_path = store
        .get("folderPath")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();

    BackupSummary {
        series_count,
        episode_ratings_count,
        series_reviews_count,
        drafts_count,
        recent_activity_count,
        has_folder_path: !folder_path.is_empty(),
        folder_path,
    }
}

fn has_meaningful_data(store: &Map<String, Value>, drafts: &Map<String, Value>) -> bool {
    let has_animes = store
        .get("myAnimes")
        .and_then(Value::as_object)
        .is_some_and(|map| !map.is_empty());
    let has_drafts = drafts
        .get("records")
        .and_then(Value::as_array)
        .is_some_and(|items| !items.is_empty());
    has_animes || has_drafts
}

fn auto_backup_policy(store: &Map<String, Value>) -> AutoBackupPolicy {
    let backup = store.get("settings").and_then(Value::as_object).and_then(|s| s.get("backup"));
    let freq_str = backup
        .and_then(|b| b.get("frequency"))
        .and_then(Value::as_str)
        .unwrap_or("weekly");
    let enabled = backup
        .and_then(|b| b.get("enabled"))
        .and_then(Value::as_bool)
        .unwrap_or(true)
        && freq_str != "off";
    let frequency = if freq_str == "monthly" {
        BackupFrequency::Monthly
    } else {
        BackupFrequency::Weekly
    };
    AutoBackupPolicy { enabled, frequency }
}

fn default_drafts_map() -> Map<String, Value> {
    let mut map = Map::new();
    map.insert("version".to_string(), Value::from(1));
    map.insert("records".to_string(), Value::Array(Vec::new()));
    map
}

fn read_bounded_bytes(path: &Path, max_bytes: usize) -> Result<Vec<u8>, BackupError> {
    let metadata = fs::metadata(path).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            BackupError::not_found("El archivo de respaldo no existe.")
        } else {
            BackupError::io(format!("No se pudo acceder al respaldo: {error}"))
        }
    })?;
    if !metadata.is_file() {
        return Err(BackupError::invalid_format(
            "La ruta seleccionada no corresponde a un archivo válido.",
        ));
    }
    if metadata.len() > max_bytes as u64 {
        return Err(BackupError::size_limit(
            "El archivo de respaldo supera el tamaño máximo permitido.",
        ));
    }
    let file = File::open(path).map_err(|error| {
        BackupError::io(format!("No se pudo abrir el archivo de respaldo: {error}"))
    })?;
    let mut bytes = Vec::new();
    let mut reader = file.take((max_bytes + 1) as u64);
    reader.read_to_end(&mut bytes).map_err(|error| {
        BackupError::io(format!("No se pudo leer el archivo de respaldo: {error}"))
    })?;
    if bytes.len() > max_bytes {
        return Err(BackupError::size_limit(
            "El archivo de respaldo supera el tamaño máximo permitido.",
        ));
    }
    Ok(bytes)
}

fn parse_and_validate_backup_bytes(bytes: &[u8]) -> Result<ValidatedBackup, BackupError> {
    if bytes.len() > MAX_BACKUP_BYTES {
        return Err(BackupError::size_limit(
            "El archivo de respaldo supera el tamaño máximo permitido.",
        ));
    }
    let root: Map<String, Value> = serde_json::from_slice(bytes).map_err(|error| {
        BackupError::invalid_format(format!("El archivo no es un JSON válido: {error}"))
    })?;

    if root.get("format").and_then(Value::as_str) != Some(BACKUP_FORMAT) {
        return Err(BackupError::invalid_format(
            "El archivo no corresponde a un respaldo válido de Zoku.",
        ));
    }

    let version = root
        .get("version")
        .and_then(Value::as_u64)
        .ok_or_else(|| BackupError::invalid_format("El respaldo no indica una versión válida."))?;
    if version > BACKUP_VERSION {
        return Err(BackupError::unsupported_version(format!(
            "La versión {version} del respaldo requiere una versión más reciente de Zoku."
        )));
    }
    if version != BACKUP_VERSION {
        return Err(BackupError::invalid_format("Versión de respaldo inválida."));
    }

    let files_val = root
        .get("files")
        .ok_or_else(|| BackupError::invalid_format("El respaldo no contiene datos internos."))?;
    let files_obj = files_val
        .as_object()
        .ok_or_else(|| BackupError::invalid_format("La sección files del respaldo es inválida."))?;

    let expected_checksum = root
        .get("checksum")
        .and_then(Value::as_str)
        .ok_or_else(|| BackupError::checksum_mismatch("El respaldo no incluye firma de integridad."))?;
    let actual_checksum = canonical_sha256_prefixed(files_val)?;
    if expected_checksum != actual_checksum {
        return Err(BackupError::checksum_mismatch(
            "La verificación de integridad SHA-256 falló: el archivo fue alterado o está dañado.",
        ));
    }

    let store = files_obj
        .get("store")
        .and_then(Value::as_object)
        .cloned()
        .ok_or_else(|| BackupError::invalid_payload("Falta el almacén principal en el respaldo."))?;
    validate_main(&store).map_err(BackupError::invalid_payload)?;

    let rating_drafts = match files_obj.get("ratingDrafts") {
        None | Some(Value::Null) => default_drafts_map(),
        Some(value) => {
            let map = value
                .as_object()
                .cloned()
                .ok_or_else(|| BackupError::invalid_payload("Formato de borradores inválido."))?;
            validate_drafts(&map).map_err(BackupError::invalid_payload)?;
            map
        }
    };

    let recent_activity: RecentActivityDocument = match files_obj.get("recentActivity") {
        None | Some(Value::Null) => RecentActivityDocument::default(),
        Some(value) => serde_json::from_value(value.clone()).map_err(|error| {
            BackupError::invalid_payload(format!("Actividad reciente inválida en el respaldo: {error}"))
        })?,
    };
    recent_activity
        .validate()
        .map_err(|error| BackupError::invalid_payload(error.message))?;

    let created_at_ms = root
        .get("createdAtMs")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let created_at = root
        .get("createdAt")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format_utc_iso(created_at_ms));
    let reason = root
        .get("reason")
        .and_then(Value::as_str)
        .filter(|r| matches!(*r, "auto" | "manual" | "pre-restore" | "pre-clear"))
        .unwrap_or("manual")
        .to_string();
    let app_version = root
        .get("appVersion")
        .and_then(Value::as_str)
        .unwrap_or("0.0.0")
        .to_string();

    let dedup_hash = match root.get("dedupHash").and_then(Value::as_str) {
        Some(existing) if existing.starts_with("sha256:") => existing.to_string(),
        _ => compute_dedup_hash(&store, &rating_drafts, &recent_activity)?,
    };

    let summary = compute_summary(&store, &rating_drafts, &recent_activity);

    Ok(ValidatedBackup {
        created_at,
        created_at_ms,
        reason,
        app_version,
        dedup_hash,
        summary,
        store,
        rating_drafts,
        recent_activity,
    })
}

fn validate_backup_id(backup_id: &str) -> Result<(), BackupError> {
    if backup_id.is_empty()
        || backup_id.len() > 128
        || !backup_id.ends_with(".json")
        || backup_id.contains("..")
        || !backup_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(BackupError::invalid_format(
            "Identificador de respaldo inválido.",
        ));
    }
    Ok(())
}

fn resolve_local_backup_path(backups_dir: &Path, backup_id: &str) -> Result<PathBuf, BackupError> {
    validate_backup_id(backup_id)?;
    let candidate = backups_dir.join(backup_id);
    if candidate.parent() != Some(backups_dir) {
        return Err(BackupError::invalid_format("Ruta de respaldo fuera de ámbito."));
    }
    Ok(candidate)
}

fn read_store_from_disk(data_dir: &Path) -> Result<Map<String, Value>, BackupError> {
    let path = data_dir.join(STORE_FILE);
    match fs::read(&path) {
        Ok(bytes) => {
            let map: Map<String, Value> = serde_json::from_slice(&bytes)
                .map_err(|error| BackupError::invalid_payload(error.to_string()))?;
            validate_main(&map).map_err(BackupError::invalid_payload)?;
            Ok(map)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Map::new()),
        Err(error) => Err(BackupError::io(format!(
            "No se pudo leer el almacén principal: {error}"
        ))),
    }
}

fn read_drafts_from_disk(data_dir: &Path) -> Result<Map<String, Value>, BackupError> {
    let path = data_dir.join(DRAFT_FILE);
    match fs::read(&path) {
        Ok(bytes) => {
            let map: Map<String, Value> = serde_json::from_slice(&bytes)
                .map_err(|error| BackupError::invalid_payload(error.to_string()))?;
            validate_drafts(&map).map_err(BackupError::invalid_payload)?;
            Ok(map)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(default_drafts_map()),
        Err(error) => Err(BackupError::io(format!(
            "No se pudieron leer los borradores de valoración: {error}"
        ))),
    }
}

fn read_raw_optional_bytes(path: &Path) -> Result<Option<Vec<u8>>, BackupError> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(BackupError::io(format!(
            "No se pudo leer {} para respaldo de seguridad: {error}",
            path.display()
        ))),
    }
}

fn restore_optional_bytes(path: &Path, original: Option<&[u8]>) {
    match original {
        Some(bytes) => {
            let _ = atomic_write(path, bytes);
        }
        None => {
            let _ = fs::remove_file(path);
        }
    }
}

fn build_backup_envelope(
    store: &Map<String, Value>,
    rating_drafts: &Map<String, Value>,
    recent_activity: &RecentActivityDocument,
    app_version: &str,
    reason: &str,
    created_at_ms: u64,
) -> Result<(Vec<u8>, BackupListItem, String), BackupError> {
    let files_value = build_files_value(store, rating_drafts, recent_activity)?;
    let checksum = canonical_sha256_prefixed(&files_value)?;
    let dedup_hash = compute_dedup_hash(store, rating_drafts, recent_activity)?;
    let summary = compute_summary(store, rating_drafts, recent_activity);
    let created_at = format_utc_iso(created_at_ms);

    let mut envelope = Map::new();
    envelope.insert("format".to_string(), Value::String(BACKUP_FORMAT.to_string()));
    envelope.insert("version".to_string(), Value::from(BACKUP_VERSION));
    envelope.insert(
        "appVersion".to_string(),
        Value::String(app_version.to_string()),
    );
    envelope.insert("createdAt".to_string(), Value::String(created_at.clone()));
    envelope.insert("createdAtMs".to_string(), Value::from(created_at_ms));
    envelope.insert("reason".to_string(), Value::String(reason.to_string()));
    envelope.insert("checksum".to_string(), Value::String(checksum.clone()));
    envelope.insert("dedupHash".to_string(), Value::String(dedup_hash.clone()));
    envelope.insert(
        "summary".to_string(),
        serde_json::to_value(&summary).map_err(|e| BackupError::io(e.to_string()))?,
    );
    envelope.insert("files".to_string(), files_value);

    let bytes = serde_json::to_vec(&Value::Object(envelope))
        .map_err(|error| BackupError::io(error.to_string()))?;

    let nonce = BACKUP_NONCE.fetch_add(1, Ordering::Relaxed);
    let suffix_seed = format!("{checksum}:{nonce}");
    let short_hex = &sha256_hex(suffix_seed.as_bytes())[..6];
    let file_name = format!(
        "zoku-backup-{}-{reason}-{short_hex}.json",
        format_filename_stamp(created_at_ms)
    );

    let item = BackupListItem {
        id: file_name.clone(),
        file_name,
        created_at,
        created_at_ms,
        reason: reason.to_string(),
        app_version: app_version.to_string(),
        size_bytes: bytes.len() as u64,
        summary,
    };

    Ok((bytes, item, dedup_hash))
}

struct ScannedLocalBackup {
    item: BackupListItem,
    dedup_hash: String,
    path: PathBuf,
}

fn scan_local_backups(backups_dir: &Path) -> Result<Vec<ScannedLocalBackup>, BackupError> {
    let entries = match fs::read_dir(backups_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => {
            return Err(BackupError::io(format!(
                "No se pudo leer la carpeta de respaldos: {error}"
            )))
        }
    };

    let mut found = Vec::new();
    for entry_res in entries {
        let Ok(entry) = entry_res else {
            continue;
        };
        let path = entry.path();
        let Some(file_name) = path.file_name().and_then(|n| n.to_str()).map(str::to_string) else {
            continue;
        };
        if file_name.ends_with(".tmp") || !file_name.ends_with(".json") {
            continue;
        }
        if validate_backup_id(&file_name).is_err() {
            continue;
        }
        let Ok(bytes) = read_bounded_bytes(&path, MAX_BACKUP_BYTES) else {
            eprintln!("[Backup] Respaldo omitido (ilegible o demasiado grande): {file_name}");
            continue;
        };
        match parse_and_validate_backup_bytes(&bytes) {
            Ok(validated) => {
                found.push(ScannedLocalBackup {
                    item: BackupListItem {
                        id: file_name.clone(),
                        file_name,
                        created_at: validated.created_at,
                        created_at_ms: validated.created_at_ms,
                        reason: validated.reason,
                        app_version: validated.app_version,
                        size_bytes: bytes.len() as u64,
                        summary: validated.summary,
                    },
                    dedup_hash: validated.dedup_hash,
                    path,
                });
            }
            Err(error) => {
                eprintln!("[Backup] Respaldo omitido ({file_name}): {}", error.message);
            }
        }
    }

    found.sort_by(|a, b| {
        b.item
            .created_at_ms
            .cmp(&a.item.created_at_ms)
            .then_with(|| b.item.file_name.cmp(&a.item.file_name))
    });

    Ok(found)
}

fn prune_backups_in_dir(
    backups_dir: &Path,
    category: &str,
    keep: usize,
) -> Result<(), BackupError> {
    let entries = scan_local_backups(backups_dir)?;
    let matching: Vec<ScannedLocalBackup> = entries
        .into_iter()
        .filter(|entry| match category {
            "auto" => entry.item.reason == "auto",
            "safety" => matches!(entry.item.reason.as_str(), "pre-restore" | "pre-clear"),
            _ => false,
        })
        .collect();

    for stale in matching.into_iter().skip(keep) {
        if let Err(error) = fs::remove_file(&stale.path) {
            eprintln!(
                "[Backup] No se pudo rotar el respaldo antiguo {}: {error}",
                stale.item.file_name
            );
        }
    }
    Ok(())
}

fn write_backup_to_dir(
    backups_dir: &Path,
    store: &Map<String, Value>,
    rating_drafts: &Map<String, Value>,
    recent_activity: &RecentActivityDocument,
    app_version: &str,
    reason: &str,
    created_at_ms: u64,
    auto_keep: usize,
) -> Result<BackupListItem, BackupError> {
    let (bytes, item, _) = build_backup_envelope(
        store,
        rating_drafts,
        recent_activity,
        app_version,
        reason,
        created_at_ms,
    )?;
    let target = resolve_local_backup_path(backups_dir, &item.file_name)?;
    atomic_write(&target, &bytes).map_err(BackupError::io)?;

    match reason {
        "auto" => prune_backups_in_dir(backups_dir, "auto", auto_keep)?,
        "pre-restore" | "pre-clear" => prune_backups_in_dir(backups_dir, "safety", SAFETY_KEEP)?,
        _ => {}
    }

    Ok(item)
}

fn run_scheduled_backup_at(
    backups_dir: &Path,
    store: &Map<String, Value>,
    rating_drafts: &Map<String, Value>,
    recent_activity: &RecentActivityDocument,
    app_version: &str,
    now_ms: u64,
) -> Result<ScheduledBackupResult, BackupError> {
    let policy = auto_backup_policy(store);
    if !policy.enabled {
        return Ok(ScheduledBackupResult {
            status: "disabled".to_string(),
            backup: None,
        });
    }
    if !has_meaningful_data(store, rating_drafts) {
        return Ok(ScheduledBackupResult {
            status: "empty".to_string(),
            backup: None,
        });
    }

    let (interval_ms, keep) = match policy.frequency {
        BackupFrequency::Weekly => (WEEKLY_INTERVAL_MS, WEEKLY_KEEP),
        BackupFrequency::Monthly => (MONTHLY_INTERVAL_MS, MONTHLY_KEEP),
    };

    let existing = scan_local_backups(backups_dir)?;
    if let Some(latest_auto) = existing.into_iter().find(|item| item.item.reason == "auto") {
        if now_ms.saturating_sub(latest_auto.item.created_at_ms) < interval_ms {
            return Ok(ScheduledBackupResult {
                status: "not_due".to_string(),
                backup: None,
            });
        }
        let current_dedup_hash = compute_dedup_hash(store, rating_drafts, recent_activity)?;
        if latest_auto.dedup_hash == current_dedup_hash {
            return Ok(ScheduledBackupResult {
                status: "unchanged".to_string(),
                backup: None,
            });
        }
    }

    let item = write_backup_to_dir(
        backups_dir,
        store,
        rating_drafts,
        recent_activity,
        app_version,
        "auto",
        now_ms,
        keep,
    )?;

    Ok(ScheduledBackupResult {
        status: "created".to_string(),
        backup: Some(item),
    })
}

fn restore_from_bytes_at(
    data_dir: &Path,
    backups_dir: &Path,
    backup_bytes: &[u8],
    live_store: Option<&Map<String, Value>>,
    app_version: &str,
    now_ms: u64,
) -> Result<(Option<String>, ValidatedBackup), BackupError> {
    let validated = parse_and_validate_backup_bytes(backup_bytes)?;

    let store_path = data_dir.join(STORE_FILE);
    let drafts_path = data_dir.join(DRAFT_FILE);
    let activity_path = data_dir.join(RECENT_ACTIVITY_FILE);

    let prev_store_bytes = read_raw_optional_bytes(&store_path)?;
    let prev_drafts_bytes = read_raw_optional_bytes(&drafts_path)?;
    let prev_activity_bytes = read_raw_optional_bytes(&activity_path)?;

    let current_store = match live_store {
        Some(doc) => doc.clone(),
        None => read_store_from_disk(data_dir).unwrap_or_default(),
    };
    let current_drafts = read_drafts_from_disk(data_dir).unwrap_or_else(|_| default_drafts_map());
    let current_activity = read_recent_activity_readonly_at(data_dir).unwrap_or_default();

    let safety_backup_id = if has_meaningful_data(&current_store, &current_drafts) {
        let item = write_backup_to_dir(
            backups_dir,
            &current_store,
            &current_drafts,
            &current_activity,
            app_version,
            "pre-restore",
            now_ms,
            SAFETY_KEEP,
        )
        .map_err(|error| {
            BackupError::safety_backup_failed(format!(
                "No se pudo crear el respaldo de seguridad previo: {}",
                error.message
            ))
        })?;
        Some(item.id)
    } else {
        None
    };

    let restored_store_bytes = serde_json::to_vec(&validated.store)
        .map_err(|error| BackupError::io(error.to_string()))?;
    let restored_drafts_bytes = serde_json::to_vec(&validated.rating_drafts)
        .map_err(|error| BackupError::io(error.to_string()))?;

    atomic_write(&store_path, &restored_store_bytes).map_err(BackupError::io)?;

    if let Err(error) = atomic_write(&drafts_path, &restored_drafts_bytes) {
        restore_optional_bytes(&store_path, prev_store_bytes.as_deref());
        return Err(BackupError::io(error));
    }

    if let Err(error) = write_recent_activity_at(data_dir, &validated.recent_activity) {
        restore_optional_bytes(&store_path, prev_store_bytes.as_deref());
        restore_optional_bytes(&drafts_path, prev_drafts_bytes.as_deref());
        restore_optional_bytes(&activity_path, prev_activity_bytes.as_deref());
        return Err(BackupError::io(error.message));
    }

    Ok((safety_backup_id, validated))
}

fn app_dirs<R: Runtime>(app: &AppHandle<R>) -> Result<(PathBuf, PathBuf), BackupError> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| BackupError::io(error.to_string()))?;
    let backups_dir = data_dir.join(BACKUPS_DIR_NAME);
    Ok((data_dir, backups_dir))
}

fn read_snapshot_from_sources(
    data_dir: &Path,
    live_store: Option<&Map<String, Value>>,
) -> Result<(Map<String, Value>, Map<String, Value>, RecentActivityDocument), BackupError> {
    let store = match live_store {
        Some(doc) => {
            validate_main(doc).map_err(BackupError::invalid_payload)?;
            doc.clone()
        }
        None => read_store_from_disk(data_dir)?,
    };
    let drafts = read_drafts_from_disk(data_dir).unwrap_or_else(|error| {
        eprintln!(
            "[Backup] Borradores omitidos por error de lectura: {}",
            error.message
        );
        default_drafts_map()
    });
    let activity = read_recent_activity_readonly_at(data_dir).unwrap_or_else(|error| {
        eprintln!(
            "[Backup] Actividad reciente omitida por error de lectura: {}",
            error.message
        );
        RecentActivityDocument::default()
    });

    Ok((store, drafts, activity))
}

fn read_live_snapshot<R: Runtime>(
    app: &AppHandle<R>,
    data_dir: &Path,
) -> Result<(Map<String, Value>, Map<String, Value>, RecentActivityDocument), BackupError> {
    let app_store = app.state::<AppStoreState>();
    let doc_guard = app_store
        .lock_document()
        .map_err(|_| BackupError::busy("El almacén principal no está disponible."))?;
    let _drafts_guard = app_store
        .lock_drafts()
        .map_err(|_| BackupError::busy("Los borradores no están disponibles."))?;
    let activity_state = app.state::<RecentActivityState>();
    let activity_io = activity_state.io_lock();
    let _activity_guard = activity_io
        .lock()
        .map_err(|_| BackupError::busy("El registro de actividad no está disponible."))?;

    read_snapshot_from_sources(data_dir, doc_guard.as_ref())
}

#[tauri::command]
pub(crate) async fn list_backups(app: AppHandle) -> Result<Vec<BackupListItem>, BackupError> {
    tauri::async_runtime::spawn_blocking(move || {
        let backup_state = app.state::<BackupState>();
        let _op_guard = backup_state
            .op_lock
            .lock()
            .map_err(|_| BackupError::busy("El servicio de respaldos está ocupado."))?;
        let (_, backups_dir) = app_dirs(&app)?;
        let scanned = scan_local_backups(&backups_dir)?;
        Ok(scanned.into_iter().map(|entry| entry.item).collect())
    })
    .await
    .map_err(|error| BackupError::io(error.to_string()))?
}

#[tauri::command]
pub(crate) async fn create_backup(
    app: AppHandle,
    reason: String,
) -> Result<Option<BackupListItem>, BackupError> {
    if reason != "manual" && reason != "pre-clear" {
        return Err(BackupError::invalid_format("Motivo de respaldo no admitido."));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let backup_state = app.state::<BackupState>();
        let _op_guard = backup_state
            .op_lock
            .lock()
            .map_err(|_| BackupError::busy("El servicio de respaldos está ocupado."))?;
        let (data_dir, backups_dir) = app_dirs(&app)?;
        let (store, drafts, activity) = read_live_snapshot(&app, &data_dir)?;
        if reason == "pre-clear" && !has_meaningful_data(&store, &drafts) {
            return Ok(None);
        }
        let app_version = app.package_info().version.to_string();
        let item = write_backup_to_dir(
            &backups_dir,
            &store,
            &drafts,
            &activity,
            &app_version,
            &reason,
            now_epoch_ms(),
            SAFETY_KEEP,
        )?;
        Ok(Some(item))
    })
    .await
    .map_err(|error| BackupError::io(error.to_string()))?
}

#[tauri::command]
pub(crate) async fn run_scheduled_backup_if_due(
    app: AppHandle,
) -> Result<ScheduledBackupResult, BackupError> {
    tauri::async_runtime::spawn_blocking(move || {
        let backup_state = app.state::<BackupState>();
        let _op_guard = backup_state
            .op_lock
            .lock()
            .map_err(|_| BackupError::busy("El servicio de respaldos está ocupado."))?;
        let (data_dir, backups_dir) = app_dirs(&app)?;
        let (store, drafts, activity) = read_live_snapshot(&app, &data_dir)?;
        let app_version = app.package_info().version.to_string();
        run_scheduled_backup_at(
            &backups_dir,
            &store,
            &drafts,
            &activity,
            &app_version,
            now_epoch_ms(),
        )
    })
    .await
    .map_err(|error| BackupError::io(error.to_string()))?
}

#[tauri::command]
pub(crate) async fn export_backup_file(
    app: AppHandle,
) -> Result<Option<ExportBackupResult>, BackupError> {
    let default_name = format_export_filename(now_epoch_ms());
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut builder = app
        .dialog()
        .file()
        .set_file_name(&default_name)
        .add_filter("JSON", &["json"]);

    if let Some(window) = app.get_webview_window("main") {
        builder = builder.set_parent(&window);
    }

    builder.save_file(move |selected| {
        let _ = tx.send(selected);
    });

    let selected = rx
        .await
        .map_err(|error| BackupError::io(error.to_string()))?;
    let Some(file_path) = selected else {
        return Ok(None);
    };

    let target_raw = file_path
        .into_path()
        .map_err(|error| BackupError::io(error.to_string()))?;
    let target_path = if target_raw.extension().is_none() {
        target_raw.with_extension("json")
    } else {
        target_raw
    };

    tauri::async_runtime::spawn_blocking(move || {
        let backup_state = app.state::<BackupState>();
        let _op_guard = backup_state
            .op_lock
            .lock()
            .map_err(|_| BackupError::busy("El servicio de respaldos está ocupado."))?;
        let (data_dir, _) = app_dirs(&app)?;
        let (store, drafts, activity) = read_live_snapshot(&app, &data_dir)?;
        let app_version = app.package_info().version.to_string();
        let (bytes, item, _) = build_backup_envelope(
            &store,
            &drafts,
            &activity,
            &app_version,
            "manual",
            now_epoch_ms(),
        )?;
        atomic_write(&target_path, &bytes).map_err(BackupError::io)?;

        let file_name = target_path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(&item.file_name)
            .to_string();

        Ok(Some(ExportBackupResult {
            path: target_path.to_string_lossy().into_owned(),
            file_name,
            size_bytes: item.size_bytes,
            created_at: item.created_at,
            summary: item.summary,
        }))
    })
    .await
    .map_err(|error| BackupError::io(error.to_string()))?
}

fn build_inspection(
    source: &str,
    backup_id: Option<String>,
    file_path: Option<String>,
    file_name: String,
    size_bytes: u64,
    validated: ValidatedBackup,
) -> BackupInspection {
    let folder_path_exists =
        validated.summary.has_folder_path && Path::new(&validated.summary.folder_path).is_dir();
    BackupInspection {
        source: source.to_string(),
        backup_id,
        file_path,
        file_name,
        created_at: validated.created_at,
        created_at_ms: validated.created_at_ms,
        reason: validated.reason,
        app_version: validated.app_version,
        size_bytes,
        summary: validated.summary,
        folder_path_exists,
    }
}

#[tauri::command]
pub(crate) async fn inspect_local_backup(
    app: AppHandle,
    backup_id: String,
) -> Result<BackupInspection, BackupError> {
    tauri::async_runtime::spawn_blocking(move || {
        let backup_state = app.state::<BackupState>();
        let _op_guard = backup_state
            .op_lock
            .lock()
            .map_err(|_| BackupError::busy("El servicio de respaldos está ocupado."))?;
        let (_, backups_dir) = app_dirs(&app)?;
        let path = resolve_local_backup_path(&backups_dir, &backup_id)?;
        let bytes = read_bounded_bytes(&path, MAX_BACKUP_BYTES)?;
        let size_bytes = bytes.len() as u64;
        let validated = parse_and_validate_backup_bytes(&bytes)?;
        Ok(build_inspection(
            "local",
            Some(backup_id.clone()),
            None,
            backup_id,
            size_bytes,
            validated,
        ))
    })
    .await
    .map_err(|error| BackupError::io(error.to_string()))?
}

#[tauri::command]
pub(crate) async fn pick_and_inspect_backup_file(
    app: AppHandle,
) -> Result<Option<BackupInspection>, BackupError> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut builder = app.dialog().file().add_filter("JSON", &["json"]);

    if let Some(window) = app.get_webview_window("main") {
        builder = builder.set_parent(&window);
    }

    builder.pick_file(move |selected| {
        let _ = tx.send(selected);
    });

    let selected = rx
        .await
        .map_err(|error| BackupError::io(error.to_string()))?;
    let Some(file_path) = selected else {
        return Ok(None);
    };
    let target_path = file_path
        .into_path()
        .map_err(|error| BackupError::io(error.to_string()))?;

    tauri::async_runtime::spawn_blocking(move || {
        let bytes = read_bounded_bytes(&target_path, MAX_BACKUP_BYTES)?;
        let size_bytes = bytes.len() as u64;
        let validated = parse_and_validate_backup_bytes(&bytes)?;
        let file_name = target_path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("backup.json")
            .to_string();
        let path_str = target_path.to_string_lossy().into_owned();
        Ok(Some(build_inspection(
            "external",
            None,
            Some(path_str),
            file_name,
            size_bytes,
            validated,
        )))
    })
    .await
    .map_err(|error| BackupError::io(error.to_string()))?
}

#[tauri::command]
pub(crate) async fn restore_backup(
    app: AppHandle,
    source: RestoreSource,
) -> Result<RestoreBackupResult, BackupError> {
    tauri::async_runtime::spawn_blocking(move || {
        let (safety_backup_id, validated) = {
            let backup_state = app.state::<BackupState>();
            let _op_guard = backup_state
                .op_lock
                .lock()
                .map_err(|_| BackupError::busy("El servicio de respaldos está ocupado."))?;
            let (data_dir, backups_dir) = app_dirs(&app)?;

            let target_path = match &source {
                RestoreSource::Local { backup_id } => {
                    resolve_local_backup_path(&backups_dir, backup_id)?
                }
                RestoreSource::External { path } => PathBuf::from(path),
            };
            let backup_bytes = read_bounded_bytes(&target_path, MAX_BACKUP_BYTES)?;

            let app_store = app.state::<AppStoreState>();
            let mut doc_guard = app_store
                .lock_document()
                .map_err(|_| BackupError::busy("El almacén principal no está disponible."))?;
            let _drafts_guard = app_store
                .lock_drafts()
                .map_err(|_| BackupError::busy("Los borradores no están disponibles."))?;
            let activity_state = app.state::<RecentActivityState>();
            let activity_io = activity_state.io_lock();
            let _activity_guard = activity_io
                .lock()
                .map_err(|_| BackupError::busy("El registro de actividad no está disponible."))?;

            let app_version = app.package_info().version.to_string();
            let (safety_backup_id, validated) = restore_from_bytes_at(
                &data_dir,
                &backups_dir,
                &backup_bytes,
                doc_guard.as_ref(),
                &app_version,
                now_epoch_ms(),
            )?;

            let exit_on_close = crate::settings_exit::exits_on_close(validated.store.get("settings"));
            *doc_guard = Some(validated.store.clone());
            app_store.set_exit_on_close(exit_on_close);

            (safety_backup_id, validated)
        };

        let _ = crate::secure_fs::reset_library_scope(&app.state::<crate::secure_fs::LibraryState>());
        let _ = clear_seasonal_cache_sync(&app);
        let restored_lang = crate::app_store::ui_language(&app);
        if let Ok(menu) = crate::tray::build_tray_menu(&app, &restored_lang) {
            if let Some(tray) = app.tray_by_id("main-tray") {
                let _ = tray.set_menu(Some(menu));
            }
        }

        let restored_folder_path = validated.summary.folder_path.clone();
        let folder_path_exists =
            validated.summary.has_folder_path && Path::new(&restored_folder_path).is_dir();

        Ok(RestoreBackupResult {
            safety_backup_id,
            summary: validated.summary,
            restored_folder_path,
            folder_path_exists,
        })
    })
    .await
    .map_err(|error| BackupError::io(error.to_string()))?
}

#[tauri::command]
pub(crate) async fn delete_local_backup(
    app: AppHandle,
    backup_id: String,
) -> Result<(), BackupError> {
    tauri::async_runtime::spawn_blocking(move || {
        let backup_state = app.state::<BackupState>();
        let _op_guard = backup_state
            .op_lock
            .lock()
            .map_err(|_| BackupError::busy("El servicio de respaldos está ocupado."))?;
        let (_, backups_dir) = app_dirs(&app)?;
        let path = resolve_local_backup_path(&backups_dir, &backup_id)?;
        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                Err(BackupError::not_found("El respaldo ya no existe."))
            }
            Err(error) => Err(BackupError::io(format!(
                "No se pudo eliminar el respaldo: {error}"
            ))),
        }
    })
    .await
    .map_err(|error| BackupError::io(error.to_string()))?
}

#[tauri::command]
pub(crate) async fn open_backups_folder(app: AppHandle) -> Result<(), BackupError> {
    let (_, backups_dir) = app_dirs(&app)?;
    let backups_dir = tauri::async_runtime::spawn_blocking(move || {
        fs::create_dir_all(&backups_dir).map_err(|error| {
            BackupError::io(format!(
                "No se pudo preparar la carpeta de respaldos: {error}"
            ))
        })?;
        Ok::<PathBuf, BackupError>(backups_dir)
    })
    .await
    .map_err(|error| BackupError::io(error.to_string()))??;

    app.opener()
        .open_path(backups_dir.to_string_lossy(), None::<&str>)
        .map_err(|error| BackupError::io(format!("No se pudo abrir la carpeta: {error}")))
}

// Exposición controlada para las pruebas unitarias de la misma crate.
#[cfg(test)]
mod tests {
    use super::*;
    use crate::recent_activity::{
        read_document_at as read_recent_activity_at, ActivityEntry, ClearedRoots,
    };
    use serde_json::json;

    fn temp_test_dir(label: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "zoku-backup-test-{}-{}-{}",
            std::process::id(),
            label,
            unique
        ));
        fs::create_dir_all(&dir).expect("crear carpeta temporal");
        dir
    }

    fn sample_store(title: &str, frequency: &str, enabled: bool) -> Map<String, Value> {
        let mut map = Map::new();
        map.insert("folderPath".to_string(), json!("D:/Anime"));
        map.insert(
            "myAnimes".to_string(),
            json!({
                "1": {
                    "id": 1,
                    "title": title,
                    "episodesWatched": 5,
                    "seriesReview": "Excelente serie",
                    "episodeRatings": {
                        "1": { "score": 9.0, "criteria": {} }
                    }
                }
            }),
        );
        map.insert("localFiles".to_string(), json!({}));
        map.insert("inboxItems".to_string(), json!([]));
        map.insert(
            "settings".to_string(),
            json!({
                "uiLanguage": "es",
                "backup": { "enabled": enabled, "frequency": frequency }
            }),
        );
        map
    }

    fn sample_drafts(count: usize) -> Map<String, Value> {
        let records: Vec<Value> = (0..count)
            .map(|i| {
                json!({
                    "animeId": "1",
                    "kind": "series",
                    "target": "review",
                    "baseline": { "review": "" },
                    "snapshot": { "review": format!("Borrador {i}") }
                })
            })
            .collect();
        let mut map = Map::new();
        map.insert("version".to_string(), json!(1));
        map.insert("records".to_string(), Value::Array(records));
        map
    }

    fn sample_activity() -> RecentActivityDocument {
        RecentActivityDocument {
            version: 1,
            opened: vec![ActivityEntry {
                root_key: "d:/anime".to_string(),
                relative_path: "show/ep01.mkv".to_string(),
                file_name: "ep01.mkv".to_string(),
                at: 1_700_000_000_000,
                anime_id: Some("1".to_string()),
                episode_number: Some(1.0),
            }],
            available: Vec::new(),
            baseline: None,
            cleared: ClearedRoots {
                opened: Vec::new(),
                available: Vec::new(),
            },
        }
    }

    #[test]
    fn sha256_matches_nist_test_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn formats_utc_iso_and_filename_stamps_accurately() {
        assert_eq!(format_utc_iso(0), "1970-01-01T00:00:00Z");
        assert_eq!(
            format_utc_iso(1_796_687_700_000),
            "2026-12-07T23:55:00Z"
        );
        assert_eq!(
            format_filename_stamp(1_796_687_700_000),
            "2026-12-07_23-55-00"
        );
    }

    #[test]
    fn canonical_hash_is_invariant_to_json_key_order() {
        let a = json!({ "b": 1, "a": { "y": true, "x": [1, 2] } });
        let b = json!({ "a": { "x": [1, 2], "y": true }, "b": 1 });
        assert_eq!(
            canonical_sha256_prefixed(&a).unwrap(),
            canonical_sha256_prefixed(&b).unwrap()
        );
    }

    #[test]
    fn roundtrip_create_list_inspect_and_restore_with_pre_restore() {
        let root = temp_test_dir("roundtrip");
        let data_dir = root.join("data");
        let backups_dir = data_dir.join("backups");
        fs::create_dir_all(&data_dir).unwrap();

        let original_store = sample_store("Cowboy Bebop", "weekly", true);
        let original_drafts = sample_drafts(1);
        let original_activity = sample_activity();

        let created = write_backup_to_dir(
            &backups_dir,
            &original_store,
            &original_drafts,
            &original_activity,
            "1.1.0",
            "manual",
            1_796_687_700_000,
            WEEKLY_KEEP,
        )
        .expect("crear respaldo manual");

        assert_eq!(created.summary.series_count, 1);
        assert_eq!(created.summary.episode_ratings_count, 1);
        assert_eq!(created.summary.series_reviews_count, 1);
        assert_eq!(created.summary.drafts_count, 1);
        assert_eq!(created.summary.recent_activity_count, 1);

        let listed = scan_local_backups(&backups_dir).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].item.id, created.id);

        // Escribir datos nuevos vivos antes de restaurar para verificar pre-restore y reemplazo real.
        let modified_store = sample_store("Modified Show", "monthly", true);
        let modified_drafts = sample_drafts(0);
        atomic_write(
            &data_dir.join(STORE_FILE),
            &serde_json::to_vec(&modified_store).unwrap(),
        )
        .unwrap();
        atomic_write(
            &data_dir.join(DRAFT_FILE),
            &serde_json::to_vec(&modified_drafts).unwrap(),
        )
        .unwrap();

        let backup_bytes = fs::read(backups_dir.join(&created.id)).unwrap();
        let (safety_id, restored) = restore_from_bytes_at(
            &data_dir,
            &backups_dir,
            &backup_bytes,
            Some(&modified_store),
            "1.1.0",
            1_796_690_000_000,
        )
        .expect("restaurar respaldo");

        assert!(safety_id.is_some());
        assert_eq!(restored.summary.series_count, 1);

        let disk_store = read_store_from_disk(&data_dir).unwrap();
        assert_eq!(disk_store["myAnimes"]["1"]["title"], "Cowboy Bebop");
        let disk_drafts = read_drafts_from_disk(&data_dir).unwrap();
        assert_eq!(disk_drafts["records"].as_array().unwrap().len(), 1);
        let disk_activity = read_recent_activity_at(&data_dir).unwrap();
        assert_eq!(disk_activity.opened.len(), 1);

        let after_restore = scan_local_backups(&backups_dir).unwrap();
        assert!(after_restore.iter().any(|b| b.item.reason == "pre-restore"));

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn rejects_corrupted_checksum_future_version_invalid_payload_size_and_traversal() {
        let store = sample_store("Trigun", "weekly", true);
        let drafts = sample_drafts(0);
        let activity = sample_activity();
        let (bytes, _, _) =
            build_backup_envelope(&store, &drafts, &activity, "1.1.0", "manual", 1_796_687_700_000)
                .unwrap();

        let mut parsed: Value = serde_json::from_slice(&bytes).unwrap();
        parsed["files"]["store"]["folderPath"] = json!("E:/Tampered");
        let tampered_bytes = serde_json::to_vec(&parsed).unwrap();
        assert_eq!(
            parse_and_validate_backup_bytes(&tampered_bytes).unwrap_err().code,
            "checksum_mismatch"
        );

        let mut future: Value = serde_json::from_slice(&bytes).unwrap();
        future["version"] = json!(99);
        assert_eq!(
            parse_and_validate_backup_bytes(&serde_json::to_vec(&future).unwrap())
                .unwrap_err()
                .code,
            "unsupported_version"
        );

        assert_eq!(
            parse_and_validate_backup_bytes(b"not-json").unwrap_err().code,
            "invalid_format"
        );

        let mut invalid_store = sample_store("X", "weekly", true);
        invalid_store.insert("myAnimes".to_string(), json!([]));
        let bad_files = json!({
            "store": invalid_store,
            "ratingDrafts": drafts,
            "recentActivity": activity,
        });
        let bad_checksum = canonical_sha256_prefixed(&bad_files).unwrap();
        let bad_payload = json!({
            "format": BACKUP_FORMAT,
            "version": BACKUP_VERSION,
            "checksum": bad_checksum,
            "files": bad_files,
        });
        assert_eq!(
            parse_and_validate_backup_bytes(&serde_json::to_vec(&bad_payload).unwrap())
                .unwrap_err()
                .code,
            "invalid_payload"
        );

        let root = temp_test_dir("traversal");
        assert_eq!(
            resolve_local_backup_path(&root, "../zoku-data.json").unwrap_err().code,
            "invalid_format"
        );
        assert_eq!(
            resolve_local_backup_path(&root, "dir/file.json").unwrap_err().code,
            "invalid_format"
        );
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn scheduled_backup_respects_disabled_empty_interval_and_dedup() {
        let root = temp_test_dir("scheduled");
        let backups_dir = root.join("backups");
        let drafts = sample_drafts(0);
        let activity = sample_activity();

        let disabled_store = sample_store("A", "weekly", false);
        assert_eq!(
            run_scheduled_backup_at(&backups_dir, &disabled_store, &drafts, &activity, "1.1.0", 1_000_000)
                .unwrap()
                .status,
            "disabled"
        );

        let mut empty_store = sample_store("A", "weekly", true);
        empty_store.insert("myAnimes".to_string(), json!({}));
        assert_eq!(
            run_scheduled_backup_at(&backups_dir, &empty_store, &drafts, &activity, "1.1.0", 1_000_000)
                .unwrap()
                .status,
            "empty"
        );

        let t0 = 1_796_000_000_000;
        let weekly_store = sample_store("A", "weekly", true);
        let first = run_scheduled_backup_at(&backups_dir, &weekly_store, &drafts, &activity, "1.1.0", t0).unwrap();
        assert_eq!(first.status, "created");

        // Antes de 7 días -> not_due.
        let before_due = run_scheduled_backup_at(
            &backups_dir,
            &weekly_store,
            &drafts,
            &activity,
            "1.1.0",
            t0 + 3 * 86_400_000,
        )
        .unwrap();
        assert_eq!(before_due.status, "not_due");

        // Pasados 7 días pero sólo cambió settings.backup -> unchanged.
        let mut only_backup_setting_changed = sample_store("A", "monthly", true);
        only_backup_setting_changed["settings"]["backup"]["frequency"] = json!("weekly");
        let unchanged = run_scheduled_backup_at(
            &backups_dir,
            &only_backup_setting_changed,
            &drafts,
            &activity,
            "1.1.0",
            t0 + WEEKLY_INTERVAL_MS + 1000,
        )
        .unwrap();
        assert_eq!(unchanged.status, "unchanged");

        // Pasados 7 días con cambio real -> created.
        let changed_store = sample_store("B", "weekly", true);
        let created_again = run_scheduled_backup_at(
            &backups_dir,
            &changed_store,
            &drafts,
            &activity,
            "1.1.0",
            t0 + WEEKLY_INTERVAL_MS + 2000,
        )
        .unwrap();
        assert_eq!(created_again.status, "created");

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn prunes_auto_and_safety_backups_while_preserving_manual() {
        let root = temp_test_dir("prune");
        let backups_dir = root.join("backups");
        let store = sample_store("Show", "weekly", true);
        let drafts = sample_drafts(0);
        let activity = sample_activity();

        // 2 manuales que nunca deben borrarse
        for i in 0..2 {
            write_backup_to_dir(
                &backups_dir,
                &store,
                &drafts,
                &activity,
                "1.1.0",
                "manual",
                1_700_000_000_000 + i * 1000,
                WEEKLY_KEEP,
            )
            .unwrap();
        }
        // 10 automáticos semanales -> debe conservar 8
        for i in 0..10 {
            write_backup_to_dir(
                &backups_dir,
                &store,
                &drafts,
                &activity,
                "1.1.0",
                "auto",
                1_700_100_000_000 + i * 1000,
                WEEKLY_KEEP,
            )
            .unwrap();
        }
        // 7 de seguridad -> debe conservar 5
        for i in 0..7 {
            let reason = if i % 2 == 0 { "pre-restore" } else { "pre-clear" };
            write_backup_to_dir(
                &backups_dir,
                &store,
                &drafts,
                &activity,
                "1.1.0",
                reason,
                1_700_200_000_000 + i * 1000,
                SAFETY_KEEP,
            )
            .unwrap();
        }

        let remaining = scan_local_backups(&backups_dir).unwrap();
        let manuals = remaining.iter().filter(|b| b.item.reason == "manual").count();
        let autos = remaining.iter().filter(|b| b.item.reason == "auto").count();
        let safeties = remaining
            .iter()
            .filter(|b| matches!(b.item.reason.as_str(), "pre-restore" | "pre-clear"))
            .count();

        assert_eq!(manuals, 2);
        assert_eq!(autos, WEEKLY_KEEP);
        assert_eq!(safeties, SAFETY_KEEP);

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn snapshot_tolerates_corrupt_auxiliary_files_without_creating_corrupt_copies() {
        let root = temp_test_dir("corrupt_aux");
        let backups_dir = root.join("backups");
        let store = sample_store("Intact Series", "weekly", true);
        fs::write(root.join(STORE_FILE), serde_json::to_vec(&store).unwrap()).unwrap();
        fs::write(root.join(DRAFT_FILE), b"{not valid json").unwrap();
        fs::write(root.join(RECENT_ACTIVITY_FILE), b"{corrupt activity").unwrap();

        let (snap_store, snap_drafts, snap_activity) =
            read_snapshot_from_sources(&root, None).unwrap();
        assert_eq!(snap_store.get("folderPath"), store.get("folderPath"));
        assert_eq!(snap_drafts, default_drafts_map());
        assert!(snap_activity.opened.is_empty());
        assert!(snap_activity.available.is_empty());

        let item = write_backup_to_dir(
            &backups_dir,
            &snap_store,
            &snap_drafts,
            &snap_activity,
            "1.2.0",
            "pre-clear",
            1_700_300_000_000,
            SAFETY_KEEP,
        )
        .unwrap();
        assert_eq!(item.summary.series_count, 1);

        let corrupt_copies: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".corrupt"))
            .collect();
        assert!(corrupt_copies.is_empty());

        fs::remove_dir_all(&root).ok();
    }
}
