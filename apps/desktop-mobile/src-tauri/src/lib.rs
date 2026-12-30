mod catalog_commands;
mod discord_rpc;
mod local_folders;
mod media_protocol;
mod mpris;
mod native_audio;
mod tray;
mod tray_audio;
mod updater;

use emify_audio::TransitionPlan;
use emify_protocol::{CastTarget, TransitionMode};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;

static AUTO_CMD_QUEUE_LOCK: Mutex<()> = Mutex::new(());
static OFFLINE_INDEX_LOCK: Mutex<()> = Mutex::new(());
const MAX_AUTO_CMD_BYTES: usize = 64 * 1024; // 64 KB per command
const MAX_AUTO_CMD_QUEUE_LINES: usize = 256;
const MAX_AUTO_CMD_QUEUE_BYTES: usize = 512 * 1024; // 512 KB total FIFO queue cap
const MAX_OFFLINE_DOWNLOAD_BYTES: u64 = 256 * 1024 * 1024; // 256 MiB max offline audio track size

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AutoCredentials {
    navidrome_url: String,
    username: String,
    password: String,
    max_bit_rate: u32,
    stream_format: String,
    infinite_queue: bool,
    scrobble_enabled: bool,
    crossfade_sec: f32,
}

#[tauri::command]
fn compute_transition_plan(
    mode: TransitionMode,
    outgoing_bpm: Option<f32>,
    incoming_bpm: Option<f32>,
) -> TransitionPlan {
    TransitionPlan::compute(mode, outgoing_bpm, incoming_bpm)
}

#[tauri::command]
fn save_auto_credentials(
    app: tauri::AppHandle,
    navidrome_url: String,
    username: String,
    password: String,
    max_bit_rate: Option<u32>,
    stream_format: Option<String>,
    infinite_queue: Option<bool>,
    scrobble_enabled: Option<bool>,
    crossfade_sec: Option<f32>,
) -> Result<(), String> {
    let trimmed_url = navidrome_url.trim();
    if !trimmed_url.starts_with("http://") && !trimmed_url.starts_with("https://") {
        return Err("Invalid Navidrome URL scheme; only http:// and https:// are allowed".into());
    }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("gamify_auto_config.json");
    let safe_crossfade = crossfade_sec
        .filter(|v| v.is_finite())
        .map(|v| v.clamp(0.0, 30.0))
        .unwrap_or(0.0);
    let payload = AutoCredentials {
        navidrome_url: trimmed_url.to_string(),
        username,
        password,
        max_bit_rate: max_bit_rate.unwrap_or(0),
        stream_format: stream_format.unwrap_or_default(),
        infinite_queue: infinite_queue.unwrap_or(true),
        scrobble_enabled: scrobble_enabled.unwrap_or(true),
        crossfade_sec: safe_crossfade,
    };
    let json = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
    let tmp = dir.join("gamify_auto_config.json.tmp");
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

#[tauri::command]
fn clear_auto_credentials(app: tauri::AppHandle) -> Result<(), String> {
    if let Ok(dir) = app.path().app_data_dir() {
        let _guard = AUTO_CMD_QUEUE_LOCK.lock().ok();
        for name in [
            "gamify_auto_config.json",
            "gamify_auto_resume.json",
            "gamify_auto_state.json",
            "gamify_auto_cmd.json",
            "gamify_auto_cmd_queue.jsonl",
        ] {
            let _ = std::fs::remove_file(dir.join(name));
        }
    }
    Ok(())
}

#[tauri::command]
fn auto_player_command(app: tauri::AppHandle, command_json: String) -> Result<(), String> {
    if command_json.len() > MAX_AUTO_CMD_BYTES {
        return Err(format!(
            "Auto command exceeds maximum size of {MAX_AUTO_CMD_BYTES} bytes"
        ));
    }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // Normalize to compact single-line JSON so each command occupies exactly one JSONL line.
    let compact_line = serde_json::from_str::<serde_json::Value>(&command_json)
        .and_then(|v| serde_json::to_string(&v))
        .unwrap_or_else(|_| command_json.replace(['\r', '\n'], " "));
    if compact_line.len() > MAX_AUTO_CMD_BYTES {
        return Err(format!(
            "Normalized auto command exceeds maximum size of {MAX_AUTO_CMD_BYTES} bytes"
        ));
    }
    let queue_path = dir.join("gamify_auto_cmd_queue.jsonl");
    let _guard = AUTO_CMD_QUEUE_LOCK
        .lock()
        .map_err(|_| "Failed to lock auto command queue".to_string())?;

    // Enforce max queue lines (256) and max queue size (512 KB), trimming oldest or rotating.
    let mut lines: Vec<String> = match std::fs::metadata(&queue_path) {
        Ok(meta) if meta.len() as usize > MAX_AUTO_CMD_QUEUE_BYTES * 2 => {
            // Queue file grew far beyond cap (e.g. external corruption): rotate cleanly without OOM.
            Vec::new()
        }
        Ok(_) => std::fs::read_to_string(&queue_path)
            .unwrap_or_default()
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty() && l.len() <= MAX_AUTO_CMD_BYTES)
            .map(ToString::to_string)
            .collect(),
        Err(_) => Vec::new(),
    };
    lines.push(compact_line);

    // Keep newest lines within both line-count and byte-size caps.
    if lines.len() > MAX_AUTO_CMD_QUEUE_LINES {
        let drop_count = lines.len() - MAX_AUTO_CMD_QUEUE_LINES;
        lines.drain(0..drop_count);
    }
    let mut total_bytes: usize = lines.iter().map(|l| l.len() + 1).sum();
    while total_bytes > MAX_AUTO_CMD_QUEUE_BYTES && lines.len() > 1 {
        let removed = lines.remove(0);
        total_bytes = total_bytes.saturating_sub(removed.len() + 1);
    }

    let tmp_path = dir.join("gamify_auto_cmd_queue.jsonl.tmp");
    let mut file = std::fs::File::create(&tmp_path).map_err(|e| e.to_string())?;
    for line in &lines {
        writeln!(file, "{line}").map_err(|e| e.to_string())?;
    }
    file.flush().map_err(|e| e.to_string())?;
    drop(file);
    if std::fs::rename(&tmp_path, &queue_path).is_err() {
        let mut fallback = std::fs::File::create(&queue_path).map_err(|e| e.to_string())?;
        for line in &lines {
            writeln!(fallback, "{line}").map_err(|e| e.to_string())?;
        }
        fallback.flush().map_err(|e| e.to_string())?;
        let _ = std::fs::remove_file(&tmp_path);
    }
    Ok(())
}

#[tauri::command]
fn auto_player_state(app: tauri::AppHandle) -> Option<String> {
    let dir = app.path().app_data_dir().ok()?;
    let path = dir.join("gamify_auto_state.json");
    std::fs::read_to_string(path).ok()
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct OfflineTrackEntry {
    id: String,
    file_name: String,
    mime_type: String,
    size_bytes: u64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    artist: String,
    #[serde(default)]
    album: String,
    #[serde(default)]
    duration_secs: u32,
}

fn offline_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("offline_tracks");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn sanitize_track_filename(track_id: &str) -> String {
    let cleaned: String = track_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "track".to_string()
    } else {
        cleaned
    }
}

fn ext_for_mime(mime_type: &str) -> &'static str {
    let m = mime_type.to_ascii_lowercase();
    if m.contains("flac") {
        "flac"
    } else if m.contains("opus") || m.contains("ogg") {
        "ogg"
    } else if m.contains("mp4") || m.contains("m4a") || m.contains("aac") {
        "m4a"
    } else if m.contains("wav") {
        "wav"
    } else if m.contains("webm") {
        "webm"
    } else {
        "mp3"
    }
}

fn load_offline_index(dir: &Path) -> HashMap<String, OfflineTrackEntry> {
    let path = dir.join("index.json");
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<HashMap<String, OfflineTrackEntry>>(&raw).ok())
        .unwrap_or_default()
}

fn save_offline_index(
    dir: &Path,
    index: &HashMap<String, OfflineTrackEntry>,
) -> Result<(), String> {
    let tmp = dir.join("index.json.tmp");
    let dst = dir.join("index.json");
    let json = serde_json::to_string(index).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &dst).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn offline_fs_save_track_raw(
    app: tauri::AppHandle,
    registry: tauri::State<'_, media_protocol::MediaRegistry>,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected raw binary body for offline_fs_save_track_raw".to_string());
    };
    let header_str = |name: &str| -> String {
        request
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string()
    };
    let track_id = header_str("x-track-id");
    if track_id.is_empty() {
        return Err("Missing x-track-id header".to_string());
    }
    let mime_type = header_str("x-mime-type");
    let title = header_str("x-title");
    let artist = header_str("x-artist");
    let album = header_str("x-album");
    let duration_secs: u32 = header_str("x-duration-secs").parse().unwrap_or(0);

    let dir = offline_dir(&app)?;
    let ext = ext_for_mime(&mime_type);
    let file_name = format!("{}.{}", sanitize_track_filename(&track_id), ext);
    let tmp = dir.join(format!("{file_name}.tmp"));
    let dst = dir.join(&file_name);
    let size_bytes = bytes.len() as u64;
    std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &dst).map_err(|e| e.to_string())?;

    {
        let _guard = OFFLINE_INDEX_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut index = load_offline_index(&dir);
        if let Some(prev) = index.get(&track_id) {
            if prev.file_name != file_name {
                let _ = std::fs::remove_file(dir.join(&prev.file_name));
            }
        }
        index.insert(
            track_id.clone(),
            OfflineTrackEntry {
                id: track_id.clone(),
                file_name,
                mime_type: mime_type.clone(),
                size_bytes,
                title,
                artist,
                album,
                duration_secs,
            },
        );
        save_offline_index(&dir, &index)?;
    }

    registry.insert(
        format!("offline/{}", sanitize_track_filename(&track_id)),
        media_protocol::MediaEntry::File {
            path: dst.clone(),
            mime: if mime_type.is_empty() {
                "audio/mpeg".to_string()
            } else {
                mime_type
            },
            sandbox_csp: false,
        },
    );

    Ok(format!("file://{}", dst.to_string_lossy()))
}

#[tauri::command]
fn offline_fs_save_track(
    app: tauri::AppHandle,
    registry: tauri::State<'_, media_protocol::MediaRegistry>,
    track_id: String,
    bytes: Vec<u8>,
    mime_type: String,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    duration_secs: Option<u32>,
) -> Result<String, String> {
    let dir = offline_dir(&app)?;
    let ext = ext_for_mime(&mime_type);
    let sanitized_id = sanitize_track_filename(&track_id);
    let file_name = format!("{sanitized_id}.{ext}");
    let tmp = dir.join(format!("{file_name}.tmp"));
    let dst = dir.join(&file_name);
    let size_bytes = bytes.len() as u64;
    std::fs::write(&tmp, &bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &dst).map_err(|e| e.to_string())?;

    {
        let _guard = OFFLINE_INDEX_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut index = load_offline_index(&dir);
        if let Some(prev) = index.get(&track_id) {
            if prev.file_name != file_name {
                let _ = std::fs::remove_file(dir.join(&prev.file_name));
            }
        }
        index.insert(
            track_id.clone(),
            OfflineTrackEntry {
                id: track_id,
                file_name,
                mime_type: mime_type.clone(),
                size_bytes,
                title: title.unwrap_or_default(),
                artist: artist.unwrap_or_default(),
                album: album.unwrap_or_default(),
                duration_secs: duration_secs.unwrap_or(0),
            },
        );
        save_offline_index(&dir, &index)?;
    }

    registry.insert(
        format!("offline/{sanitized_id}"),
        media_protocol::MediaEntry::File {
            path: dst.clone(),
            mime: if mime_type.is_empty() {
                "audio/mpeg".to_string()
            } else {
                mime_type
            },
            sandbox_csp: false,
        },
    );

    Ok(format!("file://{}", dst.to_string_lossy()))
}

#[tauri::command]
fn offline_fs_read_track_url(
    app: tauri::AppHandle,
    registry: tauri::State<'_, media_protocol::MediaRegistry>,
    track_id: String,
) -> Option<String> {
    let dir = offline_dir(&app).ok()?;
    let index = load_offline_index(&dir);
    let entry = index.get(&track_id)?;
    let path = dir.join(&entry.file_name);
    if path.exists() {
        registry.insert(
            format!("offline/{}", sanitize_track_filename(&track_id)),
            media_protocol::MediaEntry::File {
                path: path.clone(),
                mime: if entry.mime_type.is_empty() {
                    "audio/mpeg".to_string()
                } else {
                    entry.mime_type.clone()
                },
                sandbox_csp: false,
            },
        );
        Some(format!("file://{}", path.to_string_lossy()))
    } else {
        None
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct OfflineDownloadTrackMeta {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    artist: Option<String>,
    #[serde(default)]
    album: Option<String>,
    #[serde(default)]
    duration_secs: Option<f64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct OfflineDownloadTrackResult {
    native_url: String,
    size_bytes: u64,
    mime_type: String,
}

async fn download_offline_track_to_dir(
    dir: &Path,
    registry: &media_protocol::MediaRegistry,
    track_id: &str,
    raw_url: &str,
    mime_type_hint: Option<&str>,
    title: String,
    artist: String,
    album: String,
    duration_secs: u32,
    max_bytes: u64,
) -> Result<OfflineDownloadTrackResult, String> {
    use tokio::io::{AsyncWriteExt, BufWriter};

    let trimmed_id = track_id.trim();
    if trimmed_id.is_empty() {
        return Err("Missing trackId for offline track download".to_string());
    }
    let trimmed_url = raw_url.trim();
    if trimmed_url.is_empty() || trimmed_url.chars().any(|c| c.is_control()) {
        return Err("Invalid offline download URL".to_string());
    }
    let parsed_url =
        url::Url::parse(trimmed_url).map_err(|e| format!("Invalid offline download URL: {e}"))?;
    if parsed_url.scheme() != "http" && parsed_url.scheme() != "https" {
        return Err("Offline track download URL must use http:// or https://".to_string());
    }

    tokio::fs::create_dir_all(dir)
        .await
        .map_err(|e| e.to_string())?;

    let client = emify_core::build_streaming_http_client();
    let mut resp = client
        .get(parsed_url)
        .send()
        .await
        .map_err(|e| format!("Offline track HTTP request failed: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!(
            "Offline track download failed with HTTP {}",
            resp.status()
        ));
    }

    if let Some(cl) = resp.content_length() {
        if cl > max_bytes {
            return Err(format!(
                "Offline track exceeds maximum allowed size ({cl} > {max_bytes} bytes)"
            ));
        }
    }

    let hint_mime = mime_type_hint
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("application/octet-stream"));
    let header_mime = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| raw.split(';').next())
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("application/octet-stream"))
        .map(|s| s.to_ascii_lowercase());
    let resolved_mime = match (header_mime, hint_mime) {
        (Some(h), _) if h.starts_with("audio/") => h,
        (_, Some(hint)) => hint.to_string(),
        (Some(h), None) => h,
        (None, None) => "audio/mpeg".to_string(),
    };

    let ext = ext_for_mime(&resolved_mime);
    let sanitized_id = sanitize_track_filename(trimmed_id);
    let file_name = format!("{sanitized_id}.{ext}");
    let unique_nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = dir.join(format!("{file_name}.{unique_nonce}.tmp"));
    let dst = dir.join(&file_name);

    let file = tokio::fs::File::create(&tmp)
        .await
        .map_err(|e| e.to_string())?;
    let mut writer = BufWriter::with_capacity(64 * 1024, file);
    let mut size_bytes: u64 = 0;

    let stream_res: Result<(), String> = async {
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| format!("Error reading offline audio stream chunk: {e}"))?
        {
            size_bytes = size_bytes.saturating_add(chunk.len() as u64);
            if size_bytes > max_bytes {
                return Err(format!(
                    "Offline track exceeded maximum allowed size of {max_bytes} bytes"
                ));
            }
            writer
                .write_all(&chunk)
                .await
                .map_err(|e| format!("Failed writing offline audio chunk: {e}"))?;
        }
        writer
            .flush()
            .await
            .map_err(|e| format!("Failed flushing offline audio file: {e}"))?;
        Ok(())
    }
    .await;

    drop(writer);
    if let Err(err) = stream_res {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(err);
    }

    if let Err(err) = tokio::fs::rename(&tmp, &dst).await {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(format!("Failed finalizing offline track file: {err}"));
    }

    {
        let _guard = OFFLINE_INDEX_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut index = load_offline_index(dir);
        if let Some(prev) = index.get(trimmed_id) {
            if prev.file_name != file_name {
                let _ = std::fs::remove_file(dir.join(&prev.file_name));
            }
        }
        index.insert(
            trimmed_id.to_string(),
            OfflineTrackEntry {
                id: trimmed_id.to_string(),
                file_name,
                mime_type: resolved_mime.clone(),
                size_bytes,
                title,
                artist,
                album,
                duration_secs,
            },
        );
        save_offline_index(dir, &index)?;
    }

    registry.insert(
        format!("offline/{sanitized_id}"),
        media_protocol::MediaEntry::File {
            path: dst.clone(),
            mime: resolved_mime.clone(),
            sandbox_csp: false,
        },
    );

    Ok(OfflineDownloadTrackResult {
        native_url: format!("file://{}", dst.to_string_lossy()),
        size_bytes,
        mime_type: resolved_mime,
    })
}

#[tauri::command]
async fn offline_fs_download_track(
    app: tauri::AppHandle,
    registry: tauri::State<'_, media_protocol::MediaRegistry>,
    track_id: String,
    url: String,
    mime_type: Option<String>,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    duration_secs: Option<f64>,
    meta: Option<OfflineDownloadTrackMeta>,
) -> Result<OfflineDownloadTrackResult, String> {
    let dir = offline_dir(&app)?;
    let meta = meta.unwrap_or_default();
    let resolved_title = title.or(meta.title).unwrap_or_default();
    let resolved_artist = artist.or(meta.artist).unwrap_or_default();
    let resolved_album = album.or(meta.album).unwrap_or_default();
    let resolved_duration = duration_secs
        .or(meta.duration_secs)
        .filter(|d| d.is_finite() && *d >= 0.0)
        .map(|d| d.round() as u32)
        .unwrap_or(0);

    download_offline_track_to_dir(
        &dir,
        &registry,
        &track_id,
        &url,
        mime_type.as_deref(),
        resolved_title,
        resolved_artist,
        resolved_album,
        resolved_duration,
        MAX_OFFLINE_DOWNLOAD_BYTES,
    )
    .await
}

#[tauri::command]
fn offline_fs_delete_track(
    app: tauri::AppHandle,
    registry: tauri::State<'_, media_protocol::MediaRegistry>,
    track_id: String,
) -> Result<(), String> {
    let dir = offline_dir(&app)?;
    {
        let _guard = OFFLINE_INDEX_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut index = load_offline_index(&dir);
        if let Some(entry) = index.remove(&track_id) {
            let _ = std::fs::remove_file(dir.join(entry.file_name));
            save_offline_index(&dir, &index)?;
        }
    }
    registry.remove(&format!("offline/{}", sanitize_track_filename(&track_id)));
    Ok(())
}

#[tauri::command]
fn offline_fs_list_tracks(app: tauri::AppHandle) -> Vec<String> {
    let Ok(dir) = offline_dir(&app) else {
        return Vec::new();
    };
    let index = load_offline_index(&dir);
    index
        .into_iter()
        .filter(|(_, entry)| dir.join(&entry.file_name).exists())
        .map(|(id, _)| id)
        .collect()
}

#[tauri::command]
fn offline_fs_get_usage_bytes(app: tauri::AppHandle) -> u64 {
    let Ok(dir) = offline_dir(&app) else {
        return 0;
    };
    let index = load_offline_index(&dir);
    index
        .values()
        .filter(|entry| dir.join(&entry.file_name).exists())
        .map(|entry| entry.size_bytes)
        .sum()
}

#[tauri::command]
fn window_minimize(window: tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(desktop)]
    {
        window.minimize().map_err(|e| e.to_string())?;
    }
    #[cfg(not(desktop))]
    {
        let _ = window;
    }
    Ok(())
}

#[tauri::command]
fn window_toggle_maximize(window: tauri::WebviewWindow) -> Result<bool, String> {
    #[cfg(desktop)]
    {
        let is_max = window.is_maximized().map_err(|e| e.to_string())?;
        if is_max {
            window.unmaximize().map_err(|e| e.to_string())?;
            return Ok(false);
        } else {
            window.maximize().map_err(|e| e.to_string())?;
            return Ok(true);
        }
    }
    #[cfg(not(desktop))]
    {
        let _ = window;
        Ok(false)
    }
}

#[tauri::command]
fn window_close(window: tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(desktop)]
    {
        window.close().map_err(|e| e.to_string())?;
    }
    #[cfg(not(desktop))]
    {
        let _ = window;
    }
    Ok(())
}

#[tauri::command]
fn window_start_dragging(window: tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(desktop)]
    {
        window.start_dragging().map_err(|e| e.to_string())?;
    }
    #[cfg(not(desktop))]
    {
        let _ = window;
    }
    Ok(())
}

#[tauri::command]
fn get_device_hostname() -> String {
    if let Ok(name) = std::env::var("HOSTNAME").or_else(|_| std::env::var("COMPUTERNAME")) {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    #[cfg(unix)]
    if let Ok(content) = std::fs::read_to_string("/etc/hostname") {
        let trimmed = content.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    String::new()
}

#[tauri::command]
fn window_set_title(window: tauri::WebviewWindow, title: String) -> Result<(), String> {
    #[cfg(desktop)]
    {
        window.set_title(&title).map_err(|e| e.to_string())?;
    }
    #[cfg(not(desktop))]
    {
        let _ = (window, title);
    }
    Ok(())
}

#[derive(serde::Serialize)]
struct CompanionSidecarStatus {
    installed: bool,
    running: bool,
    url: String,
    #[serde(rename = "binaryPath", skip_serializing_if = "Option::is_none")]
    binary_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

struct CompanionSidecarState {
    child: std::sync::Mutex<Option<std::process::Child>>,
    last_error: std::sync::Mutex<Option<String>>,
    logs: std::sync::Arc<std::sync::Mutex<VecDeque<String>>>,
    local_ipc_token: String,
}

fn generate_local_ipc_token() -> String {
    #[cfg(unix)]
    {
        use std::io::Read;
        if let Ok(mut file) = std::fs::File::open("/dev/urandom") {
            let mut buf = [0u8; 32];
            if file.read_exact(&mut buf).is_ok() {
                let mut hex = String::with_capacity(64);
                for byte in buf {
                    use std::fmt::Write;
                    let _ = write!(&mut hex, "{byte:02x}");
                }
                return hex;
            }
        }
    }
    // Cross-platform CSPRNG-seeded fallback using std::collections::hash_map::RandomState
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    let mut seed = Vec::with_capacity(48);
    for i in 0u64..4 {
        let mut h = RandomState::new().build_hasher();
        h.write_u64(i);
        seed.extend_from_slice(&h.finish().to_le_bytes());
    }
    let now_nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    seed.extend_from_slice(&now_nanos.to_le_bytes());
    sha256_hex_bytes(&seed)
}

impl CompanionSidecarState {
    fn new() -> Self {
        Self {
            child: std::sync::Mutex::new(None),
            last_error: std::sync::Mutex::new(None),
            logs: std::sync::Arc::new(std::sync::Mutex::new(VecDeque::with_capacity(200))),
            local_ipc_token: generate_local_ipc_token(),
        }
    }

    fn push_log_to(logs: &std::sync::Mutex<VecDeque<String>>, line: String) {
        if let Ok(mut guard) = logs.lock() {
            if guard.len() >= 200 {
                guard.pop_front();
            }
            guard.push_back(line);
        }
    }

    fn push_log(&self, line: String) {
        Self::push_log_to(&self.logs, line);
    }
}

#[tauri::command]
fn companion_sidecar_logs(state: tauri::State<'_, CompanionSidecarState>) -> Vec<String> {
    state
        .logs
        .lock()
        .map(|g| g.iter().cloned().collect())
        .unwrap_or_default()
}

#[tauri::command]
async fn cast_scan_lan() -> Vec<CastTarget> {
    Vec::new()
}

fn find_gci_companion_binary(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    let bin_name = if cfg!(target_os = "windows") {
        "emify-companion.exe"
    } else {
        "emify-companion"
    };
    let mut candidates: Vec<std::path::PathBuf> = Vec::new();
    // Always prefer the bundled read-only resource_dir binary before any user-writable directory.
    if let Ok(res_dir) = app.path().resource_dir() {
        candidates.push(res_dir.join("bin").join(bin_name));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join(bin_name));
            candidates.push(parent.join("bin").join(bin_name));
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        candidates.push(std::path::PathBuf::from("/usr/local/bin/emify-companion"));
        candidates.push(std::path::PathBuf::from("/usr/bin/emify-companion"));
    }
    #[cfg(debug_assertions)]
    {
        if let Ok(data_dir) = app.path().app_data_dir() {
            candidates.push(data_dir.join("gci-toolset").join(bin_name));
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

#[tauri::command]
fn companion_sidecar_status(
    app: tauri::AppHandle,
    state: tauri::State<'_, CompanionSidecarState>,
) -> CompanionSidecarStatus {
    let bin = find_gci_companion_binary(&app);
    let mut running = false;
    if let Ok(mut guard) = state.child.lock() {
        if let Some(child) = guard.as_mut() {
            match child.try_wait() {
                Ok(None) => running = true,
                _ => {
                    *guard = None;
                }
            }
        }
    }
    let error = state.last_error.lock().ok().and_then(|g| g.clone());
    CompanionSidecarStatus {
        installed: bin.is_some(),
        running,
        url: "http://127.0.0.1:4534".to_string(),
        binary_path: bin.map(|p| p.to_string_lossy().to_string()),
        error,
    }
}

#[tauri::command]
fn companion_sidecar_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, CompanionSidecarState>,
    navidrome_url: Option<String>,
    music_dir: Option<String>,
) -> CompanionSidecarStatus {
    let Some(bin) = find_gci_companion_binary(&app) else {
        let msg = "GCI - Toolset (emify-companion) is not installed. Install the optional GCI - Toolset add-on to enable local features.".to_string();
        if let Ok(mut e) = state.last_error.lock() {
            *e = Some(msg.clone());
        }
        return CompanionSidecarStatus {
            installed: false,
            running: false,
            url: "http://127.0.0.1:4534".to_string(),
            binary_path: None,
            error: Some(msg),
        };
    };

    if let Ok(mut guard) = state.child.lock() {
        if let Some(child) = guard.as_mut() {
            if matches!(child.try_wait(), Ok(None)) {
                return CompanionSidecarStatus {
                    installed: true,
                    running: true,
                    url: "http://127.0.0.1:4534".to_string(),
                    binary_path: Some(bin.to_string_lossy().to_string()),
                    error: None,
                };
            }
            *guard = None;
        }

        let resolved_music_dir = music_dir
            .filter(|d| {
                let t = d.trim();
                !t.is_empty()
                    && !t.contains('\0')
                    && !t.contains("..")
                    && std::path::Path::new(t).is_absolute()
            })
            .unwrap_or_else(|| {
                app.path()
                    .audio_dir()
                    .or_else(|_| app.path().app_data_dir())
                    .map(|p| p.join("Gamify").to_string_lossy().to_string())
                    .unwrap_or_else(|_| ".".to_string())
            });
        let resolved_data_dir = app
            .path()
            .app_data_dir()
            .map(|p| p.join("gci-data").to_string_lossy().to_string())
            .unwrap_or_else(|_| ".".to_string());
        let _ = std::fs::create_dir_all(&resolved_music_dir);
        let _ = std::fs::create_dir_all(&resolved_data_dir);

        let mut cmd = std::process::Command::new(&bin);
        cmd.env("EMIFY_GCI_MODE", "1")
            .env("EMIFY_LOCAL_IPC_TOKEN", &state.local_ipc_token)
            .env("EMIFY_BIND", "127.0.0.1:4534")
            .env("BIND_ADDR", "127.0.0.1:4534")
            .env("DATA_DIR", &resolved_data_dir)
            .env("MUSIC_DIR", &resolved_music_dir)
            .env("MUSIC_LIBRARY_DIR", &resolved_music_dir)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        if let Some(url) = navidrome_url {
            let trimmed = url.trim();
            if (trimmed.starts_with("http://") || trimmed.starts_with("https://"))
                && !trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
            {
                cmd.env("NAVIDROME_URL", trimmed);
            }
        }
        match cmd.spawn() {
            Ok(mut child) => {
                state.push_log(format!("[sidecar] started {}", bin.display()));
                if let Some(stdout) = child.stdout.take() {
                    let logs_out = std::sync::Arc::clone(&state.logs);
                    std::thread::spawn(move || {
                        use std::io::{BufRead, BufReader};
                        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                            let trimmed = line.trim();
                            if !trimmed.is_empty() {
                                CompanionSidecarState::push_log_to(
                                    &logs_out,
                                    format!("[stdout] {trimmed}"),
                                );
                            }
                        }
                    });
                }
                if let Some(stderr) = child.stderr.take() {
                    let logs_err = std::sync::Arc::clone(&state.logs);
                    std::thread::spawn(move || {
                        use std::io::{BufRead, BufReader};
                        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                            let trimmed = line.trim();
                            if !trimmed.is_empty() {
                                CompanionSidecarState::push_log_to(
                                    &logs_err,
                                    format!("[stderr] {trimmed}"),
                                );
                            }
                        }
                    });
                }
                *guard = Some(child);
                if let Ok(mut e) = state.last_error.lock() {
                    *e = None;
                }
                return CompanionSidecarStatus {
                    installed: true,
                    running: true,
                    url: "http://127.0.0.1:4534".to_string(),
                    binary_path: Some(bin.to_string_lossy().to_string()),
                    error: None,
                };
            }
            Err(err) => {
                let msg = format!("Failed to launch GCI - Toolset: {err}");
                state.push_log(format!("[sidecar] {msg}"));
                if let Ok(mut e) = state.last_error.lock() {
                    *e = Some(msg.clone());
                }
                return CompanionSidecarStatus {
                    installed: true,
                    running: false,
                    url: "http://127.0.0.1:4534".to_string(),
                    binary_path: Some(bin.to_string_lossy().to_string()),
                    error: Some(msg),
                };
            }
        }
    }

    CompanionSidecarStatus {
        installed: true,
        running: false,
        url: "http://127.0.0.1:4534".to_string(),
        binary_path: Some(bin.to_string_lossy().to_string()),
        error: Some("Unable to lock sidecar state".to_string()),
    }
}

#[tauri::command]
fn companion_sidecar_stop(
    app: tauri::AppHandle,
    state: tauri::State<'_, CompanionSidecarState>,
) -> CompanionSidecarStatus {
    if let Ok(mut guard) = state.child.lock() {
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
            state.push_log("[sidecar] stopped".to_string());
        }
    }
    let bin = find_gci_companion_binary(&app);
    CompanionSidecarStatus {
        installed: bin.is_some(),
        running: false,
        url: "http://127.0.0.1:4534".to_string(),
        binary_path: bin.map(|p| p.to_string_lossy().to_string()),
        error: None,
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalUpdateVerifyResult {
    valid: bool,
    computed_sha256: String,
    file_path: String,
}

fn is_safe_update_filename(filename: &str) -> bool {
    let trimmed = filename.trim();
    !trimmed.is_empty()
        && trimmed != "."
        && trimmed != ".."
        && !trimmed.contains('/')
        && !trimmed.contains('\\')
        && !trimmed.contains('\0')
        && !trimmed.contains("..")
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
}

fn sha256_hex_bytes(data: &[u8]) -> String {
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
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(((data.len() + 9 + 63) / 64) * 64);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            let j = i * 4;
            w[i] = u32::from_be_bytes([chunk[j], chunk[j + 1], chunk[j + 2], chunk[j + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = String::with_capacity(64);
    for word in h {
        use std::fmt::Write;
        let _ = write!(&mut out, "{word:08x}");
    }
    out
}

#[tauri::command]
fn local_update_verify_sha256(
    app: tauri::AppHandle,
    filename: String,
    expected_sha256: String,
) -> Result<LocalUpdateVerifyResult, String> {
    if !is_safe_update_filename(&filename) {
        return Err("Invalid update filename".into());
    }
    let expected = expected_sha256.trim().to_ascii_lowercase();
    if expected.len() != 64 || !expected.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("Invalid expected SHA-256 digest".into());
    }

    let updates_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("updates-cache");
    std::fs::create_dir_all(&updates_dir).map_err(|e| e.to_string())?;

    let canonical_dir = std::fs::canonicalize(&updates_dir).map_err(|e| e.to_string())?;
    let target = updates_dir.join(filename.trim());
    let canonical_target = std::fs::canonicalize(&target)
        .map_err(|_| "Cached update file not found".to_string())?;
    if !canonical_target.starts_with(&canonical_dir) {
        return Err("Update path escapes updates-cache directory".into());
    }

    let bytes = std::fs::read(&canonical_target).map_err(|e| e.to_string())?;
    let computed = sha256_hex_bytes(&bytes);
    let mut diff = 0u8;
    for (a, b) in computed.bytes().zip(expected.bytes()) {
        diff |= a ^ b;
    }

    if diff != 0 {
        let _ = std::fs::remove_file(&canonical_target);
        return Err(format!(
            "SHA-256 checksum mismatch (expected {expected}, got {computed}); deleted unverified file"
        ));
    }

    Ok(LocalUpdateVerifyResult {
        valid: true,
        computed_sha256: computed,
        file_path: canonical_target.to_string_lossy().to_string(),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MiniPlayerResult {
    enabled: bool,
    always_on_top: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShortcutUpdateResult {
    ok: bool,
    registered: HashMap<String, bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FloatingLyricStatus {
    open: bool,
    click_through: bool,
}

struct DesktopShellState {
    #[cfg(desktop)]
    mini_player_active: Mutex<bool>,
    #[cfg(desktop)]
    saved_bounds: Mutex<Option<(i32, i32, u32, u32)>>,
    shortcuts: Mutex<HashMap<String, String>>,
    #[cfg(desktop)]
    floating_lyric_open: Mutex<bool>,
    #[cfg(desktop)]
    floating_lyric_click_through: Mutex<bool>,
}

impl DesktopShellState {
    fn new() -> Self {
        let mut defaults = HashMap::new();
        defaults.insert("starTrack".to_string(), "CommandOrControl+Alt+S".to_string());
        defaults.insert("toggleFloatingLyrics".to_string(), "CommandOrControl+Alt+L".to_string());
        Self {
            #[cfg(desktop)]
            mini_player_active: Mutex::new(false),
            #[cfg(desktop)]
            saved_bounds: Mutex::new(None),
            shortcuts: Mutex::new(defaults),
            #[cfg(desktop)]
            floating_lyric_open: Mutex::new(false),
            #[cfg(desktop)]
            floating_lyric_click_through: Mutex::new(false),
        }
    }
}

#[tauri::command]
fn desktop_set_mini_player(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, DesktopShellState>,
    enabled: bool,
    always_on_top: Option<bool>,
) -> Result<MiniPlayerResult, String> {
    let want_on_top = always_on_top.unwrap_or(true);
    #[cfg(desktop)]
    {
        use tauri::{LogicalSize, PhysicalPosition, PhysicalSize};
        let mut active = state
            .mini_player_active
            .lock()
            .map_err(|_| "Failed to lock mini-player state".to_string())?;
        if enabled && !*active {
            let pos = window.outer_position().ok();
            let size = window.inner_size().ok();
            if let (Some(p), Some(s)) = (pos, size) {
                if let Ok(mut bounds) = state.saved_bounds.lock() {
                    *bounds = Some((p.x, p.y, s.width, s.height));
                }
            }
            let _ = window.unmaximize();
            let _ = window.set_min_size(Some(LogicalSize::new(320.0, 128.0)));
            let _ = window.set_size(LogicalSize::new(380.0, 156.0));
            let _ = window.set_resizable(false);
            let _ = window.set_always_on_top(want_on_top);
            *active = true;
        } else if !enabled && *active {
            let _ = window.set_always_on_top(false);
            let _ = window.set_resizable(true);
            let _ = window.set_min_size(Some(LogicalSize::new(960.0, 640.0)));
            if let Ok(mut bounds) = state.saved_bounds.lock() {
                if let Some((x, y, w, h)) = bounds.take() {
                    let _ = window.set_size(PhysicalSize::new(w, h));
                    let _ = window.set_position(PhysicalPosition::new(x, y));
                }
            }
            *active = false;
        } else if enabled {
            let _ = window.set_always_on_top(want_on_top);
        }
        {
            use tauri::Emitter;
            let _ = window.emit(
                "emify-media-command",
                serde_json::json!({
                    "action": "mini_player_changed",
                    "enabled": *active,
                    "alwaysOnTop": if *active { want_on_top } else { false },
                }),
            );
        }
        return Ok(MiniPlayerResult {
            enabled: *active,
            always_on_top: if *active { want_on_top } else { false },
        });
    }
    #[cfg(not(desktop))]
    {
        let _ = (window, state, enabled, want_on_top);
        Ok(MiniPlayerResult {
            enabled: false,
            always_on_top: false,
        })
    }
}

#[tauri::command]
fn desktop_update_global_shortcuts(
    state: tauri::State<'_, DesktopShellState>,
    bindings: HashMap<String, String>,
) -> Result<ShortcutUpdateResult, String> {
    let mut registered = HashMap::new();
    if let Ok(mut guard) = state.shortcuts.lock() {
        for (k, v) in bindings {
            let clean = v.trim().to_string();
            let valid = !clean.is_empty();
            if valid {
                guard.insert(k.clone(), clean);
            } else {
                guard.remove(&k);
            }
            registered.insert(k, valid);
        }
    }
    Ok(ShortcutUpdateResult {
        ok: true,
        registered,
    })
}

#[tauri::command]
fn desktop_show_notification(title: String, body: String) -> Result<(), String> {
    let _ = (title, body);
    Ok(())
}

#[tauri::command]
fn floating_lyric_set_open(
    app: tauri::AppHandle,
    state: tauri::State<'_, DesktopShellState>,
    open: bool,
    click_through: Option<bool>,
) -> Result<FloatingLyricStatus, String> {
    let want_ct = click_through.unwrap_or(false);
    #[cfg(desktop)]
    {
        if !open {
            if let Some(win) = app.get_webview_window("floating-lyric") {
                let _ = win.close();
            }
            if let Ok(mut o) = state.floating_lyric_open.lock() {
                *o = false;
            }
            if let Ok(mut ct) = state.floating_lyric_click_through.lock() {
                *ct = false;
            }
            if let Some(main_win) = app.get_webview_window("main") {
                use tauri::Emitter;
                let _ = main_win.emit(
                    "emify-media-command",
                    serde_json::json!({
                        "action": "floating_lyric_changed",
                        "open": false,
                        "clickThrough": false,
                    }),
                );
            }
            return Ok(FloatingLyricStatus {
                open: false,
                click_through: false,
            });
        }
        if app.get_webview_window("floating-lyric").is_none() {
            let _ = tauri::WebviewWindowBuilder::new(
                &app,
                "floating-lyric",
                tauri::WebviewUrl::App("index.html?floatingLyric=1".into()),
            )
            .title("Gamify Floating Lyrics")
            .inner_size(740.0, 88.0)
            .decorations(false)
            .always_on_top(true)
            .resizable(false)
            .skip_taskbar(true)
            .build();
        }
        if let Some(win) = app.get_webview_window("floating-lyric") {
            let _ = win.set_ignore_cursor_events(want_ct);
            let _ = win.show();
        }
        if let Ok(mut o) = state.floating_lyric_open.lock() {
            *o = true;
        }
        if let Ok(mut ct) = state.floating_lyric_click_through.lock() {
            *ct = want_ct;
        }
        if let Some(main_win) = app.get_webview_window("main") {
            use tauri::Emitter;
            let _ = main_win.emit(
                "emify-media-command",
                serde_json::json!({
                    "action": "floating_lyric_changed",
                    "open": true,
                    "clickThrough": want_ct,
                }),
            );
        }
        return Ok(FloatingLyricStatus {
            open: true,
            click_through: want_ct,
        });
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, state, open, want_ct);
        Ok(FloatingLyricStatus {
            open: false,
            click_through: false,
        })
    }
}

#[tauri::command]
fn floating_lyric_set_click_through(
    app: tauri::AppHandle,
    state: tauri::State<'_, DesktopShellState>,
    click_through: bool,
) -> Result<FloatingLyricStatus, String> {
    #[cfg(desktop)]
    {
        if let Ok(mut ct) = state.floating_lyric_click_through.lock() {
            *ct = click_through;
        }
        if let Some(win) = app.get_webview_window("floating-lyric") {
            let _ = win.set_ignore_cursor_events(click_through);
            return Ok(FloatingLyricStatus {
                open: true,
                click_through,
            });
        }
        return Ok(FloatingLyricStatus {
            open: false,
            click_through,
        });
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, state, click_through);
        Ok(FloatingLyricStatus {
            open: false,
            click_through: false,
        })
    }
}

#[tauri::command]
fn floating_lyric_push_frame(
    app: tauri::AppHandle,
    frame: serde_json::Value,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        use tauri::Emitter;
        if let Some(win) = app.get_webview_window("floating-lyric") {
            let _ = win.emit("floating-lyric-frame", frame);
        }
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, frame);
    }
    Ok(())
}

#[cfg(desktop)]
pub(crate) fn configure_linux_webview(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "linux")]
    {
        let _ = window.with_webview(|webview| {
            use webkit2gtk::{
                CacheModel, HardwareAccelerationPolicy, SettingsExt, WebContextExt, WebViewExt,
            };
            let inner = webview.inner();
            if let Some(ctx) = inner.context() {
                ctx.set_cache_model(CacheModel::DocumentViewer);
            }
            if let Some(settings) = inner.settings() {
                settings.set_hardware_acceleration_policy(HardwareAccelerationPolicy::Always);
                settings.set_enable_webgl(true);
                settings.set_enable_smooth_scrolling(true);
                settings.set_enable_page_cache(false);
            }
        });
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = window;
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let media_registry = media_protocol::MediaRegistry::new();
    let media_registry_for_proto = media_registry.clone();

    let app = tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol("emify-media", move |_ctx, req, responder| {
            let reg = media_registry_for_proto.clone();
            std::thread::spawn(move || {
                let res = media_protocol::handle_media_request(&reg, req);
                responder.respond(res);
            });
        })
        .setup(move |app| {
            #[cfg(desktop)]
            if let Some(window) = app.get_webview_window("main") {
                configure_linux_webview(&window);
            }
            app.manage(media_registry);
            app.manage(catalog_commands::CatalogState::open_for_app(app.handle()));
            app.manage(native_audio::NativeAudioState::new(app.handle().clone()));
            app.manage(CompanionSidecarState::new());
            app.manage(DesktopShellState::new());
            app.manage(tray::DesktopPrefsState::load(app.handle()));
            app.manage(tray_audio::TrayAudioState::new());
            app.manage(local_folders::LocalFoldersState::load(app.handle()));
            app.manage(mpris::MprisState::new());
            #[cfg(desktop)]
            {
                let _ = tray::setup_system_tray(app.handle());
                mpris::init_linux_mpris(app.handle());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(desktop)]
            {
                use tauri::Emitter;
                if window.label() == "main" {
                    match event {
                        tauri::WindowEvent::Focused(focused) => {
                            let state = if *focused { "visible" } else { "blurred" };
                            let _ = window.emit(
                                "emify-window-visibility",
                                serde_json::json!({ "state": state }),
                            );
                        }
                        tauri::WindowEvent::CloseRequested { api, .. } => {
                            let should_tray = window
                                .app_handle()
                                .try_state::<tray::DesktopPrefsState>()
                                .map(|s| s.should_close_to_tray())
                                .unwrap_or(false);
                            if should_tray {
                                api.prevent_close();
                                let app_handle = window.app_handle().clone();
                                let closing_win = window.clone();
                                tauri::async_runtime::spawn(async move {
                                    let req_id = format!(
                                        "tray-{}",
                                        std::time::SystemTime::now()
                                            .duration_since(std::time::UNIX_EPOCH)
                                            .map(|d| d.as_millis())
                                            .unwrap_or(0)
                                    );
                                    if let Some(tray_audio) =
                                        app_handle.try_state::<tray_audio::TrayAudioState>()
                                    {
                                        let rx = tray_audio.begin_handoff(req_id.clone());
                                        let _ = closing_win.emit(
                                            "emify-prepare-tray-handoff",
                                            serde_json::json!({ "requestId": req_id }),
                                        );
                                        if let Ok(Ok(snapshot)) = tokio::time::timeout(
                                            std::time::Duration::from_millis(450),
                                            rx,
                                        )
                                        .await
                                        {
                                            tray_audio.enter_tray_mode(&app_handle, snapshot);
                                        }
                                    }
                                    // True Tray Window Destroy: terminates WebKitWebProcess (~300-450 MiB)
                                    // while pure-Rust emify-app + emify-audio (~30-45 MiB) keeps playing.
                                    let _ = closing_win.destroy();
                                });
                            }
                        }
                        _ => {}
                    }
                }
            }
            #[cfg(not(desktop))]
            {
                let _ = (window, event);
            }
        })
        .invoke_handler(tauri::generate_handler![
            compute_transition_plan,
            save_auto_credentials,
            clear_auto_credentials,
            auto_player_command,
            auto_player_state,
            offline_fs_save_track,
            offline_fs_save_track_raw,
            offline_fs_download_track,
            offline_fs_read_track_url,
            offline_fs_delete_track,
            offline_fs_list_tracks,
            offline_fs_get_usage_bytes,
            companion_sidecar_status,
            companion_sidecar_start,
            companion_sidecar_stop,
            companion_sidecar_logs,
            local_folders::companion_sidecar_pick_music_dir,
            local_folders::companion_sidecar_pick_updates_dir,
            local_folders::local_folders_list,
            local_folders::local_folders_pick_and_link,
            local_folders::local_folders_unlink,
            cast_scan_lan,
            catalog_commands::catalog_upsert_tracks,
            catalog_commands::catalog_get_counts,
            catalog_commands::catalog_query_page,
            catalog_commands::catalog_query_albums_page,
            catalog_commands::catalog_query_artists_page,
            catalog_commands::catalog_get_album_tracks,
            catalog_commands::catalog_get_artist_tracks,
            catalog_commands::catalog_get_tracks_by_ids,
            catalog_commands::catalog_get_working_set,
            catalog_commands::catalog_export_flow_corpus,
            catalog_commands::catalog_search_all,
            catalog_commands::catalog_eval_smart_playlist,
            catalog_commands::catalog_record_play,
            catalog_commands::catalog_lookback_stats,
            catalog_commands::catalog_upsert_myxer_analysis,
            catalog_commands::catalog_get_myxer_analysis,
            local_update_verify_sha256,
            updater::local_update_download_and_install,
            window_minimize,
            window_toggle_maximize,
            window_close,
            window_start_dragging,
            window_set_title,
            tray::desktop_get_prefs,
            tray::desktop_set_close_to_tray,
            tray_audio::desktop_tray_handoff_response,
            tray_audio::desktop_consume_tray_session,
            mpris::desktop_mpris_state,
            desktop_set_mini_player,
            desktop_update_global_shortcuts,
            desktop_show_notification,
            floating_lyric_set_open,
            floating_lyric_set_click_through,
            floating_lyric_push_frame,
            get_device_hostname,
            discord_rpc::discord_rpc_update,
            discord_rpc::discord_rpc_clear,
            discord_rpc::discord_rpc_status,
            native_audio::native_audio_state,
            native_audio::native_audio_get_fft,
            native_audio::native_audio_get_mir_energy,
            native_audio::native_audio_list_devices,
            native_audio::native_audio_load_and_play,
            native_audio::native_audio_preload_next,
            native_audio::native_audio_play,
            native_audio::native_audio_pause,
            native_audio::native_audio_stop,
            native_audio::native_audio_seek,
            native_audio::native_audio_set_volume,
            native_audio::native_audio_set_muted,
            native_audio::native_audio_set_speed,
            native_audio::native_audio_set_eq,
            native_audio::native_audio_set_replay_gain,
            native_audio::native_audio_set_karaoke,
            native_audio::native_audio_set_transition,
            native_audio::native_audio_set_bit_perfect,
            native_audio::native_audio_set_exclusive_mode,
            native_audio::native_audio_set_output_device
        ])
        .build(tauri::generate_context!())
        .expect("error while building Emify Tauri application");

    app.run(|app_handle, event| {
        #[cfg(desktop)]
        if let tauri::RunEvent::ExitRequested { api, .. } = event {
            let keep_alive = !tray::is_explicit_quit()
                && app_handle
                    .try_state::<tray::DesktopPrefsState>()
                    .map(|s| s.should_close_to_tray())
                    .unwrap_or(false);
            if keep_alive {
                api.prevent_exit();
            }
        }
        #[cfg(not(desktop))]
        {
            let _ = (app_handle, event);
        }
    });
}

#[cfg(test)]
mod offline_download_tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn streams_http_audio_directly_to_disk_and_enforces_size_limit() {
        let payload: Vec<u8> = (0..(96 * 1024)).map(|i| (i % 251) as u8).collect();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server_payload = payload.clone();
        tokio::spawn(async move {
            for _ in 0..2 {
                if let Ok((mut stream, _)) = listener.accept().await {
                    let mut req_buf = [0u8; 1024];
                    let _ = stream.read(&mut req_buf).await;
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: audio/flac\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        server_payload.len()
                    );
                    let _ = stream.write_all(header.as_bytes()).await;
                    for chunk in server_payload.chunks(16 * 1024) {
                        let _ = stream.write_all(chunk).await;
                    }
                    let _ = stream.flush().await;
                }
            }
        });

        let test_dir = std::env::temp_dir().join(format!(
            "emify_offline_dl_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let registry = media_protocol::MediaRegistry::new();
        let url = format!("http://{addr}/rest/stream.view?id=song-99");

        // 1. Valid streaming download writes exact bytes, updates index.json, and registers media entry
        let ok_res = download_offline_track_to_dir(
            &test_dir,
            &registry,
            "nav:song-99",
            &url,
            Some("audio/mpeg"),
            "Test Song".into(),
            "Test Artist".into(),
            "Test Album".into(),
            180,
            MAX_OFFLINE_DOWNLOAD_BYTES,
        )
        .await
        .expect("offline stream download should succeed");

        assert_eq!(ok_res.size_bytes, payload.len() as u64);
        assert_eq!(ok_res.mime_type, "audio/flac");
        assert!(ok_res.native_url.starts_with("file://"));
        assert!(ok_res.native_url.ends_with("nav_song-99.flac"));

        let saved_path = test_dir.join("nav_song-99.flac");
        assert_eq!(std::fs::read(&saved_path).unwrap(), payload);
        let idx = load_offline_index(&test_dir);
        assert_eq!(idx.get("nav:song-99").unwrap().size_bytes, payload.len() as u64);
        assert!(registry.get("offline/nav_song-99").is_some());

        // 2. Exceeding max_bytes aborts and leaves zero .tmp files behind
        let err_res = download_offline_track_to_dir(
            &test_dir,
            &registry,
            "nav:too-large",
            &url,
            None,
            String::new(),
            String::new(),
            String::new(),
            0,
            32 * 1024, // 32 KiB cap < 96 KiB payload
        )
        .await;
        assert!(err_res.is_err());
        let leftover_tmps: Vec<_> = std::fs::read_dir(&test_dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftover_tmps.is_empty(), "must not leave .tmp files on size failure");

        let _ = std::fs::remove_dir_all(&test_dir);
    }
}
