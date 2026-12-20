use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::RwLock;
use uuid::Uuid;

use crate::plugins::{is_plugin_installed, validate_external_url_with_dns};
use crate::AppState;

pub const SENDSPIN_PLUGIN_ID: &str = "sendspin";
const PAIRED_DEVICES_FILE: &str = "paired_devices.json";
const ALLOWED_STREAM_FORMATS: &[&str] = &["flac", "pcm", "opus"];
const ALLOWED_STREAM_STATES: &[&str] = &["playing", "paused", "stopped"];

/// Paired SendSpin speaker descriptor (pure metadata; no active socket when idle).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SendSpinDevice {
    pub id: String,
    pub name: String,
    #[serde(default = "default_model")]
    pub model: String,
    #[serde(default = "default_codecs")]
    pub codec_support: Vec<String>,
    pub paired: bool,
    pub pairing_protocol: String,
    pub pairing_token_id: String,
    pub paired_at: String,
}

fn default_model() -> String {
    "SendSpin Speaker".to_string()
}

fn default_codecs() -> Vec<String> {
    vec!["flac".to_string(), "pcm".to_string()]
}

/// Active FLAC/PCM playback handoff state for a paired SendSpin speaker.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SendSpinStreamSession {
    pub device_id: String,
    #[serde(default)]
    pub track_id: Option<String>,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub track_url: String,
    pub format: String,
    pub sample_rate_hz: u32,
    pub bit_depth: u8,
    pub position_ms: u64,
    pub state: String,
    pub updated_at: String,
}

/// Response for `GET /api/v1/sendspin/devices`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SendSpinDevicesResponse {
    pub enabled: bool,
    pub devices: Vec<SendSpinDevice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_stream: Option<SendSpinStreamSession>,
}

/// Request for `POST /api/v1/sendspin/pair`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendSpinPairRequest {
    pub device_id: String,
    pub device_name: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub codec_support: Option<Vec<String>>,
}

/// Response for `POST /api/v1/sendspin/pair`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SendSpinPairResponse {
    pub paired: bool,
    pub device: SendSpinDevice,
}

/// Request for `POST /api/v1/sendspin/stream`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendSpinStreamRequest {
    pub device_id: String,
    #[serde(default)]
    pub track_id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub album: String,
    pub track_url: String,
    #[serde(default = "default_stream_format")]
    pub format: String,
    #[serde(default = "default_sample_rate")]
    pub sample_rate_hz: u32,
    #[serde(default = "default_bit_depth")]
    pub bit_depth: u8,
    #[serde(default)]
    pub position_ms: u64,
    #[serde(default = "default_stream_state")]
    pub state: String,
}

fn default_stream_format() -> String {
    "flac".to_string()
}

fn default_sample_rate() -> u32 {
    44_100
}

fn default_bit_depth() -> u8 {
    16
}

fn default_stream_state() -> String {
    "playing".to_string()
}

/// Response for `POST /api/v1/sendspin/stream`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SendSpinStreamResponse {
    pub ok: bool,
    pub session: SendSpinStreamSession,
}

#[derive(Default)]
struct SendSpinInner {
    loaded_from_disk: bool,
    devices: HashMap<String, SendSpinDevice>,
    active_stream: Option<SendSpinStreamSession>,
}

/// Pure-Rust, zero-overhead-when-disabled SendSpin runtime state.
/// Spawns no background tasks and performs no network probes unless enabled and called.
#[derive(Clone, Default)]
pub struct SendSpinState {
    inner: Arc<RwLock<SendSpinInner>>,
}

impl SendSpinState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Clears in-memory paired devices and active stream state (called on plugin uninstall).
    pub async fn reset(&self) {
        let mut guard = self.inner.write().await;
        guard.loaded_from_disk = false;
        guard.devices.clear();
        guard.active_stream = None;
    }

    async fn ensure_loaded(&self, plugins_dir: &Path) {
        let already_loaded = self.inner.read().await.loaded_from_disk;
        if already_loaded {
            return;
        }
        let path = plugins_dir.join(SENDSPIN_PLUGIN_ID).join(PAIRED_DEVICES_FILE);
        let loaded_devices = tokio::fs::read_to_string(&path)
            .await
            .ok()
            .and_then(|raw| serde_json::from_str::<Vec<SendSpinDevice>>(&raw).ok())
            .unwrap_or_default();

        let mut guard = self.inner.write().await;
        if !guard.loaded_from_disk {
            for dev in loaded_devices {
                guard.devices.insert(dev.id.clone(), dev);
            }
            guard.loaded_from_disk = true;
        }
    }

    async fn persist_devices(&self, plugins_dir: &Path) -> Result<(), String> {
        let devices: Vec<SendSpinDevice> = {
            let guard = self.inner.read().await;
            let mut list: Vec<_> = guard.devices.values().cloned().collect();
            list.sort_by(|a, b| a.id.cmp(&b.id));
            list
        };
        let dir = plugins_dir.join(SENDSPIN_PLUGIN_ID);
        tokio::fs::create_dir_all(&dir)
            .await
            .map_err(|e| format!("Failed to prepare SendSpin plugin directory: {e}"))?;
        let tmp = dir.join("paired_devices.json.tmp");
        let final_path = dir.join(PAIRED_DEVICES_FILE);
        let bytes = serde_json::to_vec_pretty(&devices)
            .map_err(|e| format!("Failed to serialize paired devices: {e}"))?;
        tokio::fs::write(&tmp, bytes)
            .await
            .map_err(|e| format!("Failed to write paired devices temp file: {e}"))?;
        tokio::fs::rename(&tmp, &final_path)
            .await
            .map_err(|e| format!("Failed to commit paired devices file: {e}"))?;
        Ok(())
    }
}

fn validate_device_id(raw: &str) -> Result<String, String> {
    let id = raw.trim();
    if id.is_empty() || id.len() > 64 {
        return Err("deviceId must be between 1 and 64 characters".to_string());
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        || id.contains("..")
    {
        return Err("deviceId contains invalid characters".to_string());
    }
    Ok(id.to_string())
}

fn generate_pairing_token_id(device_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(device_id.as_bytes());
    hasher.update(b":noise-cpace:");
    hasher.update(Uuid::new_v4().as_bytes());
    let digest = hasher.finalize();
    let mut short_hex = String::with_capacity(24);
    for b in &digest[..12] {
        short_hex.push_str(&format!("{b:02x}"));
    }
    format!("ncp_{short_hex}")
}

fn ensure_enabled(state: &AppState) -> Result<(), (StatusCode, String)> {
    if !is_plugin_installed(&state.plugins_dir, SENDSPIN_PLUGIN_ID) {
        return Err((
            StatusCode::FORBIDDEN,
            "SendSpin plugin is disabled; install it from the Plugin Hub first".to_string(),
        ));
    }
    Ok(())
}

/// `GET /api/v1/sendspin/devices` — returns `{ enabled: false, devices: [] }` immediately
/// when the SendSpin plugin is not installed, with zero disk or network overhead.
pub async fn list_devices(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<SendSpinDevicesResponse>, (StatusCode, String)> {
    state.auth.verify_navidrome_user(&headers).await?;

    if !is_plugin_installed(&state.plugins_dir, SENDSPIN_PLUGIN_ID) {
        return Ok(Json(SendSpinDevicesResponse {
            enabled: false,
            devices: Vec::new(),
            active_stream: None,
        }));
    }

    state.sendspin.ensure_loaded(&state.plugins_dir).await;
    let guard = state.sendspin.inner.read().await;
    let mut devices: Vec<SendSpinDevice> = guard.devices.values().cloned().collect();
    devices.sort_by(|a, b| a.id.cmp(&b.id));

    Ok(Json(SendSpinDevicesResponse {
        enabled: true,
        devices,
        active_stream: guard.active_stream.clone(),
    }))
}

/// `POST /api/v1/sendspin/pair` — stores paired speaker state with Noise/CPace
/// pairing token placeholder metadata. Rejected with `403` when disabled.
pub async fn pair_device(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<SendSpinPairRequest>,
) -> Result<Json<SendSpinPairResponse>, (StatusCode, String)> {
    state.auth.verify_navidrome_user(&headers).await?;
    ensure_enabled(&state)?;

    let device_id =
        validate_device_id(&payload.device_id).map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    let device_name = payload.device_name.trim().to_string();
    if device_name.is_empty() || device_name.len() > 120 {
        return Err((
            StatusCode::BAD_REQUEST,
            "deviceName must be between 1 and 120 characters".to_string(),
        ));
    }

    let model = payload
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(80).collect::<String>())
        .unwrap_or_else(default_model);

    let codec_support = payload
        .codec_support
        .unwrap_or_else(default_codecs)
        .into_iter()
        .map(|c| c.trim().to_ascii_lowercase())
        .filter(|c| ALLOWED_STREAM_FORMATS.contains(&c.as_str()))
        .collect::<Vec<_>>();
    let codec_support = if codec_support.is_empty() {
        default_codecs()
    } else {
        codec_support
    };

    let device = SendSpinDevice {
        id: device_id.clone(),
        name: device_name,
        model,
        codec_support,
        paired: true,
        pairing_protocol: "noise-cpace-placeholder".to_string(),
        pairing_token_id: generate_pairing_token_id(&device_id),
        paired_at: Utc::now().to_rfc3339(),
    };

    state.sendspin.ensure_loaded(&state.plugins_dir).await;
    {
        let mut guard = state.sendspin.inner.write().await;
        guard.devices.insert(device_id, device.clone());
    }
    state
        .sendspin
        .persist_devices(&state.plugins_dir)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;

    Ok(Json(SendSpinPairResponse {
        paired: true,
        device,
    }))
}

/// `POST /api/v1/sendspin/stream` — initiates or updates playback handoff metadata
/// for a paired SendSpin speaker. Validates track URL with SSRF guard.
pub async fn start_stream(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<SendSpinStreamRequest>,
) -> Result<Json<SendSpinStreamResponse>, (StatusCode, String)> {
    state.auth.verify_navidrome_user(&headers).await?;
    ensure_enabled(&state)?;

    let device_id =
        validate_device_id(&payload.device_id).map_err(|e| (StatusCode::BAD_REQUEST, e))?;

    let title = payload.title.trim().to_string();
    if title.is_empty() || title.len() > 200 {
        return Err((
            StatusCode::BAD_REQUEST,
            "title must be between 1 and 200 characters".to_string(),
        ));
    }

    let format = payload.format.trim().to_ascii_lowercase();
    if !ALLOWED_STREAM_FORMATS.contains(&format.as_str()) {
        return Err((
            StatusCode::BAD_REQUEST,
            format!(
                "Unsupported stream format '{}'; allowed: {}",
                payload.format,
                ALLOWED_STREAM_FORMATS.join(", ")
            ),
        ));
    }

    let stream_state = payload.state.trim().to_ascii_lowercase();
    if !ALLOWED_STREAM_STATES.contains(&stream_state.as_str()) {
        return Err((
            StatusCode::BAD_REQUEST,
            format!(
                "Unsupported stream state '{}'; allowed: {}",
                payload.state,
                ALLOWED_STREAM_STATES.join(", ")
            ),
        ));
    }

    // Validate track URL against SSRF guard (allows public http/https, blocks private/loopback/metadata/non-http).
    let (validated_url, _addrs) = validate_external_url_with_dns(&payload.track_url, false)
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;

    state.sendspin.ensure_loaded(&state.plugins_dir).await;
    {
        let guard = state.sendspin.inner.read().await;
        if !guard.devices.contains_key(&device_id) {
            return Err((
                StatusCode::NOT_FOUND,
                format!("SendSpin device '{device_id}' is not paired"),
            ));
        }
    }

    let session = SendSpinStreamSession {
        device_id,
        track_id: payload.track_id.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        title,
        artist: payload.artist.trim().to_string(),
        album: payload.album.trim().to_string(),
        track_url: validated_url.to_string(),
        format,
        sample_rate_hz: payload.sample_rate_hz.clamp(8_000, 384_000),
        bit_depth: match payload.bit_depth {
            16 | 24 | 32 => payload.bit_depth,
            _ => 16,
        },
        position_ms: payload.position_ms,
        state: stream_state,
        updated_at: Utc::now().to_rfc3339(),
    };

    {
        let mut guard = state.sendspin.inner.write().await;
        guard.active_stream = Some(session.clone());
    }

    Ok(Json(SendSpinStreamResponse { ok: true, session }))
}
