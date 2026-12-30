use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{Emitter, Manager};
use walkdir::WalkDir;

use crate::media_protocol::{media_url, MediaEntry, MediaRegistry};

const AUDIO_EXTENSIONS: &[&str] = &[
    "mp3", "flac", "opus", "ogg", "m4a", "aac", "wav", "webm", "aiff", "wma",
];
const COVER_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "webp"];

fn audio_mime(ext: &str) -> &'static str {
    match ext {
        "mp3" => "audio/mpeg",
        "flac" => "audio/flac",
        "opus" => "audio/opus",
        "ogg" => "audio/ogg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "wav" => "audio/wav",
        "webm" => "audio/webm",
        "aiff" => "audio/aiff",
        "wma" => "audio/x-ms-wma",
        _ => "application/octet-stream",
    }
}

fn image_mime(ext: &str) -> &'static str {
    match ext {
        "png" => "image/png",
        "webp" => "image/webp",
        _ => "image/jpeg",
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedLocalTrackRecord {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_secs: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suffix: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub source: String,
    pub stream_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cover_art_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub genre: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub year: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_number: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bpm: Option<f32>,
    pub palette: [String; 3],
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFoldersSnapshot {
    pub folders: Vec<String>,
    pub tracks: Vec<LinkedLocalTrackRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickLocalFolderResult {
    pub canceled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub added_folder: Option<String>,
    pub folders: Vec<String>,
    pub tracks: Vec<LinkedLocalTrackRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct CachedMetaEntry {
    mtime_secs: u64,
    size: u64,
    title: String,
    artist: String,
    album: String,
    duration_secs: u32,
    genre: Option<String>,
    year: Option<u32>,
    track_number: Option<u32>,
    bpm: Option<f32>,
    has_embedded_cover: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct MetaCacheFile {
    version: u32,
    entries: HashMap<String, CachedMetaEntry>,
}

pub struct LocalFoldersState {
    folders: Mutex<Vec<String>>,
}

impl LocalFoldersState {
    pub fn load(app: &tauri::AppHandle) -> Self {
        let folders = folders_config_path(app)
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|raw| serde_json::from_str::<Vec<String>>(&raw).ok())
            .unwrap_or_default();
        Self {
            folders: Mutex::new(folders),
        }
    }
}

fn folders_config_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|d| d.join("linked-folders.json"))
}

fn meta_cache_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|d| d.join("linked-meta-cache.json"))
}

fn save_folders_list(app: &tauri::AppHandle, folders: &[String]) {
    if let Some(p) = folders_config_path(app) {
        if let Some(parent) = p.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(folders) {
            let _ = std::fs::write(p, json);
        }
    }
}

fn load_meta_cache(app: &tauri::AppHandle) -> HashMap<String, CachedMetaEntry> {
    meta_cache_path(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str::<MetaCacheFile>(&raw).ok())
        .filter(|f| f.version == 1)
        .map(|f| f.entries)
        .unwrap_or_default()
}

fn save_meta_cache(app: &tauri::AppHandle, entries: HashMap<String, CachedMetaEntry>) {
    if let Some(p) = meta_cache_path(app) {
        if let Some(parent) = p.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let file = MetaCacheFile {
            version: 1,
            entries,
        };
        if let Ok(json) = serde_json::to_string(&file) {
            let _ = std::fs::write(p, json);
        }
    }
}

fn stable_id_for_path(path: &Path) -> String {
    let mut hasher = Sha256::new();
    hasher.update(path.to_string_lossy().as_bytes());
    let digest = hasher.finalize();
    let hex: String = digest.iter().take(12).map(|b| format!("{b:02x}")).collect();
    format!("local-{hex}")
}

fn fallback_title_from_path(path: &Path) -> String {
    path.file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Unknown Track")
        .trim()
        .to_string()
}

fn fallback_album_from_path(path: &Path) -> String {
    path.parent()
        .and_then(|p| p.file_name())
        .and_then(|s| s.to_str())
        .unwrap_or("Local Folder")
        .trim()
        .to_string()
}

pub fn scan_linked_folders(
    app: &tauri::AppHandle,
    registry: &MediaRegistry,
    folders: &[String],
) -> Vec<LinkedLocalTrackRecord> {
    let prev_cache = load_meta_cache(app);
    let mut discovered_files: Vec<(PathBuf, String, u64, u64)> = Vec::new();
    let mut dir_covers: HashMap<PathBuf, (PathBuf, String)> = HashMap::new();
    let mut seen_paths: HashSet<PathBuf> = HashSet::new();

    for folder in folders {
        let root = Path::new(folder);
        if !root.is_dir() {
            continue;
        }
        for entry in WalkDir::new(root)
            .follow_links(false)
            .max_depth(8)
            .into_iter()
            .filter_map(Result::ok)
        {
            if !entry.file_type().is_file() {
                continue;
            }
            let path = entry.into_path();
            let Some(ext) = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_ascii_lowercase())
            else {
                continue;
            };

            if AUDIO_EXTENSIONS.contains(&ext.as_str()) {
                if !seen_paths.insert(path.clone()) {
                    continue;
                }
                if let Ok(meta) = std::fs::metadata(&path) {
                    let mtime_secs = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_secs())
                        .unwrap_or(0);
                    discovered_files.push((path, ext, mtime_secs, meta.len()));
                }
            } else if COVER_EXTENSIONS.contains(&ext.as_str()) {
                if let Some(stem) = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .map(|s| s.to_ascii_lowercase())
                {
                    if matches!(stem.as_str(), "cover" | "folder" | "front" | "album") {
                        if let Some(parent) = path.parent() {
                            dir_covers
                                .entry(parent.to_path_buf())
                                .or_insert_with(|| (path.clone(), image_mime(&ext).to_string()));
                        }
                    }
                }
            } else if ext == "pdf" {
                let asset_id = stable_id_for_path(&path);
                registry.insert(
                    format!("local-asset/{asset_id}"),
                    MediaEntry::File {
                        path,
                        mime: "application/pdf".to_string(),
                        sandbox_csp: true,
                    },
                );
            }
        }
    }

    // Probe metadata in parallel across available CPU cores (cache hits skip disk reads)
    let workers = std::thread::available_parallelism()
        .map(|n| n.get().clamp(1, 8))
        .unwrap_or(2);
    let chunk_size = (discovered_files.len() / workers).max(1);

    let probed_pairs: Vec<(String, PathBuf, String, CachedMetaEntry)> = std::thread::scope(|s| {
        let mut handles = Vec::new();
        for chunk in discovered_files.chunks(chunk_size) {
            let prev = &prev_cache;
            handles.push(s.spawn(move || {
                let mut local_out = Vec::with_capacity(chunk.len());
                for (path, ext, mtime_secs, size) in chunk {
                    let path_key = path.to_string_lossy().to_string();
                    let entry = if let Some(cached) = prev.get(&path_key) {
                        if cached.mtime_secs == *mtime_secs && cached.size == *size {
                            cached.clone()
                        } else {
                            probe_entry(path, *mtime_secs, *size)
                        }
                    } else {
                        probe_entry(path, *mtime_secs, *size)
                    };
                    local_out.push((path_key, path.clone(), ext.clone(), entry));
                }
                local_out
            }));
        }
        let mut merged = Vec::with_capacity(discovered_files.len());
        for h in handles {
            if let Ok(mut part) = h.join() {
                merged.append(&mut part);
            }
        }
        merged
    });

    registry.remove_prefix("local-audio/");
    registry.remove_prefix("local-cover/");

    let mut next_cache = HashMap::with_capacity(probed_pairs.len());
    let mut tracks = Vec::with_capacity(probed_pairs.len());

    for (path_key, path, ext, meta) in probed_pairs {
        let id = stable_id_for_path(&path);
        registry.insert(
            format!("local-audio/{id}"),
            MediaEntry::File {
                path: path.clone(),
                mime: audio_mime(&ext).to_string(),
                sandbox_csp: false,
            },
        );

        let cover_art_url = if meta.has_embedded_cover {
            registry.insert(
                format!("local-cover/{id}"),
                MediaEntry::EmbeddedCover {
                    audio_path: path.clone(),
                },
            );
            Some(media_url("local-cover", &id))
        } else if let Some((cover_path, mime)) = path.parent().and_then(|p| dir_covers.get(p)) {
            let cover_id = stable_id_for_path(cover_path);
            registry.insert(
                format!("local-cover/{cover_id}"),
                MediaEntry::File {
                    path: cover_path.clone(),
                    mime: mime.clone(),
                    sandbox_csp: false,
                },
            );
            Some(media_url("local-cover", &cover_id))
        } else {
            None
        };

        // Native Rust emify-audio reads `file://` directly with zero HTTP overhead;
        // WebView cover art & PDFs use `emify-media://`.
        let stream_url = format!("file://{}", path.to_string_lossy());
        tracks.push(LinkedLocalTrackRecord {
            id,
            title: meta.title.clone(),
            artist: meta.artist.clone(),
            album: meta.album.clone(),
            duration_secs: meta.duration_secs,
            suffix: Some(ext),
            path: Some(path_key.clone()),
            source: "local_private".to_string(),
            stream_url,
            cover_art_url,
            genre: meta.genre.clone(),
            year: meta.year,
            track_number: meta.track_number,
            bpm: meta.bpm,
            palette: [
                "#7c3aed".to_string(),
                "#312e81".to_string(),
                "#0f1018".to_string(),
            ],
        });
        next_cache.insert(path_key, meta);
    }

    save_meta_cache(app, next_cache);
    tracks.sort_by(|a, b| {
        a.artist
            .to_lowercase()
            .cmp(&b.artist.to_lowercase())
            .then_with(|| a.album.to_lowercase().cmp(&b.album.to_lowercase()))
            .then_with(|| a.track_number.cmp(&b.track_number))
            .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
    });
    tracks
}

fn probe_entry(path: &Path, mtime_secs: u64, size: u64) -> CachedMetaEntry {
    CachedMetaEntry {
        mtime_secs,
        size,
        title: fallback_title_from_path(path),
        artist: "Unknown Artist".to_string(),
        album: fallback_album_from_path(path),
        duration_secs: 0,
        genre: None,
        year: None,
        track_number: None,
        bpm: None,
        has_embedded_cover: false,
    }
}

/// Cross-platform native folder picker without requiring extra GTK/C build dependencies.
pub fn pick_directory_dialog(title: &str) -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        if let Ok(out) = std::process::Command::new("kdialog")
            .args(["--getexistingdirectory", ".", "--title", title])
            .output()
        {
            if out.status.success() {
                let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !s.is_empty() {
                    return Some(s);
                }
            }
        }
        if let Ok(out) = std::process::Command::new("zenity")
            .args(["--file-selection", "--directory", "--title", title])
            .output()
        {
            if out.status.success() {
                let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !s.is_empty() {
                    return Some(s);
                }
            }
        }
        None
    }
    #[cfg(target_os = "macos")]
    {
        let script = format!("POSIX path of (choose folder with prompt \"{title}\")");
        let out = std::process::Command::new("osascript")
            .args(["-e", &script])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if s.is_empty() { None } else { Some(s) }
    }
    #[cfg(target_os = "windows")]
    {
        let ps = format!(
            "Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.Description = '{title}'; if ($f.ShowDialog() -eq 'OK') {{ Write-Output $f.SelectedPath }}"
        );
        let out = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", &ps])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if s.is_empty() { None } else { Some(s) }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        let _ = title;
        None
    }
}

#[tauri::command]
pub async fn local_folders_list(
    app: tauri::AppHandle,
    state: tauri::State<'_, LocalFoldersState>,
    registry: tauri::State<'_, MediaRegistry>,
) -> Result<LocalFoldersSnapshot, String> {
    let folders = state
        .folders
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let reg = registry.inner().clone();
    let folders_clone = folders.clone();
    let tracks = tokio::task::spawn_blocking(move || scan_linked_folders(&app, &reg, &folders_clone))
        .await
        .map_err(|e| e.to_string())?;
    Ok(LocalFoldersSnapshot { folders, tracks })
}

#[tauri::command]
pub async fn local_folders_pick_and_link(
    app: tauri::AppHandle,
    state: tauri::State<'_, LocalFoldersState>,
    registry: tauri::State<'_, MediaRegistry>,
) -> Result<PickLocalFolderResult, String> {
    let picked = tokio::task::spawn_blocking(|| {
        pick_directory_dialog("Select Local Music Folder for Gamify")
    })
    .await
    .map_err(|e| e.to_string())?;

    let Some(added) = picked else {
        let folders = state.folders.lock().map(|g| g.clone()).unwrap_or_default();
        return Ok(PickLocalFolderResult {
            canceled: true,
            added_folder: None,
            folders,
            tracks: Vec::new(),
        });
    };

    let folders = {
        let mut guard = state.folders.lock().map_err(|_| "Lock error".to_string())?;
        if !guard.contains(&added) {
            guard.push(added.clone());
        }
        let cloned = guard.clone();
        save_folders_list(&app, &cloned);
        cloned
    };

    let reg = registry.inner().clone();
    let folders_clone = folders.clone();
    let app_clone = app.clone();
    let tracks = tokio::task::spawn_blocking(move || {
        scan_linked_folders(&app_clone, &reg, &folders_clone)
    })
    .await
    .map_err(|e| e.to_string())?;

    let _ = app.emit(
        "emify-local-folders-changed",
        serde_json::json!({ "count": tracks.len() }),
    );

    Ok(PickLocalFolderResult {
        canceled: false,
        added_folder: Some(added),
        folders,
        tracks,
    })
}

#[tauri::command]
pub async fn local_folders_unlink(
    app: tauri::AppHandle,
    state: tauri::State<'_, LocalFoldersState>,
    registry: tauri::State<'_, MediaRegistry>,
    folder: String,
) -> Result<LocalFoldersSnapshot, String> {
    let folders = {
        let mut guard = state.folders.lock().map_err(|_| "Lock error".to_string())?;
        guard.retain(|f| f != &folder);
        let cloned = guard.clone();
        save_folders_list(&app, &cloned);
        cloned
    };

    let reg = registry.inner().clone();
    let folders_clone = folders.clone();
    let app_clone = app.clone();
    let tracks = tokio::task::spawn_blocking(move || {
        scan_linked_folders(&app_clone, &reg, &folders_clone)
    })
    .await
    .map_err(|e| e.to_string())?;

    let _ = app.emit(
        "emify-local-folders-changed",
        serde_json::json!({ "count": tracks.len() }),
    );

    Ok(LocalFoldersSnapshot { folders, tracks })
}

#[tauri::command]
pub async fn companion_sidecar_pick_music_dir() -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(|| pick_directory_dialog("Select Music Library Directory"))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn companion_sidecar_pick_updates_dir() -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(|| pick_directory_dialog("Select LAN Updates Directory"))
        .await
        .map_err(|e| e.to_string())
}
