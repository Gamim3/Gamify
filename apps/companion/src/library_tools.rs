use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::Utc;
use emify_protocol::{IngestJob, IngestKind, IngestStatus};
use serde::{Deserialize, Serialize};
use tracing::warn;
use uuid::Uuid;

use crate::AppState;

const MAX_BATCH_TRACKS: usize = 50;
const MAX_COMPLETE_DOWNLOADS: usize = 25;

fn normalize_title(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    let mut out = String::with_capacity(lower.len());
    let mut in_paren = 0u8;
    for ch in lower.chars() {
        match ch {
            '(' | '[' => in_paren = in_paren.saturating_add(1),
            ')' | ']' => in_paren = in_paren.saturating_sub(1),
            c if in_paren == 0 && (c.is_ascii_alphanumeric() || c.is_whitespace()) => out.push(c),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Safely resolves a Navidrome-reported track path inside `music_dir`.
/// Handles relative paths as well as redundant `music_dir` prefixes, leading `/`,
/// `/music/`, or `music/` prefixes, while strictly enforcing the `music_dir` canonical jail
/// (never allowing `..` traversal or escaping symlinks).
fn resolve_safe_music_path(music_dir: &Path, raw_rel: &str) -> Result<PathBuf, String> {
    let trimmed = raw_rel.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("Empty or invalid track path".into());
    }
    let raw_path = Path::new(trimmed);
    if raw_path.components().any(|comp| {
        matches!(
            comp,
            std::path::Component::ParentDir | std::path::Component::Prefix(_)
        )
    }) {
        return Err("Path traversal is not permitted".into());
    }

    let root = std::fs::canonicalize(music_dir)
        .map_err(|e| format!("Could not resolve music directory: {e}"))?;

    let mut candidates: Vec<String> = Vec::new();
    let mut push_cand = |s: &str| {
        let cleaned = s.trim_start_matches('/');
        if !cleaned.is_empty() && !candidates.iter().any(|c| c == cleaned) {
            candidates.push(cleaned.to_string());
        }
    };

    if let Ok(rel_inside_root) = raw_path.strip_prefix(&root) {
        if let Some(s) = rel_inside_root.to_str() {
            push_cand(s);
        }
    }
    if let Ok(rel_inside_dir) = raw_path.strip_prefix(music_dir) {
        if let Some(s) = rel_inside_dir.to_str() {
            push_cand(s);
        }
    }

    let stripped = trimmed.trim_start_matches('/');
    push_cand(stripped);
    if let Some(rest) = stripped.strip_prefix("music/") {
        push_cand(rest);
    }
    if let Some(idx) = stripped.find("/music/") {
        push_cand(&stripped[idx + "/music/".len()..]);
    }
    if let Some(root_name) = root.file_name().and_then(|n| n.to_str()) {
        let prefix = format!("{root_name}/");
        if let Some(rest) = stripped.strip_prefix(&prefix) {
            push_cand(rest);
        }
        let mid = format!("/{root_name}/");
        if let Some(idx) = stripped.find(&mid) {
            push_cand(&stripped[idx + mid.len()..]);
        }
    }

    for cand in candidates {
        let rel = Path::new(&cand);
        let has_traversal = rel.components().any(|comp| {
            matches!(
                comp,
                std::path::Component::ParentDir
                    | std::path::Component::RootDir
                    | std::path::Component::Prefix(_)
            )
        });
        if has_traversal {
            return Err("Path traversal is not permitted".into());
        }
        let full = root.join(rel);
        if let Ok(canon) = std::fs::canonicalize(&full) {
            if !canon.starts_with(&root) {
                return Err("Resolved path escaped music directory".into());
            }
            if !canon.is_file() {
                return Err("Target path must be a regular audio file, not a directory".into());
            }
            if canon
                .strip_prefix(&root)
                .ok()
                .and_then(|r| r.components().next())
                .map(|c| c.as_os_str() == ".gamify_trash")
                .unwrap_or(false)
            {
                return Err("Cannot operate on files inside .gamify_trash".into());
            }
            return Ok(canon);
        }
    }

    Err(format!(
        "Audio file not found in music_dir for path '{}'",
        trimmed
    ))
}

// ---------------------------------------------------------------------------
// 1. Album Completion Detection
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AlbumTrackInput {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub track_number: Option<u32>,
    #[serde(default)]
    pub disc_number: Option<u32>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub suffix: Option<String>,
    #[serde(default)]
    pub bitrate_kbps: Option<u32>,
    #[serde(default)]
    pub bit_depth: Option<u32>,
    #[serde(default)]
    pub sample_rate_hz: Option<u32>,
    #[serde(default)]
    pub size_bytes: Option<u64>,
}

fn audio_quality_score(t: &AlbumTrackInput) -> u64 {
    let ext = t
        .suffix
        .as_deref()
        .or_else(|| {
            t.path
                .as_deref()
                .and_then(|p| Path::new(p).extension().and_then(|e| e.to_str()))
        })
        .unwrap_or("")
        .to_ascii_lowercase();
    // Strict priority: Lossless > Modern Lossy > Legacy Compressed, then bit depth / sample rate / bitrate
    let tier: u64 = match ext.as_str() {
        "flac" | "alac" | "wav" | "aiff" | "wv" | "ape" | "dsf" | "dff" => 3_000_000,
        "opus" | "aac" | "m4a" | "ogg" | "mpc" => 2_000_000,
        "mp3" | "wma" | "webm" => 1_000_000,
        _ => 500_000,
    };
    let bit_depth = u64::from(t.bit_depth.unwrap_or(0)) * 2_000;
    let sample_rate = u64::from(t.sample_rate_hz.unwrap_or(0)) / 100;
    let bitrate = u64::from(t.bitrate_kbps.unwrap_or(0)) * 10;
    let size_kb = t.size_bytes.unwrap_or(0) / 1024;
    tier + bit_depth + sample_rate + bitrate + size_kb.min(50_000)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumCompletionRequest {
    pub album_name: String,
    pub artist: String,
    pub tracks: Vec<AlbumTrackInput>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MissingAlbumTrack {
    pub track_number: u32,
    pub disc_number: u32,
    pub title: String,
    pub artist: String,
    pub youtube_query: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateAlbumTrack {
    pub id: String,
    pub title: String,
    pub track_number: Option<u32>,
    pub disc_number: Option<u32>,
    pub path: Option<String>,
    pub suffix: Option<String>,
    pub bitrate_kbps: Option<u32>,
    pub kept_id: Option<String>,
    pub kept_title: Option<String>,
    pub kept_path: Option<String>,
    pub kept_suffix: Option<String>,
    pub kept_bitrate_kbps: Option<u32>,
    pub reason: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumCompletionResponse {
    pub status: &'static str, // "complete" | "incomplete" | "overcomplete"
    pub expected_count: usize,
    pub actual_count: usize,
    pub official_album_name: Option<String>,
    pub official_source: &'static str, // "itunes" | "local_heuristic"
    pub missing_tracks: Vec<MissingAlbumTrack>,
    pub duplicate_tracks: Vec<DuplicateAlbumTrack>,
}

#[derive(Debug, Deserialize)]
struct ItunesLookupResponse {
    results: Vec<ItunesItem>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ItunesItem {
    wrapper_type: Option<String>,
    collection_id: Option<u64>,
    collection_name: Option<String>,
    artist_name: Option<String>,
    track_name: Option<String>,
    track_number: Option<u32>,
    disc_number: Option<u32>,
}

async fn fetch_itunes_album_tracks(
    http: &reqwest::Client,
    artist: &str,
    album_name: &str,
) -> Option<(String, Vec<(u32, u32, String, String)>)> {
    let term = format!("{artist} {album_name}");
    let search_resp = tokio::time::timeout(
        Duration::from_secs(8),
        http.get("https://itunes.apple.com/search")
            .query(&[
                ("term", term.as_str()),
                ("entity", "album"),
                ("limit", "5"),
            ])
            .send(),
    )
    .await
    .ok()?
    .ok()?;
    if !search_resp.status().is_success() {
        return None;
    }
    let search_json: ItunesLookupResponse = search_resp.json().await.ok()?;
    let norm_album = normalize_title(album_name);
    let norm_artist = normalize_title(artist);

    let best = search_json
        .results
        .into_iter()
        .find(|item| {
            let cn = item.collection_name.as_deref().map(normalize_title).unwrap_or_default();
            let an = item.artist_name.as_deref().map(normalize_title).unwrap_or_default();
            (!norm_album.is_empty() && (cn == norm_album || cn.contains(&norm_album) || norm_album.contains(&cn)))
                && (norm_artist.is_empty() || an.contains(&norm_artist) || norm_artist.contains(&an))
        })?;

    let collection_id = best.collection_id?;
    let official_name = best.collection_name.unwrap_or_else(|| album_name.to_string());

    let lookup_resp = tokio::time::timeout(
        Duration::from_secs(8),
        http.get("https://itunes.apple.com/lookup")
            .query(&[
                ("id", collection_id.to_string()),
                ("entity", "song".to_string()),
                ("limit", "200".to_string()),
            ])
            .send(),
    )
    .await
    .ok()?
    .ok()?;
    if !lookup_resp.status().is_success() {
        return None;
    }
    let lookup_json: ItunesLookupResponse = lookup_resp.json().await.ok()?;
    let mut official_tracks = Vec::new();
    for item in lookup_json.results {
        if item.wrapper_type.as_deref() == Some("track") {
            if let Some(title) = item.track_name {
                official_tracks.push((
                    item.disc_number.unwrap_or(1),
                    item.track_number.unwrap_or(0),
                    title,
                    item.artist_name.unwrap_or_else(|| artist.to_string()),
                ));
            }
        }
    }
    if official_tracks.is_empty() {
        return None;
    }
    Some((official_name, official_tracks))
}

pub async fn check_album_completion(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<AlbumCompletionRequest>,
) -> Result<Json<AlbumCompletionResponse>, (StatusCode, String)> {
    state.auth.verify_navidrome_user(&headers).await?;

    let actual_count = req.tracks.len();
    let mut duplicate_tracks = Vec::new();

    // Sort highest-quality first (Lossless > Modern Lossy > Legacy Compressed, then highest bitrate)
    // so we ALWAYS keep the best copy and only flag lower-quality duplicates for removal.
    let mut sorted_tracks = req.tracks.clone();
    sorted_tracks.sort_by(|a, b| audio_quality_score(b).cmp(&audio_quality_score(a)));

    let mut seen_num: HashMap<(u32, u32), AlbumTrackInput> = HashMap::new();
    let mut seen_title: HashMap<String, AlbumTrackInput> = HashMap::new();
    let mut present_titles: HashSet<String> = HashSet::new();
    let mut present_nums: HashSet<(u32, u32)> = HashSet::new();

    for t in &sorted_tracks {
        let disc = t.disc_number.unwrap_or(1);
        let norm = normalize_title(&t.title);
        if !norm.is_empty() {
            present_titles.insert(norm.clone());
        }
        if let Some(num) = t.track_number.filter(|&n| n > 0) {
            present_nums.insert((disc, num));
            if let Some(kept) = seen_num.get(&(disc, num)) {
                duplicate_tracks.push(DuplicateAlbumTrack {
                    id: t.id.clone(),
                    title: t.title.clone(),
                    track_number: Some(num),
                    disc_number: Some(disc),
                    path: t.path.clone(),
                    suffix: t.suffix.clone(),
                    bitrate_kbps: t.bitrate_kbps,
                    kept_id: Some(kept.id.clone()),
                    kept_title: Some(kept.title.clone()),
                    kept_path: kept.path.clone(),
                    kept_suffix: kept.suffix.clone(),
                    kept_bitrate_kbps: kept.bitrate_kbps,
                    reason: format!("Duplicate track #{num} (keeping '{}')", kept.title),
                });
                continue;
            }
            seen_num.insert((disc, num), t.clone());
        }
        if !norm.is_empty() {
            if let Some(kept) = seen_title.get(&norm) {
                if kept.id != t.id {
                    duplicate_tracks.push(DuplicateAlbumTrack {
                        id: t.id.clone(),
                        title: t.title.clone(),
                        track_number: t.track_number,
                        disc_number: Some(disc),
                        path: t.path.clone(),
                        suffix: t.suffix.clone(),
                        bitrate_kbps: t.bitrate_kbps,
                        kept_id: Some(kept.id.clone()),
                        kept_title: Some(kept.title.clone()),
                        kept_path: kept.path.clone(),
                        kept_suffix: kept.suffix.clone(),
                        kept_bitrate_kbps: kept.bitrate_kbps,
                        reason: format!("Duplicate track title (keeping '{}')", kept.title),
                    });
                }
            } else {
                seen_title.insert(norm, t.clone());
            }
        }
    }

    let mut missing_tracks = Vec::new();
    let (official_album_name, official_source, expected_count) =
        if let Some((off_name, off_tracks)) =
            fetch_itunes_album_tracks(&state.http, &req.artist, &req.album_name).await
        {
            let expected = off_tracks.len();
            for (disc, num, title, trk_artist) in off_tracks {
                let norm = normalize_title(&title);
                let has_title = !norm.is_empty()
                    && (present_titles.contains(&norm)
                        || present_titles
                            .iter()
                            .any(|pt| pt.contains(&norm) || norm.contains(pt)));
                if !has_title {
                    missing_tracks.push(MissingAlbumTrack {
                        track_number: num,
                        disc_number: disc,
                        youtube_query: format!("{trk_artist} - {title}"),
                        title,
                        artist: trk_artist,
                    });
                }
            }
            (Some(off_name), "itunes", expected)
        } else {
            // Fallback: inspect track-number gaps per disc (bounded to prevent OOM DoS)
            const MAX_TRACK_NUMBER: u32 = 200;
            let mut max_by_disc: HashMap<u32, u32> = HashMap::new();
            for &(disc, num) in &present_nums {
                if num == 0 || num > MAX_TRACK_NUMBER {
                    continue;
                }
                let entry = max_by_disc.entry(disc).or_insert(0);
                if num > *entry {
                    *entry = num;
                }
            }
            let mut expected = 0usize;
            for (disc, max_num) in max_by_disc {
                let capped = max_num.min(MAX_TRACK_NUMBER);
                expected += capped as usize;
                for n in 1..=capped {
                    if !present_nums.contains(&(disc, n)) {
                        missing_tracks.push(MissingAlbumTrack {
                            track_number: n,
                            disc_number: disc,
                            title: format!("Track {n}"),
                            artist: req.artist.clone(),
                            youtube_query: format!("{} {} track {n}", req.artist, req.album_name),
                        });
                    }
                }
            }
            (None, "local_heuristic", expected.max(actual_count))
        };

    let status = if !duplicate_tracks.is_empty() || actual_count > expected_count {
        "overcomplete"
    } else if !missing_tracks.is_empty() || actual_count < expected_count {
        "incomplete"
    } else {
        "complete"
    };

    Ok(Json(AlbumCompletionResponse {
        status,
        expected_count,
        actual_count,
        official_album_name,
        official_source,
        missing_tracks,
        duplicate_tracks,
    }))
}

// ---------------------------------------------------------------------------
// 3. Fix Overcomplete Album (Safe Trash Move)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FixOvercompleteRequest {
    pub paths: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FixOvercompleteResponse {
    pub moved: usize,
    pub errors: Vec<String>,
}

pub async fn fix_overcomplete_album(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<FixOvercompleteRequest>,
) -> Result<Json<FixOvercompleteResponse>, (StatusCode, String)> {
    let creds = state.auth.verify_mutating_access(&headers).await?;
    let trash_dir = state.music_dir.join(".gamify_trash");
    tokio::fs::create_dir_all(&trash_dir)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let mut moved = 0usize;
    let mut errors = Vec::new();

    for raw_path in req.paths.into_iter().take(MAX_BATCH_TRACKS) {
        match resolve_safe_music_path(&state.music_dir, &raw_path) {
            Ok(canon) => {
                let fname = canon
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("duplicate.audio");
                let dst = trash_dir.join(format!("{}-{}", Uuid::new_v4().simple(), fname));
                match tokio::fs::rename(&canon, &dst).await {
                    Ok(()) => moved += 1,
                    Err(_) => {
                        if tokio::fs::copy(&canon, &dst).await.is_ok()
                            && tokio::fs::remove_file(&canon).await.is_ok()
                        {
                            moved += 1;
                        } else {
                            errors.push(format!("Could not move {raw_path}"));
                        }
                    }
                }
            }
            Err(e) => errors.push(format!("{raw_path}: {e}")),
        }
    }

    if moved > 0 {
        state
            .scan_coalescer
            .schedule_incremental_scan(state.http.clone(), creds)
            .await;
    }

    Ok(Json(FixOvercompleteResponse { moved, errors }))
}

// ---------------------------------------------------------------------------
// 4. Library Music Tagger & BPM Tagger
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagTrackItem {
    pub path: String,
    pub artist: String,
    pub album: String,
    pub title: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagTracksRequest {
    #[serde(default = "default_tag_mode")]
    pub mode: String, // "full" | "bpm"
    pub tracks: Vec<TagTrackItem>,
}

fn default_tag_mode() -> String {
    "full".to_string()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagTrackResult {
    pub path: String,
    pub status: &'static str,
    pub bpm: Option<u32>,
    pub message: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagTracksResponse {
    pub tagged: usize,
    pub skipped: usize,
    pub results: Vec<TagTrackResult>,
}

pub async fn tag_library_tracks(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<TagTracksRequest>,
) -> Result<Json<TagTracksResponse>, (StatusCode, String)> {
    let creds = state.auth.verify_mutating_access(&headers).await?;
    let is_bpm_only = req.mode.eq_ignore_ascii_case("bpm");

    let mut tagged = 0usize;
    let mut skipped = 0usize;
    let mut results = Vec::new();

    for item in req.tracks.into_iter().take(MAX_BATCH_TRACKS) {
        let canon = match resolve_safe_music_path(&state.music_dir, &item.path) {
            Ok(p) => p,
            Err(e) => {
                skipped += 1;
                results.push(TagTrackResult {
                    path: item.path,
                    status: "skipped",
                    bpm: None,
                    message: Some(e),
                });
                continue;
            }
        };

        if is_bpm_only {
            let detected_bpm = match crate::metadata::fetch_bpm_from_deezer(
                &state.http,
                &item.artist,
                &item.title,
            )
            .await
            {
                Some(bpm) => Some((bpm, "deezer")),
                None => crate::metadata::analyze_audio_bpm_ffmpeg(&canon)
                    .await
                    .map(|bpm| (bpm, "audio_analysis")),
            };

            match detected_bpm {
                Some((bpm, source)) => {
                    match crate::metadata::write_custom_tags(&canon, Some(bpm), None, None, None, None)
                        .await
                    {
                        Ok(()) => {
                            tagged += 1;
                            results.push(TagTrackResult {
                                path: item.path,
                                status: "tagged",
                                bpm: Some(bpm),
                                message: Some(format!("Detected via {source}")),
                            });
                        }
                        Err(e) => {
                            warn!("BPM tag write failed for {}: {e}", item.path);
                            skipped += 1;
                            results.push(TagTrackResult {
                                path: item.path,
                                status: "error",
                                bpm: Some(bpm),
                                message: Some(e),
                            });
                        }
                    }
                }
                None => {
                    skipped += 1;
                    results.push(TagTrackResult {
                        path: item.path,
                        status: "not_found",
                        bpm: None,
                        message: Some("Could not detect BPM from Deezer or audio waveform".into()),
                    });
                }
            }
        } else {
            let meta = crate::metadata::enrich_track_metadata_and_cover(
                &state.http,
                &canon,
                &item.artist,
                &item.album,
                &item.title,
            )
            .await;
            tagged += 1;
            let msg = if !meta.genres.is_empty() {
                Some(format!("Genres: {}", meta.genres.join(", ")))
            } else {
                None
            };
            results.push(TagTrackResult {
                path: item.path,
                status: "tagged",
                bpm: meta.bpm,
                message: msg,
            });
        }
    }

    if tagged > 0 {
        state
            .scan_coalescer
            .schedule_incremental_scan(state.http.clone(), creds)
            .await;
    }

    Ok(Json(TagTracksResponse {
        tagged,
        skipped,
        results,
    }))
}

// ---------------------------------------------------------------------------
// 5. Merge Multi-Albums (Normalize Album & AlbumArtist Tags on Disk)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeAlbumsRequest {
    pub target_album_name: String,
    pub target_album_artist: String,
    pub track_paths: Vec<String>,
    #[serde(default)]
    pub compilation: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeAlbumsResponse {
    pub updated: usize,
    pub moved: usize,
    pub errors: Vec<String>,
}

#[derive(Debug, Default)]
pub(crate) struct FolderConsolidationReport {
    pub canonical_dir: Option<PathBuf>,
    pub moved: usize,
    pub errors: Vec<String>,
}

fn dir_matches_album_artist(dir: &Path, canonical_root: &Path, album_artist: &str) -> bool {
    let target = album_artist.trim();
    if target.is_empty() {
        return false;
    }
    let sanitized = crate::ingest::sanitize_path_segment(target, "");
    let matches_name = |p: &Path| -> bool {
        p.file_name()
            .and_then(|n| n.to_str())
            .map(|name| {
                let n = name.trim();
                n.eq_ignore_ascii_case(target)
                    || (!sanitized.is_empty() && n.eq_ignore_ascii_case(&sanitized))
            })
            .unwrap_or(false)
    };
    if let Some(gp) = dir.parent() {
        if gp != canonical_root && gp.starts_with(canonical_root) && matches_name(gp) {
            return true;
        }
    }
    if dir != canonical_root && matches_name(dir) {
        return true;
    }
    false
}

/// NFSv4/SMB-safe stream copy using `std::io::copy` without `fchmod`/`set_permissions`.
fn stream_copy_no_fchmod(src: &Path, dst: &Path) -> std::io::Result<u64> {
    use std::io::Write;
    let mut reader = std::fs::File::open(src)?;
    let mut writer = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dst)?;
    let bytes = std::io::copy(&mut reader, &mut writer)?;
    writer.flush()?;
    Ok(bytes)
}

fn unique_dest_path(dest_dir: &Path, file_name: &std::ffi::OsStr) -> PathBuf {
    let candidate = dest_dir.join(file_name);
    if !candidate.exists() {
        return candidate;
    }
    let p = Path::new(file_name);
    let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("track");
    let ext = p.extension().and_then(|e| e.to_str());
    for idx in 2..=9999u32 {
        let name = match ext {
            Some(e) if !e.is_empty() => format!("{stem} ({idx}).{e}"),
            _ => format!("{stem} ({idx})"),
        };
        let cand = dest_dir.join(name);
        if !cand.exists() {
            return cand;
        }
    }
    let fallback = match ext {
        Some(e) if !e.is_empty() => format!("{stem}-{}.{e}", Uuid::new_v4().simple()),
        _ => format!("{stem}-{}", Uuid::new_v4().simple()),
    };
    dest_dir.join(fallback)
}

fn remove_empty_dirs_within_music_dir(start_dir: &Path, canonical_root: &Path) {
    let Ok(mut cur) = std::fs::canonicalize(start_dir) else {
        return;
    };
    while cur != canonical_root && cur.starts_with(canonical_root) {
        let is_empty = match std::fs::read_dir(&cur) {
            Ok(mut entries) => entries.next().is_none(),
            Err(_) => false,
        };
        if !is_empty {
            break;
        }
        if std::fs::remove_dir(&cur).is_err() {
            break;
        }
        match cur.parent() {
            Some(parent) => cur = parent.to_path_buf(),
            None => break,
        }
    }
}

/// Update directory `mtime` without calling `utimensat`/`chmod` (safe on NFSv4/SMB/ZFS).
fn touch_dir_mtime(dir: &Path) {
    let marker = dir.join(format!(".gamify-mtime-{}", Uuid::new_v4().simple()));
    if std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&marker)
        .is_ok()
    {
        let _ = std::fs::remove_file(&marker);
    }
}

/// Consolidates tracks from a merged split album into a single canonical album directory
/// inside `music_dir`, moving sibling `.lrc` files, removing empty old source directories,
/// and touching the destination folder's `mtime` so Navidrome picks up the unified album.
pub(crate) fn consolidate_merged_album_folders(
    music_dir: &Path,
    track_paths: &[PathBuf],
    album_artist: &str,
) -> FolderConsolidationReport {
    let mut report = FolderConsolidationReport::default();
    let Ok(canonical_root) = std::fs::canonicalize(music_dir) else {
        return report;
    };

    let mut valid_tracks: Vec<(PathBuf, PathBuf)> = Vec::new();
    let mut dir_counts: HashMap<PathBuf, usize> = HashMap::new();

    for path in track_paths {
        let Ok(canon) = std::fs::canonicalize(path) else {
            continue;
        };
        if !canon.starts_with(&canonical_root) || !canon.is_file() {
            continue;
        }
        let Some(parent) = canon.parent() else {
            continue;
        };
        if !parent.starts_with(&canonical_root) {
            continue;
        }
        let parent_buf = parent.to_path_buf();
        *dir_counts.entry(parent_buf.clone()).or_insert(0) += 1;
        valid_tracks.push((canon, parent_buf));
    }

    if dir_counts.is_empty() {
        return report;
    }

    let canonical_dir = dir_counts
        .iter()
        .max_by(|(dir_a, count_a), (dir_b, count_b)| {
            let match_a = dir_matches_album_artist(dir_a, &canonical_root, album_artist);
            let match_b = dir_matches_album_artist(dir_b, &canonical_root, album_artist);
            match_a
                .cmp(&match_b)
                .then_with(|| count_a.cmp(count_b))
                .then_with(|| dir_b.to_string_lossy().cmp(&dir_a.to_string_lossy()))
        })
        .map(|(dir, _)| dir.clone());

    let Some(canonical_dir) = canonical_dir else {
        return report;
    };
    report.canonical_dir = Some(canonical_dir.clone());

    let mut old_dirs: HashSet<PathBuf> = HashSet::new();

    for (src, src_dir) in valid_tracks {
        if src_dir == canonical_dir {
            continue;
        }
        let Some(file_name) = src.file_name() else {
            continue;
        };
        let dest = unique_dest_path(&canonical_dir, file_name);
        match stream_copy_no_fchmod(&src, &dest) {
            Ok(copied_bytes) => {
                let dest_len = std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
                if copied_bytes == 0 || dest_len == 0 {
                    let _ = std::fs::remove_file(&dest);
                    report.errors.push(format!(
                        "Consolidation copy produced empty file for {}",
                        src.display()
                    ));
                    continue;
                }
                if let Err(e) = std::fs::remove_file(&src) {
                    let _ = std::fs::remove_file(&dest);
                    report.errors.push(format!(
                        "Could not remove original track {} after copy: {e}",
                        src.display()
                    ));
                    continue;
                }
                report.moved += 1;
                old_dirs.insert(src_dir);

                // Move sibling .lrc lyrics file alongside the consolidated track
                let src_lrc = src.with_extension("lrc");
                if src_lrc != src && src_lrc.is_file() {
                    let dest_lrc = dest.with_extension("lrc");
                    if !dest_lrc.exists() {
                        match stream_copy_no_fchmod(&src_lrc, &dest_lrc) {
                            Ok(lrc_bytes)
                                if lrc_bytes > 0
                                    && std::fs::metadata(&dest_lrc)
                                        .map(|m| m.len())
                                        .unwrap_or(0)
                                        > 0 =>
                            {
                                let _ = std::fs::remove_file(&src_lrc);
                            }
                            _ => {
                                let _ = std::fs::remove_file(&dest_lrc);
                            }
                        }
                    }
                }
            }
            Err(e) => {
                let _ = std::fs::remove_file(&dest);
                report.errors.push(format!(
                    "Could not consolidate {} into {}: {e}",
                    src.display(),
                    canonical_dir.display()
                ));
            }
        }
    }

    for old_dir in old_dirs {
        remove_empty_dirs_within_music_dir(&old_dir, &canonical_root);
    }

    touch_dir_mtime(&canonical_dir);
    report
}

pub async fn merge_multi_albums(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<MergeAlbumsRequest>,
) -> Result<Json<MergeAlbumsResponse>, (StatusCode, String)> {
    let creds = state.auth.verify_mutating_access(&headers).await?;
    let album_name = req.target_album_name.trim();
    let album_artist = req.target_album_artist.trim();
    if album_name.is_empty() || album_artist.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            "Target album name and album artist must not be empty".into(),
        ));
    }

    let mut updated = 0usize;
    let mut errors = Vec::new();
    let mut updated_paths: Vec<PathBuf> = Vec::new();

    for raw_path in req.track_paths.into_iter().take(200) {
        match resolve_safe_music_path(&state.music_dir, &raw_path) {
            Ok(canon) => {
                let is_comp = req
                    .compilation
                    .or_else(|| Some(album_artist.eq_ignore_ascii_case("Various Artists")));
                let patch = crate::metadata::CustomTagPatch {
                    album: Some(album_name),
                    album_artist: Some(album_artist),
                    compilation: is_comp,
                    clear_album_mbid: true,
                    ..Default::default()
                };
                match crate::metadata::write_custom_tag_patch(&canon, &patch).await {
                    Ok(()) => {
                        updated += 1;
                        updated_paths.push(canon);
                    }
                    Err(e) => errors.push(format!("{raw_path}: {e}")),
                }
            }
            Err(e) => errors.push(format!("{raw_path}: {e}")),
        }
    }

    let mut moved = 0usize;
    if !updated_paths.is_empty() {
        let music_dir = state.music_dir.clone();
        let album_artist_owned = album_artist.to_string();
        if let Ok(report) = tokio::task::spawn_blocking(move || {
            consolidate_merged_album_folders(&music_dir, &updated_paths, &album_artist_owned)
        })
        .await
        {
            moved = report.moved;
            errors.extend(report.errors);
        }
    }

    if updated > 0 || moved > 0 {
        state
            .scan_coalescer
            .schedule_incremental_scan(state.http.clone(), creds)
            .await;
    }

    Ok(Json(MergeAlbumsResponse {
        updated,
        moved,
        errors,
    }))
}

// -----------------------------------------------------------------------------
// v2.4.0 Tag & Metadata Editor: MusicBrainz Cover Lookup, Cover Embed & ReplayGain Scan
// -----------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverLookupRequest {
    pub artist: String,
    pub album: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverCandidate {
    pub mbid: String,
    pub title: String,
    pub artist: String,
    pub image_url: String,
}

pub fn is_allowed_cover_art_url(raw: &str) -> bool {
    let Ok(parsed) = url::Url::parse(raw.trim()) else {
        return false;
    };
    if parsed.scheme() != "https" {
        return false;
    }
    matches!(
        parsed.host_str().map(|h| h.to_ascii_lowercase()).as_deref(),
        Some("coverartarchive.org") | Some("archive.org")
    ) || parsed
        .host_str()
        .map(|h| {
            let low = h.to_ascii_lowercase();
            low.ends_with(".archive.org") || low.ends_with(".mzstatic.com")
        })
        .unwrap_or(false)
}

pub fn is_valid_image_bytes(bytes: &[u8]) -> bool {
    if bytes.len() < 12 {
        return false;
    }
    // JPEG: FF D8 FF
    let is_jpeg = bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF;
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    let is_png = bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    // WebP: RIFF....WEBP
    let is_webp = bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP";
    is_jpeg || is_png || is_webp
}

pub fn parse_ebur128_integrated_lufs(stderr: &str) -> Option<f32> {
    // Matches ffmpeg ebur128 summary line: "    I:         -14.2 LUFS"
    let mut last_i: Option<f32> = None;
    for line in stderr.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("I:") {
            let num_part = rest.trim().split_whitespace().next()?;
            if let Ok(val) = num_part.parse::<f32>() {
                if val.is_finite() && val > -70.0 && val < 10.0 {
                    last_i = Some(val);
                }
            }
        }
    }
    last_i
}

pub fn lufs_to_replaygain_db(integrated_lufs: f32) -> f32 {
    // ReplayGain 2.0 reference loudness is -18.0 LUFS
    ((-18.0 - integrated_lufs) * 100.0).round() / 100.0
}

pub async fn lookup_musicbrainz_covers(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CoverLookupRequest>,
) -> Result<Json<Vec<CoverCandidate>>, (StatusCode, String)> {
    let _creds = state.auth.verify_navidrome_user(&headers).await?;
    let artist = req.artist.trim();
    let album = req.album.trim();
    if artist.is_empty() && album.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            "Artist or album is required for cover lookup".into(),
        ));
    }

    let query = if !artist.is_empty() && !album.is_empty() {
        format!("release:\"{album}\" AND artist:\"{artist}\"")
    } else if !album.is_empty() {
        format!("release:\"{album}\"")
    } else {
        format!("artist:\"{artist}\"")
    };

    let mut url = url::Url::parse("https://musicbrainz.org/ws/2/release/")
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    url.query_pairs_mut()
        .append_pair("query", &query)
        .append_pair("fmt", "json")
        .append_pair("limit", "6");

    let resp = state
        .http
        .get(url)
        .header("User-Agent", "Gamify/2.4.0 (https://music.nodemi.nl)")
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| (StatusCode::BAD_GATEWAY, format!("MusicBrainz error: {e}")))?;

    if !resp.status().is_success() {
        return Ok(Json(Vec::new()));
    }

    let json: serde_json::Value = resp.json().await.unwrap_or_default();
    let mut candidates = Vec::new();
    if let Some(releases) = json.get("releases").and_then(|v| v.as_array()) {
        for rel in releases.iter().take(6) {
            let Some(mbid) = rel.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            let title = rel
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or(album)
                .to_string();
            let rel_artist = rel
                .pointer("/artist-credit/0/name")
                .and_then(|v| v.as_str())
                .unwrap_or(artist)
                .to_string();
            candidates.push(CoverCandidate {
                mbid: mbid.to_string(),
                title,
                artist: rel_artist,
                image_url: format!("https://coverartarchive.org/release/{mbid}/front-500"),
            });
        }
    }

    Ok(Json(candidates))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbedCoverRequest {
    pub image_url: String,
    pub track_paths: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbedCoverResponse {
    pub updated: usize,
    pub errors: Vec<String>,
}

pub async fn embed_track_cover(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<EmbedCoverRequest>,
) -> Result<Json<EmbedCoverResponse>, (StatusCode, String)> {
    const MAX_COVER_BYTES: usize = 8 * 1024 * 1024;
    let creds = state.auth.verify_mutating_access(&headers).await?;
    if !is_allowed_cover_art_url(&req.image_url) {
        return Err((
            StatusCode::BAD_REQUEST,
            "Only HTTPS Cover Art Archive URLs are permitted".into(),
        ));
    }

    // SEC-01: Enforce allowlist on every redirect hop (max 3 hops) to prevent redirect SSRF
    let safe_client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 3 {
                attempt.error("Too many redirects")
            } else if is_allowed_cover_art_url(attempt.url().as_str()) {
                attempt.follow()
            } else {
                attempt.error("Blocked redirect to disallowed host")
            }
        }))
        .build()
        .map_err(|e| {
            warn!("Failed building cover HTTP client: {e}");
            (StatusCode::INTERNAL_SERVER_ERROR, "Internal HTTP client error".into())
        })?;

    let mut img_resp = safe_client
        .get(req.image_url.trim())
        .header("User-Agent", "Gamify/2.4.0 (https://music.nodemi.nl)")
        .send()
        .await
        .map_err(|e| {
            warn!("Cover download failed: {e}");
            (StatusCode::BAD_GATEWAY, "Cover download failed".into())
        })?;
    if !img_resp.status().is_success() {
        return Err((
            StatusCode::BAD_GATEWAY,
            format!("Cover Art Archive returned HTTP {}", img_resp.status()),
        ));
    }

    // SEC-01: Stream chunks with a hard 8 MB cap before buffering into memory
    let mut bytes = Vec::with_capacity(128 * 1024);
    while let Some(chunk) = img_resp.chunk().await.map_err(|e| {
        warn!("Failed reading cover chunk: {e}");
        (StatusCode::BAD_GATEWAY, "Failed reading cover image".into())
    })? {
        if bytes.len().saturating_add(chunk.len()) > MAX_COVER_BYTES {
            return Err((
                StatusCode::BAD_REQUEST,
                "Cover image exceeds 8 MB limit".into(),
            ));
        }
        bytes.extend_from_slice(&chunk);
    }

    if !is_valid_image_bytes(&bytes) {
        return Err((
            StatusCode::BAD_REQUEST,
            "Downloaded file is not a valid JPEG, PNG, or WebP image".into(),
        ));
    }

    let tmp_cover = std::env::temp_dir().join(format!("gamify-cover-{}.jpg", Uuid::new_v4()));
    tokio::fs::write(&tmp_cover, &bytes).await.map_err(|e| {
        warn!("Failed writing temp cover file: {e}");
        (StatusCode::INTERNAL_SERVER_ERROR, "Failed to write cover art".into())
    })?;

    let mut updated = 0usize;
    let mut errors = Vec::new();
    for raw_path in req.track_paths.into_iter().take(MAX_BATCH_TRACKS) {
        match resolve_safe_music_path(&state.music_dir, &raw_path) {
            Ok(canon) => {
                // Save folder cover.jpg alongside the album tracks so Navidrome picks it up cleanly
                if let Some(parent) = canon.parent() {
                    let cover_dest = parent.join("cover.jpg");
                    if let Err(e) = tokio::fs::copy(&tmp_cover, &cover_dest).await {
                        warn!("Failed copying cover to {}: {e}", cover_dest.display());
                        errors.push(format!("{raw_path}: failed to save cover"));
                    } else {
                        updated += 1;
                    }
                }
            }
            Err(e) => errors.push(format!("{raw_path}: {e}")),
        }
    }
    let _ = tokio::fs::remove_file(&tmp_cover).await;

    if updated > 0 {
        state
            .scan_coalescer
            .schedule_incremental_scan(state.http.clone(), creds)
            .await;
    }

    Ok(Json(EmbedCoverResponse { updated, errors }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanReplayGainRequest {
    pub track_paths: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayGainScanItem {
    pub path: String,
    pub integrated_lufs: Option<f32>,
    pub gain_db: Option<f32>,
    pub error: Option<String>,
}

pub async fn scan_track_replaygain(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ScanReplayGainRequest>,
) -> Result<Json<Vec<ReplayGainScanItem>>, (StatusCode, String)> {
    let _creds = state.auth.verify_mutating_access(&headers).await?;
    // SEC-02: Bound concurrent ffmpeg scans via the shared worker semaphore
    let _permit = state.job_sem.acquire().await.map_err(|_| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            "Loudness scanner busy".into(),
        )
    })?;
    let mut results = Vec::new();

    for raw_path in req.track_paths.into_iter().take(20) {
        match resolve_safe_music_path(&state.music_dir, &raw_path) {
            Ok(canon) => {
                let mut cmd = tokio::process::Command::new("ffmpeg");
                cmd.kill_on_drop(true)
                    .arg("-nostats")
                    .arg("-i")
                    .arg(&canon)
                    .args(["-filter_complex", "ebur128=peak=true", "-f", "null", "-"]);
                let timed = tokio::time::timeout(Duration::from_secs(30), cmd.output()).await;
                match timed {
                    Ok(Ok(out)) => {
                        let stderr = String::from_utf8_lossy(&out.stderr);
                        if let Some(lufs) = parse_ebur128_integrated_lufs(&stderr) {
                            results.push(ReplayGainScanItem {
                                path: raw_path,
                                integrated_lufs: Some(lufs),
                                gain_db: Some(lufs_to_replaygain_db(lufs)),
                                error: None,
                            });
                        } else {
                            results.push(ReplayGainScanItem {
                                path: raw_path,
                                integrated_lufs: None,
                                gain_db: None,
                                error: Some("Could not parse loudness from ffmpeg output".into()),
                            });
                        }
                    }
                    Ok(Err(e)) => {
                        warn!("ffmpeg replaygain scan failed for {raw_path}: {e}");
                        results.push(ReplayGainScanItem {
                            path: raw_path,
                            integrated_lufs: None,
                            gain_db: None,
                            error: Some("ffmpeg unavailable".into()),
                        });
                    }
                    Err(_) => results.push(ReplayGainScanItem {
                        path: raw_path,
                        integrated_lufs: None,
                        gain_db: None,
                        error: Some("ReplayGain scan timed out".into()),
                    }),
                }
            }
            Err(_) => results.push(ReplayGainScanItem {
                path: raw_path,
                integrated_lufs: None,
                gain_db: None,
                error: Some("Invalid track path".into()),
            }),
        }
    }

    Ok(Json(results))
}

// -----------------------------------------------------------------------------
// v2.6.2 Picard-Style Tag Studio: Direct Tag Write & MusicBrainz Release Lookup
// -----------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteTrackTagsItem {
    pub path: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub artist: Option<String>,
    #[serde(default)]
    pub album: Option<String>,
    #[serde(default)]
    pub album_artist: Option<String>,
    #[serde(default)]
    pub genre: Option<String>,
    #[serde(default)]
    pub mood: Option<String>,
    #[serde(default)]
    pub bpm: Option<u32>,
    #[serde(default)]
    pub year: Option<u32>,
    #[serde(default)]
    pub compilation: Option<bool>,
    #[serde(default)]
    pub clear_album_mbid: Option<bool>,
    #[serde(default)]
    pub clear_artist_mbid: Option<bool>,
    #[serde(default)]
    pub artists_list: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteTagsRequest {
    pub tracks: Vec<WriteTrackTagsItem>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteTagsResponse {
    pub updated: usize,
    pub skipped: usize,
    pub errors: Vec<String>,
}

/// Write explicit user/Discover/Picard tags directly to audio files on disk and trigger Navidrome rescan.
pub async fn write_library_tags(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<WriteTagsRequest>,
) -> Result<Json<WriteTagsResponse>, (StatusCode, String)> {
    let creds = state.auth.verify_mutating_access(&headers).await?;

    let mut updated = 0usize;
    let mut skipped = 0usize;
    let mut errors = Vec::new();

    for item in req.tracks.into_iter().take(MAX_BATCH_TRACKS) {
        let canon = match resolve_safe_music_path(&state.music_dir, &item.path) {
            Ok(p) => p,
            Err(e) => {
                skipped += 1;
                errors.push(format!("{}: {e}", item.path));
                continue;
            }
        };

        fn clean_opt(v: &Option<String>) -> Option<&str> {
            v.as_deref().map(str::trim).filter(|s| !s.is_empty())
        }
        let valid_bpm = item.bpm.filter(|&b| (40..=260).contains(&b));
        let valid_year = item.year.filter(|&y| (1900..=2100).contains(&y));

        let cleaned_artists_list: Option<Vec<String>> = item.artists_list.map(|list| {
            list.into_iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
        }).filter(|v| !v.is_empty());

        let patch = crate::metadata::CustomTagPatch {
            title: clean_opt(&item.title),
            artist: clean_opt(&item.artist),
            artists_list: cleaned_artists_list.as_deref(),
            album: clean_opt(&item.album),
            album_artist: clean_opt(&item.album_artist),
            genre: clean_opt(&item.genre),
            mood: clean_opt(&item.mood),
            bpm: valid_bpm,
            year: valid_year,
            compilation: item.compilation,
            clear_album_mbid: item.clear_album_mbid.unwrap_or(false),
            clear_artist_mbid: item.clear_artist_mbid.unwrap_or(false),
        };

        if patch.title.is_none()
            && patch.artist.is_none()
            && patch.artists_list.is_none()
            && patch.album.is_none()
            && patch.album_artist.is_none()
            && patch.genre.is_none()
            && patch.mood.is_none()
            && patch.bpm.is_none()
            && patch.year.is_none()
            && patch.compilation.is_none()
            && !patch.clear_album_mbid
            && !patch.clear_artist_mbid
        {
            skipped += 1;
            errors.push(format!(
                "{}: no valid tag fields provided to write",
                item.path
            ));
            continue;
        }

        match crate::metadata::write_custom_tag_patch(&canon, &patch).await {
            Ok(()) => updated += 1,
            Err(e) => {
                skipped += 1;
                errors.push(format!("{}: {e}", item.path));
            }
        }
    }

    if updated > 0 {
        state
            .scan_coalescer
            .schedule_incremental_scan(state.http.clone(), creds)
            .await;
    }

    Ok(Json(WriteTagsResponse {
        updated,
        skipped,
        errors,
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PicardLookupRequest {
    pub album: String,
    #[serde(default)]
    pub artist: Option<String>,
    #[serde(default)]
    pub track_count: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PicardTrackCandidate {
    pub position: u32,
    pub title: String,
    pub artist: String,
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PicardReleaseCandidate {
    pub id: String,
    pub source: &'static str,
    pub title: String,
    pub album_artist: String,
    pub is_compilation: bool,
    pub year: Option<u32>,
    pub country: Option<String>,
    pub genre: Option<String>,
    pub cover_url: Option<String>,
    pub score: u32,
    pub track_count: usize,
    pub tracks: Vec<PicardTrackCandidate>,
}

/// Picard-style album release matcher querying MusicBrainz (with full tracklist) + Apple Music/iTunes.
pub async fn picard_album_lookup(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<PicardLookupRequest>,
) -> Result<Json<Vec<PicardReleaseCandidate>>, (StatusCode, String)> {
    let _creds = state.auth.verify_mutating_access(&headers).await?;
    let album = req.album.trim();
    if album.is_empty() {
        return Err((StatusCode::BAD_REQUEST, "Album title is required".into()));
    }
    let artist = req.artist.as_deref().map(str::trim).unwrap_or("");

    let mut candidates: Vec<PicardReleaseCandidate> = Vec::new();

    // 1. MusicBrainz Release search
    let mb_query = if !artist.is_empty() && !artist.eq_ignore_ascii_case("Various Artists") {
        format!(
            "release:\"{}\" AND artist:\"{}\"",
            album.replace('"', ""),
            artist.replace('"', "")
        )
    } else {
        format!("release:\"{}\"", album.replace('"', ""))
    };

    if let Ok(mut mb_url) = url::Url::parse("https://musicbrainz.org/ws/2/release/") {
        mb_url
            .query_pairs_mut()
            .append_pair("query", &mb_query)
            .append_pair("fmt", "json")
            .append_pair("limit", "5");

        if let Ok(resp) = state
            .http
            .get(mb_url)
            .header(reqwest::header::USER_AGENT, "Gamify/2.6 (https://music.nodemi.nl)")
            .timeout(Duration::from_secs(8))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(body) = resp.json::<serde_json::Value>().await {
                    if let Some(releases) = body.get("releases").and_then(|r| r.as_array()) {
                        for rel in releases.iter().take(4) {
                            let Some(mbid) = rel.get("id").and_then(|v| v.as_str()) else {
                                continue;
                            };
                            let title = rel
                                .get("title")
                                .and_then(|v| v.as_str())
                                .unwrap_or(album)
                                .to_string();
                            let album_artist = rel
                                .get("artist-credit")
                                .and_then(|ac| ac.as_array())
                                .map(|arr| {
                                    arr.iter()
                                        .map(|a| {
                                            let name = a
                                                .get("name")
                                                .and_then(|n| n.as_str())
                                                .unwrap_or("");
                                            let jp = a
                                                .get("joinphrase")
                                                .and_then(|j| j.as_str())
                                                .unwrap_or("");
                                            format!("{name}{jp}")
                                        })
                                        .collect::<String>()
                                })
                                .filter(|s| !s.trim().is_empty())
                                .unwrap_or_else(|| {
                                    if artist.is_empty() {
                                        "Various Artists".to_string()
                                    } else {
                                        artist.to_string()
                                    }
                                });
                            let is_compilation =
                                album_artist.eq_ignore_ascii_case("Various Artists");
                            let year = rel
                                .get("date")
                                .and_then(|d| d.as_str())
                                .and_then(|d| d.get(..4))
                                .and_then(|y| y.parse::<u32>().ok());
                            let country = rel
                                .get("country")
                                .and_then(|c| c.as_str())
                                .map(ToString::to_string);
                            let score = rel
                                .get("score")
                                .and_then(|s| s.as_u64())
                                .unwrap_or(80) as u32;
                            let track_count = rel
                                .get("track-count")
                                .and_then(|c| c.as_u64())
                                .unwrap_or(0) as usize;
                            let cover_url = Some(format!(
                                "https://coverartarchive.org/release/{mbid}/front-500"
                            ));

                            candidates.push(PicardReleaseCandidate {
                                id: mbid.to_string(),
                                source: "musicbrainz",
                                title,
                                album_artist,
                                is_compilation,
                                year,
                                country,
                                genre: None,
                                cover_url,
                                score,
                                track_count,
                                tracks: Vec::new(),
                            });
                        }
                    }
                }
            }
        }
    }

    // Fetch full tracklist + tags for the top MusicBrainz release match
    if let Some(top) = candidates.first_mut() {
        if top.source == "musicbrainz" {
            let detail_url = format!(
                "https://musicbrainz.org/ws/2/release/{}?inc=recordings+artist-credits+tags&fmt=json",
                top.id
            );
            if let Ok(resp) = state
                .http
                .get(&detail_url)
                .header(reqwest::header::USER_AGENT, "Gamify/2.6 (https://music.nodemi.nl)")
                .timeout(Duration::from_secs(8))
                .send()
                .await
            {
                if resp.status().is_success() {
                    if let Ok(detail) = resp.json::<serde_json::Value>().await {
                        if let Some(tags) = detail.get("tags").and_then(|t| t.as_array()) {
                            let best_tag = tags
                                .iter()
                                .max_by_key(|t| t.get("count").and_then(|c| c.as_i64()).unwrap_or(0))
                                .and_then(|t| t.get("name").and_then(|n| n.as_str()));
                            if let Some(g) = best_tag {
                                top.genre = Some(g.to_string());
                            }
                        }
                        if let Some(media) = detail.get("media").and_then(|m| m.as_array()) {
                            let mut pos = 1u32;
                            for medium in media {
                                if let Some(tracks) =
                                    medium.get("tracks").and_then(|t| t.as_array())
                                {
                                    for tr in tracks {
                                        let t_title = tr
                                            .get("title")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("")
                                            .to_string();
                                        let t_artist = tr
                                            .get("artist-credit")
                                            .and_then(|ac| ac.as_array())
                                            .map(|arr| {
                                                arr.iter()
                                                    .map(|a| {
                                                        let n = a
                                                            .get("name")
                                                            .and_then(|v| v.as_str())
                                                            .unwrap_or("");
                                                        let j = a
                                                            .get("joinphrase")
                                                            .and_then(|v| v.as_str())
                                                            .unwrap_or("");
                                                        format!("{n}{j}")
                                                    })
                                                    .collect::<String>()
                                            })
                                            .filter(|s| !s.trim().is_empty())
                                            .unwrap_or_else(|| top.album_artist.clone());
                                        let dur_ms = tr.get("length").and_then(|l| l.as_u64());
                                        if !t_title.is_empty() {
                                            top.tracks.push(PicardTrackCandidate {
                                                position: pos,
                                                title: t_title,
                                                artist: t_artist,
                                                duration_ms: dur_ms,
                                            });
                                            pos += 1;
                                        }
                                    }
                                }
                            }
                            if !top.tracks.is_empty() {
                                top.track_count = top.tracks.len();
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Apple Music / iTunes Album search (great for genres, indie/VTuber/modern releases & square covers)
    let itunes_term = if !artist.is_empty() && !artist.eq_ignore_ascii_case("Various Artists") {
        format!("{artist} {album}")
    } else {
        album.to_string()
    };
    if let Ok(mut itunes_url) = url::Url::parse("https://itunes.apple.com/search") {
        itunes_url
            .query_pairs_mut()
            .append_pair("term", &itunes_term)
            .append_pair("media", "music")
            .append_pair("entity", "album")
            .append_pair("limit", "4");

        if let Ok(resp) = state
            .http
            .get(itunes_url)
            .header(reqwest::header::USER_AGENT, "Gamify/2.6 (https://music.nodemi.nl)")
            .timeout(Duration::from_secs(6))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(body) = resp.json::<serde_json::Value>().await {
                    if let Some(results) = body.get("results").and_then(|r| r.as_array()) {
                        for item in results.iter().take(3) {
                            let cid = item
                                .get("collectionId")
                                .and_then(|v| v.as_u64())
                                .map(|n| format!("itunes-{n}"))
                                .unwrap_or_default();
                            let title = item
                                .get("collectionName")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let aa = item
                                .get("artistName")
                                .and_then(|v| v.as_str())
                                .unwrap_or("Various Artists")
                                .to_string();
                            if cid.is_empty() || title.is_empty() {
                                continue;
                            }
                            let genre = item
                                .get("primaryGenreName")
                                .and_then(|v| v.as_str())
                                .map(ToString::to_string);
                            let year = item
                                .get("releaseDate")
                                .and_then(|v| v.as_str())
                                .and_then(|d| d.get(..4))
                                .and_then(|y| y.parse::<u32>().ok());
                            let cover_url = item
                                .get("artworkUrl100")
                                .and_then(|v| v.as_str())
                                .map(|u| u.replace("100x100bb", "600x600bb"));
                            let track_count = item
                                .get("trackCount")
                                .and_then(|v| v.as_u64())
                                .unwrap_or(0) as usize;
                            let count_bonus = match req.track_count {
                                Some(expected) if expected > 0 && expected == track_count => 10,
                                _ => 0,
                            };
                            candidates.push(PicardReleaseCandidate {
                                id: cid,
                                source: "itunes",
                                title,
                                album_artist: aa.clone(),
                                is_compilation: aa.eq_ignore_ascii_case("Various Artists"),
                                year,
                                country: item
                                    .get("country")
                                    .and_then(|v| v.as_str())
                                    .map(ToString::to_string),
                                genre,
                                cover_url,
                                score: 85 + count_bonus,
                                track_count,
                                tracks: Vec::new(),
                            });
                        }
                    }
                }
            }
        }
    }

    candidates.sort_by(|a, b| b.score.cmp(&a.score));
    Ok(Json(candidates))
}

#[cfg(test)]
mod v24_tests {
    use super::*;

    #[test]
    fn replaygain_ebur128_parser_and_gain_math() {
        let sample = "
[Parsed_ebur128_0 @ 0x1] Summary:
  Integrated loudness:
    I:         -13.4 LUFS
    Threshold: -23.6 LUFS
";
        let lufs = parse_ebur128_integrated_lufs(sample).expect("parsed LUFS");
        assert!((lufs - (-13.4)).abs() < 0.01);
        let gain = lufs_to_replaygain_db(lufs);
        assert!((gain - (-4.6)).abs() < 0.01);
    }

    #[test]
    fn cover_art_url_allowlist_blocks_ssrf() {
        assert!(is_allowed_cover_art_url(
            "https://coverartarchive.org/release/abc/front-500"
        ));
        assert!(!is_allowed_cover_art_url("http://127.0.0.1/cover.jpg"));
        assert!(!is_allowed_cover_art_url("https://evil.example.com/a.jpg"));
    }

    #[test]
    fn image_magic_byte_validator_accepts_jpeg_png_webp_only() {
        assert!(is_valid_image_bytes(&[0xFF, 0xD8, 0xFF, 0xE0, 0, 0, 0, 0, 0, 0, 0, 0]));
        assert!(is_valid_image_bytes(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0]));
        assert!(is_valid_image_bytes(b"RIFF\x00\x00\x00\x00WEBP"));
        assert!(!is_valid_image_bytes(b"<html>not an image</html>"));
        assert!(!is_valid_image_bytes(b"short"));
    }

    #[test]
    fn resolve_safe_music_path_normalizes_prefixes_and_blocks_traversal() {
        let tmp = tempfile::TempDir::new().unwrap();
        let music_dir = tmp.path().join("music");
        let outside = tmp.path().join("outside.flac");
        let track = music_dir.join("Artist").join("Album").join("01.flac");
        std::fs::create_dir_all(track.parent().unwrap()).unwrap();
        std::fs::write(&track, b"flac").unwrap();
        std::fs::write(&outside, b"secret").unwrap();

        let expected = std::fs::canonicalize(&track).unwrap();

        // Standard relative path
        assert_eq!(
            resolve_safe_music_path(&music_dir, "Artist/Album/01.flac").unwrap(),
            expected
        );
        // Leading slash
        assert_eq!(
            resolve_safe_music_path(&music_dir, "/Artist/Album/01.flac").unwrap(),
            expected
        );
        // Redundant music/ or /music/ prefix
        assert_eq!(
            resolve_safe_music_path(&music_dir, "music/Artist/Album/01.flac").unwrap(),
            expected
        );
        assert_eq!(
            resolve_safe_music_path(&music_dir, "/music/Artist/Album/01.flac").unwrap(),
            expected
        );
        // Full canonical music_dir prefix
        let full_prefixed = format!("{}/Artist/Album/01.flac", music_dir.display());
        assert_eq!(
            resolve_safe_music_path(&music_dir, &full_prefixed).unwrap(),
            expected
        );

        // Traversal and jail escapes must be rejected
        assert!(resolve_safe_music_path(&music_dir, "../outside.flac").is_err());
        assert!(resolve_safe_music_path(&music_dir, "music/../../outside.flac").is_err());
        assert!(resolve_safe_music_path(&music_dir, "/music/../outside.flac").is_err());
        assert!(resolve_safe_music_path(&music_dir, "bad\0path.flac").is_err());

        #[cfg(unix)]
        {
            let link = music_dir.join("escape.flac");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            assert!(resolve_safe_music_path(&music_dir, "escape.flac").is_err());
        }
    }

    #[test]
    fn custom_tag_payload_serializes_clear_album_mbid_for_split_unification() {
        let unify_patch = crate::metadata::CustomTagPatch {
            album: Some("Blackout EP"),
            album_artist: Some("Various Artists"),
            compilation: Some(true),
            clear_album_mbid: true,
            ..Default::default()
        };
        let payload = crate::metadata::build_custom_tag_payload("/music/a/1.opus", &unify_patch);
        assert_eq!(payload["album"], "Blackout EP");
        assert_eq!(payload["albumArtist"], "Various Artists");
        assert_eq!(payload["compilation"], true);
        assert_eq!(payload["clearAlbumMbid"], true);

        let default_patch = crate::metadata::CustomTagPatch {
            genre: Some("Synthwave"),
            ..Default::default()
        };
        let default_payload =
            crate::metadata::build_custom_tag_payload("/music/a/1.opus", &default_patch);
        assert_eq!(default_payload["clearAlbumMbid"], false);
    }

    #[test]
    fn consolidate_merged_album_folders_moves_tracks_and_lrc_and_cleans_empty_dirs() {
        let tmp = tempfile::TempDir::new().unwrap();
        let music_dir = tmp.path().join("music");

        // Primary folder under matching album_artist
        let canonical_album_dir = music_dir.join("Daft Punk").join("Discovery");
        // Split folder under collaborator artist with a companion .lrc and a filename collision
        let split_album_dir = music_dir.join("Romanthony").join("Discovery");
        std::fs::create_dir_all(&canonical_album_dir).unwrap();
        std::fs::create_dir_all(&split_album_dir).unwrap();

        let track1 = canonical_album_dir.join("01 - One More Time.flac");
        let track2 = split_album_dir.join("02 - Aerodynamic.flac");
        let track2_lrc = split_album_dir.join("02 - Aerodynamic.lrc");
        let track3_collision = split_album_dir.join("01 - One More Time.flac");
        let track3_collision_lrc = split_album_dir.join("01 - One More Time.lrc");

        std::fs::write(&track1, b"flac-track-1-bytes").unwrap();
        std::fs::write(&track2, b"flac-track-2-bytes").unwrap();
        std::fs::write(&track2_lrc, b"[00:01.00] Aerodynamic").unwrap();
        std::fs::write(&track3_collision, b"flac-track-3-alt-bytes").unwrap();
        std::fs::write(&track3_collision_lrc, b"[00:01.00] One More Time Alt").unwrap();

        let report = consolidate_merged_album_folders(
            &music_dir,
            &[track1.clone(), track2.clone(), track3_collision.clone()],
            "Daft Punk",
        );

        assert!(report.errors.is_empty(), "unexpected errors: {:?}", report.errors);
        assert_eq!(report.moved, 2);
        assert_eq!(
            report.canonical_dir,
            Some(std::fs::canonicalize(&canonical_album_dir).unwrap())
        );

        // Original track1 preserved untouched
        assert_eq!(std::fs::read(&track1).unwrap(), b"flac-track-1-bytes");
        // track2 and its .lrc moved into canonical folder
        let moved_track2 = canonical_album_dir.join("02 - Aerodynamic.flac");
        let moved_track2_lrc = canonical_album_dir.join("02 - Aerodynamic.lrc");
        assert_eq!(std::fs::read(&moved_track2).unwrap(), b"flac-track-2-bytes");
        assert_eq!(
            std::fs::read(&moved_track2_lrc).unwrap(),
            b"[00:01.00] Aerodynamic"
        );
        // Colliding filename renamed safely along with its .lrc
        let moved_track3 = canonical_album_dir.join("01 - One More Time (2).flac");
        let moved_track3_lrc = canonical_album_dir.join("01 - One More Time (2).lrc");
        assert_eq!(
            std::fs::read(&moved_track3).unwrap(),
            b"flac-track-3-alt-bytes"
        );
        assert_eq!(
            std::fs::read(&moved_track3_lrc).unwrap(),
            b"[00:01.00] One More Time Alt"
        );

        // Old source files and empty directories cleaned up, while music_dir itself remains intact
        assert!(!track2.exists());
        assert!(!track2_lrc.exists());
        assert!(!split_album_dir.exists());
        assert!(!music_dir.join("Romanthony").exists());
        assert!(music_dir.exists());
    }
}
