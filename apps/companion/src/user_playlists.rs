use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use axum::{
    extract::{Multipart, Path as AxumPath, State},
    http::{header, HeaderMap, StatusCode},
    response::IntoResponse,
    Json,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;
use tracing::warn;
use uuid::Uuid;

use crate::AppState;

/// Maximum accepted payload / persisted file size for account playlist sync (5 MiB).
pub const MAX_SYNC_PAYLOAD_BYTES: usize = 5 * 1024 * 1024;
/// Maximum accepted payload / persisted file size for account "Don't Recommend" prefs (512 KiB).
pub const MAX_DONT_RECOMMEND_PAYLOAD_BYTES: usize = 512 * 1024;
/// Maximum number of "Don't Recommend" entries stored per account.
pub const MAX_DONT_RECOMMEND_ENTRIES: usize = 5_000;
const MAX_DONT_RECOMMEND_KEY_LEN: usize = 256;
/// Maximum number of playlists stored per account.
pub const MAX_PLAYLISTS_PER_ACCOUNT: usize = 500;
const MAX_ID_LEN: usize = 128;
const MAX_NAME_LEN: usize = 240;
const MAX_TRACKS_PER_PLAYLIST: usize = 10_000;
/// Maximum size in bytes for inline raster base64 `custom_cover_art` data URIs.
pub const MAX_CUSTOM_COVER_ART_DATA_BYTES: usize = 360_000;
/// Maximum character length for `http(s)://` `custom_cover_art` URLs.
pub const MAX_CUSTOM_COVER_ART_URL_CHARS: usize = 2048;

/// Sanitizes playlist `custom_cover_art`: allows only raster base64 data URIs
/// (`data:image/jpeg;base64,`, `data:image/png;base64,`, `data:image/webp;base64,`, max 360_000 bytes)
/// or clean `http(s)://` URLs (max 2048 chars, no whitespace or control characters).
/// Strips invalid values (`svg+xml`, `javascript:`, oversized blobs, etc.).
pub fn sanitize_custom_cover_art(raw: Option<String>) -> Option<String> {
    let val = raw?;
    let trimmed = val.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }

    let lower = trimmed.to_ascii_lowercase();
    for prefix in [
        "data:image/jpeg;base64,",
        "data:image/png;base64,",
        "data:image/webp;base64,",
    ] {
        if lower.starts_with(prefix) {
            if trimmed.len() > MAX_CUSTOM_COVER_ART_DATA_BYTES {
                return None;
            }
            let payload = &trimmed[prefix.len()..];
            if payload.is_empty()
                || !payload
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=')
            {
                return None;
            }
            return Some(format!("{prefix}{payload}"));
        }
    }

    if lower.starts_with("http://") || lower.starts_with("https://") {
        if trimmed.chars().count() > MAX_CUSTOM_COVER_ART_URL_CHARS {
            return None;
        }
        let parsed = url::Url::parse(trimmed).ok()?;
        if matches!(parsed.scheme(), "http" | "https") && parsed.host().is_some() {
            return Some(trimmed.to_string());
        }
    }

    None
}

fn default_origin() -> String {
    "local".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncedPlaylist {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_cover_art: Option<String>,
    #[serde(default)]
    pub track_ids: Vec<String>,
    #[serde(default)]
    pub tracks_snapshot: Vec<serde_json::Value>,
    #[serde(default = "default_origin")]
    pub origin: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_server_playlist_id: Option<String>,
    #[serde(default)]
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPlaylistsResponse {
    pub account: String,
    pub playlists: Vec<SyncedPlaylist>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutPlaylistsSyncRequest {
    pub playlists: Vec<SyncedPlaylist>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedAccountPlaylists {
    account: String,
    playlists: Vec<SyncedPlaylist>,
    updated_at: i64,
}

fn account_locks() -> &'static Mutex<HashMap<String, Arc<Mutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

async fn lock_for_account(account_hash: &str) -> Arc<Mutex<()>> {
    let mut map = account_locks().lock().await;
    map.entry(account_hash.to_string())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

pub fn account_filename_hash(username: &str) -> String {
    let normalized = username.trim().to_ascii_lowercase();
    let digest = Sha256::digest(normalized.as_bytes());
    format!("{digest:x}")
}

pub fn account_storage_path(data_dir: &Path, username: &str) -> PathBuf {
    let hash = account_filename_hash(username);
    data_dir.join("user_playlists").join(format!("{hash}.json"))
}

fn effective_timestamp(pl: &SyncedPlaylist) -> i64 {
    pl.updated_at.max(pl.deleted_at.unwrap_or(0))
}

/// Pure last-write-wins merge by `id` using `updatedAt`, honoring `deletedAt` tombstones.
pub fn merge_playlists(
    existing: Vec<SyncedPlaylist>,
    incoming: Vec<SyncedPlaylist>,
) -> Vec<SyncedPlaylist> {
    let mut by_id: HashMap<String, SyncedPlaylist> = HashMap::with_capacity(existing.len() + incoming.len());

    for mut item in existing {
        item.custom_cover_art = sanitize_custom_cover_art(item.custom_cover_art);
        by_id.insert(item.id.clone(), item);
    }

    for mut inc in incoming {
        inc.custom_cover_art = sanitize_custom_cover_art(inc.custom_cover_art);
        match by_id.get(&inc.id) {
            None => {
                by_id.insert(inc.id.clone(), inc);
            }
            Some(cur) => {
                let inc_ts = effective_timestamp(&inc);
                let cur_ts = effective_timestamp(cur);
                let incoming_wins = if inc_ts > cur_ts {
                    true
                } else if cur_ts > inc_ts {
                    false
                } else {
                    // Tie-breaker: prefer tombstone so deletions never resurrect on equal timestamps
                    inc.deleted_at.is_some() || cur.deleted_at.is_none()
                };
                if incoming_wins {
                    by_id.insert(inc.id.clone(), inc);
                }
            }
        }
    }

    let mut merged: Vec<SyncedPlaylist> = by_id.into_values().collect();
    merged.sort_by(|a, b| {
        effective_timestamp(b)
            .cmp(&effective_timestamp(a))
            .then_with(|| a.id.cmp(&b.id))
    });
    merged
}

fn validate_and_normalize(mut pl: SyncedPlaylist) -> Result<SyncedPlaylist, (StatusCode, String)> {
    pl.id = pl.id.trim().to_string();
    if pl.id.is_empty() || pl.id.len() > MAX_ID_LEN {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("Playlist id must be 1–{MAX_ID_LEN} characters"),
        ));
    }

    pl.name = pl.name.trim().to_string();
    if pl.deleted_at.is_none() && (pl.name.is_empty() || pl.name.len() > MAX_NAME_LEN) {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("Playlist name must be 1–{MAX_NAME_LEN} characters"),
        ));
    }
    if pl.name.len() > MAX_NAME_LEN {
        pl.name.truncate(MAX_NAME_LEN);
    }

    let origin = pl.origin.trim().to_ascii_lowercase();
    pl.origin = match origin.as_str() {
        "" | "local" => "local".to_string(),
        "imported_server" => "imported_server".to_string(),
        other => {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("Unsupported playlist origin '{other}'"),
            ));
        }
    };

    if pl.track_ids.len() > MAX_TRACKS_PER_PLAYLIST
        || pl.tracks_snapshot.len() > MAX_TRACKS_PER_PLAYLIST
    {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("Playlist exceeds maximum track cap ({MAX_TRACKS_PER_PLAYLIST})"),
        ));
    }

    pl.custom_cover_art = sanitize_custom_cover_art(pl.custom_cover_art);

    if let Some(del_ts) = pl.deleted_at {
        if pl.updated_at < del_ts {
            pl.updated_at = del_ts;
        }
    }

    Ok(pl)
}

async fn read_account_file(path: &Path) -> Result<Option<PersistedAccountPlaylists>, (StatusCode, String)> {
    match tokio::fs::read(path).await {
        Ok(bytes) => {
            let parsed = serde_json::from_slice::<PersistedAccountPlaylists>(&bytes).map_err(|e| {
                warn!("Corrupt user playlists file {}: {e}", path.display());
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Failed to parse persisted playlists".to_string(),
                )
            })?;
            Ok(Some(parsed))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => {
            warn!("Failed to read user playlists file {}: {e}", path.display());
            Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to read persisted playlists".to_string(),
            ))
        }
    }
}

async fn write_account_file_atomic(
    path: &Path,
    payload: &PersistedAccountPlaylists,
) -> Result<(), (StatusCode, String)> {
    let serialized = serde_json::to_vec(payload).map_err(|e| {
        warn!("Failed to serialize user playlists: {e}");
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to serialize playlists".to_string(),
        )
    })?;

    if serialized.len() > MAX_SYNC_PAYLOAD_BYTES {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            format!(
                "Synced playlists exceed maximum allowed size ({} bytes)",
                MAX_SYNC_PAYLOAD_BYTES
            ),
        ));
    }

    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await.map_err(|e| {
            warn!("Failed to create user_playlists dir {}: {e}", parent.display());
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to initialize playlists storage".to_string(),
            )
        })?;
    }

    let tmp_name = format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("playlists"),
        Uuid::new_v4().simple()
    );
    let tmp_path = path.with_file_name(tmp_name);

    tokio::fs::write(&tmp_path, &serialized).await.map_err(|e| {
        warn!("Failed to write temp playlists file {}: {e}", tmp_path.display());
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to persist playlists".to_string(),
        )
    })?;

    if let Err(e) = tokio::fs::rename(&tmp_path, path).await {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        warn!("Failed to atomically rename playlists file {}: {e}", path.display());
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to finalize persisted playlists".to_string(),
        ));
    }

    Ok(())
}

/// `GET /api/v1/playlists/sync` — returns the authenticated account's synced playlists.
pub async fn get_synced_playlists(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<SyncPlaylistsResponse>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let hash = account_filename_hash(&creds.username);
    let lock = lock_for_account(&hash).await;
    let _guard = lock.lock().await;

    let path = account_storage_path(&state.data_dir, &creds.username);
    let existing = read_account_file(&path).await?;
    let (playlists, updated_at) = match existing {
        Some(record) => (record.playlists, record.updated_at),
        None => (Vec::new(), 0),
    };

    Ok(Json(SyncPlaylistsResponse {
        account: creds.username,
        playlists,
        updated_at,
    }))
}

/// `PUT /api/v1/playlists/sync` — merges incoming playlists by `id` (LWW by `updatedAt` + `deletedAt` tombstones)
/// and atomically persists under `data_dir/user_playlists/<sha256(username)>.json`.
pub async fn put_synced_playlists(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<PutPlaylistsSyncRequest>,
) -> Result<Json<SyncPlaylistsResponse>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;

    if req.playlists.len() > MAX_PLAYLISTS_PER_ACCOUNT {
        return Err((
            StatusCode::BAD_REQUEST,
            format!(
                "Too many playlists in sync payload (max {MAX_PLAYLISTS_PER_ACCOUNT})"
            ),
        ));
    }

    let mut validated = Vec::with_capacity(req.playlists.len());
    for item in req.playlists {
        validated.push(validate_and_normalize(item)?);
    }

    let hash = account_filename_hash(&creds.username);
    let lock = lock_for_account(&hash).await;
    let _guard = lock.lock().await;

    let path = account_storage_path(&state.data_dir, &creds.username);
    let existing = read_account_file(&path).await?;
    let existing_list = existing.map(|r| r.playlists).unwrap_or_default();

    let mut merged = merge_playlists(existing_list, validated);

    // If tombstones pushed total count above the cap, prune oldest tombstones first.
    if merged.len() > MAX_PLAYLISTS_PER_ACCOUNT {
        let mut active: Vec<SyncedPlaylist> = Vec::new();
        let mut tombstones: Vec<SyncedPlaylist> = Vec::new();
        for pl in merged {
            if pl.deleted_at.is_some() {
                tombstones.push(pl);
            } else {
                active.push(pl);
            }
        }
        if active.len() > MAX_PLAYLISTS_PER_ACCOUNT {
            return Err((
                StatusCode::BAD_REQUEST,
                format!(
                    "Account playlist limit exceeded (max {MAX_PLAYLISTS_PER_ACCOUNT})"
                ),
            ));
        }
        let remaining_slots = MAX_PLAYLISTS_PER_ACCOUNT - active.len();
        tombstones.truncate(remaining_slots);
        active.extend(tombstones);
        active.sort_by(|a, b| {
            effective_timestamp(b)
                .cmp(&effective_timestamp(a))
                .then_with(|| a.id.cmp(&b.id))
        });
        merged = active;
    }

    let updated_at = Utc::now().timestamp_millis();
    let persisted = PersistedAccountPlaylists {
        account: creds.username.clone(),
        playlists: merged.clone(),
        updated_at,
    };

    write_account_file_atomic(&path, &persisted).await?;

    Ok(Json(SyncPlaylistsResponse {
        account: creds.username,
        playlists: merged,
        updated_at,
    }))
}

// ---------------------------------------------------------------------------
// Account-Synced Persistent "Don't Recommend" Preferences
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DontRecommendEntry {
    pub kind: String, // "track" | "album" | "artist"
    pub key: String,
    pub active: bool,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DontRecommendResponse {
    pub entries: Vec<DontRecommendEntry>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutDontRecommendRequest {
    pub entries: Vec<DontRecommendEntry>,
    #[serde(default)]
    pub updated_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedDontRecommend {
    entries: Vec<DontRecommendEntry>,
    updated_at: i64,
}

pub fn dont_recommend_storage_path(data_dir: &Path, username: &str) -> PathBuf {
    let hash = account_filename_hash(username);
    data_dir
        .join("user_prefs")
        .join(format!("{hash}_dont_recommend.json"))
}

fn validate_dont_recommend_entry(
    mut entry: DontRecommendEntry,
) -> Result<DontRecommendEntry, (StatusCode, String)> {
    let kind = entry.kind.trim().to_ascii_lowercase();
    entry.kind = match kind.as_str() {
        "track" | "album" | "artist" => kind,
        other => {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("Unsupported dont-recommend kind '{other}'; expected track, album, or artist"),
            ));
        }
    };

    entry.key = entry.key.trim().to_string();
    if entry.key.is_empty() || entry.key.len() > MAX_DONT_RECOMMEND_KEY_LEN {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("dont-recommend key must be 1–{MAX_DONT_RECOMMEND_KEY_LEN} characters"),
        ));
    }

    Ok(entry)
}

/// Pure last-write-wins merge by `(kind, key)` keeping the entry with the highest `updatedAt`.
/// On equal timestamps, prefers `active = false` (un-ban) so removed bans never resurrect.
pub fn merge_dont_recommend(
    existing: Vec<DontRecommendEntry>,
    incoming: Vec<DontRecommendEntry>,
) -> Vec<DontRecommendEntry> {
    let mut by_key: HashMap<(String, String), DontRecommendEntry> =
        HashMap::with_capacity(existing.len() + incoming.len());

    for item in existing {
        by_key.insert((item.kind.clone(), item.key.clone()), item);
    }

    for inc in incoming {
        let k = (inc.kind.clone(), inc.key.clone());
        match by_key.get(&k) {
            None => {
                by_key.insert(k, inc);
            }
            Some(cur) => {
                let incoming_wins = if inc.updated_at > cur.updated_at {
                    true
                } else if cur.updated_at > inc.updated_at {
                    false
                } else {
                    !inc.active || cur.active
                };
                if incoming_wins {
                    by_key.insert(k, inc);
                }
            }
        }
    }

    let mut merged: Vec<DontRecommendEntry> = by_key.into_values().collect();
    merged.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.kind.cmp(&b.kind))
            .then_with(|| a.key.cmp(&b.key))
    });
    merged
}

async fn read_dont_recommend_file(
    path: &Path,
) -> Result<Option<PersistedDontRecommend>, (StatusCode, String)> {
    match tokio::fs::read(path).await {
        Ok(bytes) => {
            let parsed =
                serde_json::from_slice::<PersistedDontRecommend>(&bytes).map_err(|e| {
                    warn!("Corrupt dont-recommend prefs file {}: {e}", path.display());
                    (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "Failed to parse persisted dont-recommend preferences".to_string(),
                    )
                })?;
            Ok(Some(parsed))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => {
            warn!("Failed to read dont-recommend prefs file {}: {e}", path.display());
            Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to read persisted dont-recommend preferences".to_string(),
            ))
        }
    }
}

async fn write_dont_recommend_file_atomic(
    path: &Path,
    payload: &PersistedDontRecommend,
) -> Result<(), (StatusCode, String)> {
    let serialized = serde_json::to_vec(payload).map_err(|e| {
        warn!("Failed to serialize dont-recommend prefs: {e}");
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to serialize dont-recommend preferences".to_string(),
        )
    })?;

    if serialized.len() > MAX_DONT_RECOMMEND_PAYLOAD_BYTES {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            format!(
                "dont-recommend preferences exceed maximum allowed size ({} bytes)",
                MAX_DONT_RECOMMEND_PAYLOAD_BYTES
            ),
        ));
    }

    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await.map_err(|e| {
            warn!("Failed to create user_prefs dir {}: {e}", parent.display());
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to initialize preferences storage".to_string(),
            )
        })?;
    }

    let tmp_name = format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("dont_recommend"),
        Uuid::new_v4().simple()
    );
    let tmp_path = path.with_file_name(tmp_name);

    tokio::fs::write(&tmp_path, &serialized).await.map_err(|e| {
        warn!(
            "Failed to write temp dont-recommend file {}: {e}",
            tmp_path.display()
        );
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to persist dont-recommend preferences".to_string(),
        )
    })?;

    if let Err(e) = tokio::fs::rename(&tmp_path, path).await {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        warn!(
            "Failed to atomically rename dont-recommend file {}: {e}",
            path.display()
        );
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to finalize persisted dont-recommend preferences".to_string(),
        ));
    }

    Ok(())
}

/// `GET /api/v1/preferences/dont-recommend` — returns the authenticated account's persisted
/// "Don't Recommend" entries.
pub async fn get_dont_recommend(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<DontRecommendResponse>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let hash = account_filename_hash(&creds.username);
    let lock = lock_for_account(&format!("prefs:{hash}")).await;
    let _guard = lock.lock().await;

    let path = dont_recommend_storage_path(&state.data_dir, &creds.username);
    let existing = read_dont_recommend_file(&path).await?;
    let (entries, updated_at) = match existing {
        Some(record) => (record.entries, record.updated_at),
        None => (Vec::new(), 0),
    };

    Ok(Json(DontRecommendResponse {
        entries,
        updated_at,
    }))
}

/// `PUT /api/v1/preferences/dont-recommend` — merges incoming entries by `(kind, key)` keeping the
/// entry with the highest `updatedAt`, and atomically persists under
/// `data_dir/user_prefs/<sha256(username)>_dont_recommend.json`.
pub async fn put_dont_recommend(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<PutDontRecommendRequest>,
) -> Result<Json<DontRecommendResponse>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;

    if req.entries.len() > MAX_DONT_RECOMMEND_ENTRIES {
        return Err((
            StatusCode::BAD_REQUEST,
            format!(
                "Too many dont-recommend entries in payload (max {MAX_DONT_RECOMMEND_ENTRIES})"
            ),
        ));
    }

    let mut validated = Vec::with_capacity(req.entries.len());
    for item in req.entries {
        validated.push(validate_dont_recommend_entry(item)?);
    }

    let hash = account_filename_hash(&creds.username);
    let lock = lock_for_account(&format!("prefs:{hash}")).await;
    let _guard = lock.lock().await;

    let path = dont_recommend_storage_path(&state.data_dir, &creds.username);
    let existing = read_dont_recommend_file(&path).await?;
    let existing_list = existing.map(|r| r.entries).unwrap_or_default();

    let mut merged = merge_dont_recommend(existing_list, validated);
    if merged.len() > MAX_DONT_RECOMMEND_ENTRIES {
        merged.truncate(MAX_DONT_RECOMMEND_ENTRIES);
    }

    let max_entry_ts = merged.iter().map(|e| e.updated_at).max().unwrap_or(0);
    let updated_at = Utc::now()
        .timestamp_millis()
        .max(max_entry_ts)
        .max(req.updated_at.unwrap_or(0));

    let persisted = PersistedDontRecommend {
        entries: merged.clone(),
        updated_at,
    };

    write_dont_recommend_file_atomic(&path, &persisted).await?;

    Ok(Json(DontRecommendResponse {
        entries: merged,
        updated_at,
    }))
}

// ---------------------------------------------------------------------------
// Per-account Persistent Skip Memory Sync (`/api/v1/preferences/skip-memory`)
// ---------------------------------------------------------------------------

pub const MAX_SKIP_MEMORY_PAYLOAD_BYTES: usize = 512 * 1024;
const MAX_SKIP_MEMORY_MAP_ENTRIES: usize = 500;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkipMemoryEntry {
    pub strikes: f64,
    pub last_skipped_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_redeemed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redemption_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_label: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkipMemoryPayload {
    #[serde(default)]
    pub artists: HashMap<String, SkipMemoryEntry>,
    #[serde(default)]
    pub tracks: HashMap<String, SkipMemoryEntry>,
    #[serde(default)]
    pub genres: HashMap<String, SkipMemoryEntry>,
    #[serde(default)]
    pub moods: HashMap<String, SkipMemoryEntry>,
    #[serde(default)]
    pub energy_bands: HashMap<String, SkipMemoryEntry>,
    #[serde(default)]
    pub recent_redemptions: Vec<serde_json::Value>,
    #[serde(default)]
    pub updated_at: i64,
}

fn skip_memory_storage_path(data_dir: &Path, username: &str) -> PathBuf {
    let hash = account_filename_hash(username);
    data_dir
        .join("user_prefs")
        .join(format!("{hash}_skip_memory.json"))
}

fn merge_skip_memory_maps(
    mut existing: HashMap<String, SkipMemoryEntry>,
    incoming: HashMap<String, SkipMemoryEntry>,
) -> HashMap<String, SkipMemoryEntry> {
    for (k, inc) in incoming {
        let key = k.trim().to_string();
        if key.is_empty() || key.len() > 256 {
            continue;
        }
        let inc_ts = inc.last_skipped_at.max(inc.last_redeemed_at.unwrap_or(0));
        match existing.get(&key) {
            Some(cur) => {
                let cur_ts = cur.last_skipped_at.max(cur.last_redeemed_at.unwrap_or(0));
                if inc_ts >= cur_ts {
                    existing.insert(key, inc);
                }
            }
            None => {
                existing.insert(key, inc);
            }
        }
    }
    if existing.len() > MAX_SKIP_MEMORY_MAP_ENTRIES {
        let mut pairs: Vec<(String, SkipMemoryEntry)> = existing.into_iter().collect();
        pairs.sort_by(|a, b| {
            let ta = a.1.last_skipped_at.max(a.1.last_redeemed_at.unwrap_or(0));
            let tb = b.1.last_skipped_at.max(b.1.last_redeemed_at.unwrap_or(0));
            tb.cmp(&ta)
        });
        pairs.truncate(MAX_SKIP_MEMORY_MAP_ENTRIES);
        return pairs.into_iter().collect();
    }
    existing
}

fn merge_skip_memory_payload(
    existing: SkipMemoryPayload,
    incoming: SkipMemoryPayload,
) -> SkipMemoryPayload {
    let mut redemptions = incoming.recent_redemptions;
    redemptions.extend(existing.recent_redemptions);
    redemptions.truncate(12);
    SkipMemoryPayload {
        artists: merge_skip_memory_maps(existing.artists, incoming.artists),
        tracks: merge_skip_memory_maps(existing.tracks, incoming.tracks),
        genres: merge_skip_memory_maps(existing.genres, incoming.genres),
        moods: merge_skip_memory_maps(existing.moods, incoming.moods),
        energy_bands: merge_skip_memory_maps(existing.energy_bands, incoming.energy_bands),
        recent_redemptions: redemptions,
        updated_at: existing
            .updated_at
            .max(incoming.updated_at)
            .max(Utc::now().timestamp_millis()),
    }
}

pub async fn get_skip_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<SkipMemoryPayload>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let hash = account_filename_hash(&creds.username);
    let lock = lock_for_account(&format!("skipmem:{hash}")).await;
    let _guard = lock.lock().await;

    let path = skip_memory_storage_path(&state.data_dir, &creds.username);
    let existing = match tokio::fs::read(&path).await {
        Ok(bytes) => serde_json::from_slice::<SkipMemoryPayload>(&bytes).unwrap_or_default(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => SkipMemoryPayload::default(),
        Err(e) => {
            warn!("Failed to read skip memory {}: {e}", path.display());
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to read skip memory".to_string(),
            ));
        }
    };
    Ok(Json(existing))
}

pub async fn put_skip_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(incoming): Json<SkipMemoryPayload>,
) -> Result<Json<SkipMemoryPayload>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let hash = account_filename_hash(&creds.username);
    let lock = lock_for_account(&format!("skipmem:{hash}")).await;
    let _guard = lock.lock().await;

    let path = skip_memory_storage_path(&state.data_dir, &creds.username);
    let existing = match tokio::fs::read(&path).await {
        Ok(bytes) => serde_json::from_slice::<SkipMemoryPayload>(&bytes).unwrap_or_default(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => SkipMemoryPayload::default(),
        Err(e) => {
            warn!("Failed to read skip memory {}: {e}", path.display());
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to read skip memory".to_string(),
            ));
        }
    };

    let merged = merge_skip_memory_payload(existing, incoming);
    let bytes = serde_json::to_vec(&merged).map_err(|e| {
        warn!("Failed to serialize skip memory: {e}");
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to serialize skip memory".to_string(),
        )
    })?;
    if bytes.len() > MAX_SKIP_MEMORY_PAYLOAD_BYTES {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            "Skip memory payload exceeds maximum size".to_string(),
        ));
    }
    if let Some(parent) = path.parent() {
        let _ = tokio::fs::create_dir_all(parent).await;
    }
    let tmp = path.with_extension("json.tmp");
    tokio::fs::write(&tmp, &bytes).await.map_err(|e| {
        warn!("Failed to write skip memory temp: {e}");
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to persist skip memory".to_string(),
        )
    })?;
    tokio::fs::rename(&tmp, &path).await.map_err(|e| {
        warn!("Failed to rename skip memory file: {e}");
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to finalize skip memory".to_string(),
        )
    })?;

    Ok(Json(merged))
}

// ---------------------------------------------------------------------------
// Account-Synced Persistent Time-of-Day Energy Memory
// ---------------------------------------------------------------------------

pub const MAX_ENERGY_MEMORY_PAYLOAD_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnergyBucketRecord {
    pub avg_energy: f64,
    pub sample_count: u32,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EnergyMemoryPayload {
    #[serde(default)]
    pub buckets: HashMap<String, EnergyBucketRecord>,
    #[serde(default)]
    pub updated_at: i64,
}

fn energy_memory_storage_path(data_dir: &Path, username: &str) -> PathBuf {
    let hash = account_filename_hash(username);
    data_dir.join("energy_memory").join(format!("{hash}.json"))
}

pub fn merge_energy_memory_payload(
    existing: EnergyMemoryPayload,
    incoming: EnergyMemoryPayload,
) -> EnergyMemoryPayload {
    let mut merged = existing.buckets;
    for (bucket_key, inc) in incoming.buckets {
        let clamped_energy = inc.avg_energy.clamp(0.0, 100.0);
        let inc_clean = EnergyBucketRecord {
            avg_energy: clamped_energy,
            sample_count: inc.sample_count.min(10_000),
            updated_at: inc.updated_at,
        };
        match merged.get(&bucket_key) {
            Some(cur) if cur.updated_at > inc_clean.updated_at => {}
            _ => {
                merged.insert(bucket_key, inc_clean);
            }
        }
    }
    EnergyMemoryPayload {
        buckets: merged,
        updated_at: existing
            .updated_at
            .max(incoming.updated_at)
            .max(Utc::now().timestamp_millis()),
    }
}

pub const MAX_UI_LAYOUT_PREFS_PAYLOAD_BYTES: usize = 32 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UiLayoutPrefsPayload {
    /// Account-wide sort preferences per view (e.g. "tracks", "albums", "artists", "playlists").
    #[serde(default)]
    pub sort: HashMap<String, String>,
    /// Desktop-only view modes (list / grid / cd / folder) per view.
    #[serde(default)]
    pub desktop_views: HashMap<String, String>,
    /// Phone/mobile-only view modes (list / grid / cd / folder) per view.
    #[serde(default)]
    pub mobile_views: HashMap<String, String>,
    /// Per-user synced theme/accent/background/fullscreen preferences (JSON object, <= 16 KB).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub theme_sync: Option<serde_json::Value>,
    /// Per-user sidebar ordering for Library & More sections (JSON object, <= 4 KB).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidebar_order: Option<serde_json::Value>,
    #[serde(default)]
    pub updated_at: i64,
}

fn ui_layout_prefs_storage_path(data_dir: &Path, username: &str) -> PathBuf {
    let hash = account_filename_hash(username);
    data_dir.join("ui_layout_prefs").join(format!("{hash}.json"))
}

fn sanitize_string_map(input: HashMap<String, String>) -> HashMap<String, String> {
    input
        .into_iter()
        .filter(|(k, v)| !k.is_empty() && k.len() <= 48 && v.len() <= 64)
        .take(32)
        .collect()
}

pub fn merge_ui_layout_prefs(
    existing: UiLayoutPrefsPayload,
    incoming: UiLayoutPrefsPayload,
) -> UiLayoutPrefsPayload {
    let mut sort = existing.sort;
    for (k, v) in sanitize_string_map(incoming.sort) {
        sort.insert(k, v);
    }
    let mut desktop_views = existing.desktop_views;
    for (k, v) in sanitize_string_map(incoming.desktop_views) {
        desktop_views.insert(k, v);
    }
    let mut mobile_views = existing.mobile_views;
    for (k, v) in sanitize_string_map(incoming.mobile_views) {
        mobile_views.insert(k, v);
    }
    let theme_sync = match incoming.theme_sync {
        Some(val)
            if val.is_object()
                && serde_json::to_vec(&val).map(|b| b.len() <= 16_384).unwrap_or(false) =>
        {
            Some(val)
        }
        _ => existing.theme_sync,
    };
    let sidebar_order = match incoming.sidebar_order {
        Some(val)
            if val.is_object()
                && serde_json::to_vec(&val).map(|b| b.len() <= 4_096).unwrap_or(false) =>
        {
            Some(val)
        }
        _ => existing.sidebar_order,
    };
    UiLayoutPrefsPayload {
        sort,
        desktop_views,
        mobile_views,
        theme_sync,
        sidebar_order,
        updated_at: existing
            .updated_at
            .max(incoming.updated_at)
            .max(Utc::now().timestamp_millis()),
    }
}

pub async fn get_ui_layout_prefs(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<UiLayoutPrefsPayload>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let hash = account_filename_hash(&creds.username);
    let lock = lock_for_account(&format!("uilayout:{hash}")).await;
    let _guard = lock.lock().await;

    let path = ui_layout_prefs_storage_path(&state.data_dir, &creds.username);
    let existing = match tokio::fs::read(&path).await {
        Ok(bytes) => serde_json::from_slice::<UiLayoutPrefsPayload>(&bytes).unwrap_or_default(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => UiLayoutPrefsPayload::default(),
        Err(e) => {
            warn!("Failed to read UI layout prefs {}: {e}", path.display());
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to read UI layout preferences".to_string(),
            ));
        }
    };
    Ok(Json(existing))
}

pub async fn put_ui_layout_prefs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(incoming): Json<UiLayoutPrefsPayload>,
) -> Result<Json<UiLayoutPrefsPayload>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let hash = account_filename_hash(&creds.username);
    let lock = lock_for_account(&format!("uilayout:{hash}")).await;
    let _guard = lock.lock().await;

    let path = ui_layout_prefs_storage_path(&state.data_dir, &creds.username);
    let existing = match tokio::fs::read(&path).await {
        Ok(bytes) => serde_json::from_slice::<UiLayoutPrefsPayload>(&bytes).unwrap_or_default(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => UiLayoutPrefsPayload::default(),
        Err(e) => {
            warn!("Failed to read UI layout prefs {}: {e}", path.display());
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to read UI layout preferences".to_string(),
            ));
        }
    };

    let merged = merge_ui_layout_prefs(existing, incoming);
    if let Some(parent) = path.parent() {
        let _ = tokio::fs::create_dir_all(parent).await;
    }
    let serialized = serde_json::to_vec_pretty(&merged).map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to serialize UI layout preferences".to_string(),
        )
    })?;
    tokio::fs::write(&path, &serialized).await.map_err(|e| {
        warn!("Failed to write UI layout prefs {}: {e}", path.display());
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to persist UI layout preferences".to_string(),
        )
    })?;
    Ok(Json(merged))
}

pub const MAX_BACKDROP_UPLOAD_BYTES: usize = 40 * 1024 * 1024;
pub const MAX_BACKDROP_ROUTE_BODY_BYTES: usize = 42 * 1024 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackdropUploadResponse {
    pub url: String,
    pub kind: String,
    pub original_bytes: usize,
    pub optimized_bytes: u64,
}

fn is_safe_backdrop_filename(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    if !matches!(ext, "mp4" | "webp" | "jpg") {
        return false;
    }
    !stem.is_empty()
        && stem.len() <= 64
        && stem.bytes().all(|b| b.is_ascii_hexdigit())
}

pub async fn upload_backdrop_media(
    State(state): State<AppState>,
    headers: HeaderMap,
    mut multipart: Multipart,
) -> Result<Json<BackdropUploadResponse>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let hash = account_filename_hash(&creds.username);
    let lock = lock_for_account(&format!("backdrop:{hash}")).await;
    let _guard = lock.lock().await;

    let mut uploaded_bytes: Vec<u8> = Vec::new();
    let mut orig_ext = String::new();
    let mut content_type = String::new();

    while let Some(mut field) = multipart.next_field().await.map_err(|e| {
        (
            StatusCode::BAD_REQUEST,
            format!("Invalid multipart backdrop upload: {e}"),
        )
    })? {
        if field.name() != Some("file") {
            continue;
        }
        if let Some(fname) = field.file_name() {
            if let Some(ext) = fname.rsplit('.').next() {
                orig_ext = ext.trim().to_ascii_lowercase();
            }
        }
        if let Some(ct) = field.content_type() {
            content_type = ct.trim().to_ascii_lowercase();
        }
        while let Some(chunk) = field.chunk().await.map_err(|e| {
            (
                StatusCode::BAD_REQUEST,
                format!("Failed reading uploaded backdrop: {e}"),
            )
        })? {
            if uploaded_bytes.len().saturating_add(chunk.len()) > MAX_BACKDROP_UPLOAD_BYTES {
                return Err((
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "Background file exceeds 40 MB limit".to_string(),
                ));
            }
            uploaded_bytes.extend_from_slice(&chunk);
        }
        break;
    }

    if uploaded_bytes.is_empty() {
        return Err((StatusCode::BAD_REQUEST, "No backdrop file received".to_string()));
    }

    let is_video_or_gif = matches!(
        orig_ext.as_str(),
        "mp4" | "webm" | "mov" | "mkv" | "m4v" | "gif"
    ) || content_type.starts_with("video/")
        || content_type == "image/gif";
    let is_image = matches!(
        orig_ext.as_str(),
        "jpg" | "jpeg" | "png" | "webp" | "avif" | "bmp"
    ) || (content_type.starts_with("image/") && content_type != "image/gif");

    if !is_video_or_gif && !is_image {
        return Err((
            StatusCode::BAD_REQUEST,
            "Unsupported media type. Upload JPG, PNG, WebP, GIF, MP4, WebM, or MOV.".to_string(),
        ));
    }

    let original_bytes = uploaded_bytes.len();
    let backdrops_dir = state.data_dir.join("backdrops");
    tokio::fs::create_dir_all(&backdrops_dir).await.map_err(|e| {
        warn!("Failed creating backdrops dir: {e}");
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed preparing backdrop storage".to_string(),
        )
    })?;

    let safe_in_ext = match orig_ext.as_str() {
        "mp4" | "webm" | "mov" | "mkv" | "m4v" | "gif" | "jpg" | "jpeg" | "png" | "webp"
        | "avif" | "bmp" => orig_ext.clone(),
        _ if is_video_or_gif => "mp4".to_string(),
        _ => "png".to_string(),
    };
    let tmp_in = std::env::temp_dir().join(format!("gamify-bg-in-{}.{safe_in_ext}", Uuid::new_v4()));
    tokio::fs::write(&tmp_in, &uploaded_bytes).await.map_err(|e| {
        warn!("Failed writing temp backdrop: {e}");
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed staging uploaded backdrop".to_string(),
        )
    })?;

    let out_ext = if is_video_or_gif { "mp4" } else { "webp" };
    let tmp_out = std::env::temp_dir().join(format!("gamify-bg-out-{}.{out_ext}", Uuid::new_v4()));

    let tmp_in_clone = tmp_in.clone();
    let tmp_out_clone = tmp_out.clone();
    let encode_result = tokio::time::timeout(
        std::time::Duration::from_secs(60),
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            let mut cmd = std::process::Command::new("ffmpeg");
            cmd.args(["-nostdin", "-y", "-protocol_whitelist", "file,pipe", "-i"])
                .arg(&tmp_in_clone);
            if is_video_or_gif {
                cmd.args([
                    "-t",
                    "120",
                    "-threads",
                    "2",
                    "-an",
                    "-vf",
                    "scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2",
                    "-r",
                    "30",
                    "-c:v",
                    "libx264",
                    "-preset",
                    "fast",
                    "-crf",
                    "26",
                    "-maxrate",
                    "3500k",
                    "-bufsize",
                    "7000k",
                    "-pix_fmt",
                    "yuv420p",
                    "-movflags",
                    "+faststart",
                ]);
            } else {
                cmd.args([
                    "-threads",
                    "2",
                    "-frames:v",
                    "1",
                    "-vf",
                    "scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease",
                    "-c:v",
                    "libwebp",
                    "-quality",
                    "82",
                    "-compression_level",
                    "4",
                ]);
            }
            cmd.arg(&tmp_out_clone);
            let out = cmd
                .output()
                .map_err(|e| format!("Failed spawning ffmpeg: {e}"))?;
            if !out.status.success() {
                return Err(format!(
                    "ffmpeg optimization failed: {}",
                    String::from_utf8_lossy(&out.stderr).trim()
                ));
            }
            Ok(())
        }),
    )
    .await
    .map_err(|_| {
        (
            StatusCode::REQUEST_TIMEOUT,
            "Backdrop optimization timed out".to_string(),
        )
    })?
    .map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Backdrop optimizer task failed: {e}"),
        )
    })?;

    let _ = tokio::fs::remove_file(&tmp_in).await;
    if let Err(err_msg) = encode_result {
        let _ = tokio::fs::remove_file(&tmp_out).await;
        warn!("{err_msg}");
        return Err((StatusCode::BAD_REQUEST, "Could not optimize uploaded media file".to_string()));
    }

    let final_filename = format!("{hash}.{out_ext}");
    let final_path = backdrops_dir.join(&final_filename);
    let optimized_bytes_vec = tokio::fs::read(&tmp_out).await.map_err(|e| {
        warn!("Failed reading optimized backdrop: {e}");
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed reading optimized backdrop".to_string(),
        )
    })?;
    let _ = tokio::fs::remove_file(&tmp_out).await;

    let optimized_bytes = optimized_bytes_vec.len() as u64;
    tokio::fs::write(&final_path, &optimized_bytes_vec).await.map_err(|e| {
        warn!("Failed persisting backdrop {}: {e}", final_path.display());
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed saving optimized backdrop".to_string(),
        )
    })?;

    // Clean up any stale backdrop of a different extension for this account
    for stale_ext in ["mp4", "webp", "jpg"] {
        if stale_ext != out_ext {
            let _ = tokio::fs::remove_file(backdrops_dir.join(format!("{hash}.{stale_ext}"))).await;
        }
    }

    let ts = Utc::now().timestamp_millis();
    Ok(Json(BackdropUploadResponse {
        url: format!("/api/v1/preferences/backdrop-media/{final_filename}?v={ts}"),
        kind: if is_video_or_gif {
            "video".to_string()
        } else {
            "image".to_string()
        },
        original_bytes,
        optimized_bytes,
    }))
}

pub async fn serve_backdrop_media(
    State(state): State<AppState>,
    AxumPath(filename): AxumPath<String>,
) -> Result<impl IntoResponse, (StatusCode, String)> {
    if !is_safe_backdrop_filename(&filename) {
        return Err((StatusCode::BAD_REQUEST, "Invalid backdrop filename".to_string()));
    }
    let path = state.data_dir.join("backdrops").join(&filename);
    let bytes = tokio::fs::read(&path).await.map_err(|_| {
        (StatusCode::NOT_FOUND, "Backdrop not found".to_string())
    })?;
    let mime = if filename.ends_with(".mp4") {
        "video/mp4"
    } else if filename.ends_with(".webp") {
        "image/webp"
    } else {
        "image/jpeg"
    };
    Ok((
        [
            (header::CONTENT_TYPE, mime),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::CACHE_CONTROL, "private, max-age=86400"),
        ],
        bytes,
    ))
}

pub async fn get_energy_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<EnergyMemoryPayload>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let hash = account_filename_hash(&creds.username);
    let lock = lock_for_account(&format!("energymem:{hash}")).await;
    let _guard = lock.lock().await;

    let path = energy_memory_storage_path(&state.data_dir, &creds.username);
    let existing = match tokio::fs::read(&path).await {
        Ok(bytes) => serde_json::from_slice::<EnergyMemoryPayload>(&bytes).unwrap_or_default(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => EnergyMemoryPayload::default(),
        Err(e) => {
            warn!("Failed to read energy memory {}: {e}", path.display());
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to read energy memory".to_string(),
            ));
        }
    };
    Ok(Json(existing))
}

pub async fn put_energy_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(incoming): Json<EnergyMemoryPayload>,
) -> Result<Json<EnergyMemoryPayload>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let hash = account_filename_hash(&creds.username);
    let lock = lock_for_account(&format!("energymem:{hash}")).await;
    let _guard = lock.lock().await;

    let path = energy_memory_storage_path(&state.data_dir, &creds.username);
    let existing = match tokio::fs::read(&path).await {
        Ok(bytes) => serde_json::from_slice::<EnergyMemoryPayload>(&bytes).unwrap_or_default(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => EnergyMemoryPayload::default(),
        Err(e) => {
            warn!("Failed to read energy memory {}: {e}", path.display());
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to read energy memory".to_string(),
            ));
        }
    };

    let merged = merge_energy_memory_payload(existing, incoming);
    let bytes = serde_json::to_vec(&merged).map_err(|e| {
        warn!("Failed to serialize energy memory: {e}");
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to serialize energy memory".to_string(),
        )
    })?;
    if bytes.len() > MAX_ENERGY_MEMORY_PAYLOAD_BYTES {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            "Energy memory payload exceeds maximum size".to_string(),
        ));
    }
    if let Some(parent) = path.parent() {
        let _ = tokio::fs::create_dir_all(parent).await;
    }
    let tmp = path.with_extension("json.tmp");
    tokio::fs::write(&tmp, &bytes).await.map_err(|e| {
        warn!("Failed to write energy memory temp: {e}");
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to persist energy memory".to_string(),
        )
    })?;
    tokio::fs::rename(&tmp, &path).await.map_err(|e| {
        warn!("Failed to rename energy memory file: {e}");
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to finalize energy memory".to_string(),
        )
    })?;

    Ok(Json(merged))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_playlist(id: &str, name: &str, updated_at: i64, deleted_at: Option<i64>) -> SyncedPlaylist {
        SyncedPlaylist {
            id: id.to_string(),
            name: name.to_string(),
            description: None,
            custom_cover_art: None,
            track_ids: vec!["t1".to_string()],
            tracks_snapshot: Vec::new(),
            origin: "local".to_string(),
            source_server_playlist_id: None,
            created_at: 1000,
            updated_at,
            deleted_at,
        }
    }

    #[test]
    fn merge_lww_and_tombstone_semantics() {
        let existing = vec![
            sample_playlist("pl-1", "Old Name", 2000, None),
            sample_playlist("pl-2", "Keep Me", 3000, None),
            sample_playlist("pl-3", "Deleted Remote", 4000, Some(4000)),
        ];
        let incoming = vec![
            sample_playlist("pl-1", "New Name", 2500, None),
            sample_playlist("pl-2", "Stale Update", 2500, None),
            sample_playlist("pl-3", "Stale Resurrection", 3500, None),
            sample_playlist("pl-4", "Brand New", 5000, None),
        ];

        let merged = merge_playlists(existing, incoming);
        let by_id: HashMap<_, _> = merged.into_iter().map(|p| (p.id.clone(), p)).collect();

        assert_eq!(by_id["pl-1"].name, "New Name");
        assert_eq!(by_id["pl-2"].name, "Keep Me");
        assert!(by_id["pl-3"].deleted_at.is_some());
        assert_eq!(by_id["pl-4"].name, "Brand New");
    }

    #[test]
    fn account_hash_is_case_insensitive_and_hex() {
        let h1 = account_filename_hash("Alice");
        let h2 = account_filename_hash("  alice ");
        assert_eq!(h1, h2);
        assert_eq!(h1.len(), 64);
        assert!(h1.chars().all(|c| c.is_ascii_hexdigit()));
    }
}
