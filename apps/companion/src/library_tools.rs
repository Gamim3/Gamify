use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use axum::{
    extract::{Path as AxumPath, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use tracing::warn;
use uuid::Uuid;

use crate::AppState;

const MAX_BATCH_TRACKS: usize = 50;
const MAX_WRITE_TAG_TRACKS: usize = 250;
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

fn resolve_journal_batch_id(client_id: Option<&str>) -> String {
    if let Some(trimmed) = client_id.map(str::trim) {
        if !trimmed.is_empty()
            && trimmed.len() <= 128
            && trimmed
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return trimmed.to_string();
        }
    }
    Uuid::new_v4().to_string()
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
    if trimmed.starts_with("\\\\")
        || (trimmed.len() >= 2
            && trimmed.as_bytes()[0].is_ascii_alphabetic()
            && trimmed.as_bytes()[1] == b':')
    {
        return Err("Path traversal is not permitted".into());
    }
    let normalized_slashes;
    let effective = if trimmed.contains('\\') {
        normalized_slashes = trimmed.replace('\\', "/");
        normalized_slashes.as_str()
    } else {
        trimmed
    };
    let raw_path = Path::new(effective);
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

    let stripped = effective.trim_start_matches('/');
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub genre: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub genres: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub year: Option<u32>,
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
                    genre: None,
                    genres: Vec::new(),
                    year: None,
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
                                genre: None,
                                genres: Vec::new(),
                                year: None,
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
                                genre: None,
                                genres: Vec::new(),
                                year: None,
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
                        genre: None,
                        genres: Vec::new(),
                        year: None,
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
            let parsed_year = meta
                .year
                .as_deref()
                .and_then(|s| s.get(..4).or(Some(s)))
                .and_then(|s| s.parse::<u32>().ok());
            let primary_genre = meta.genres.first().cloned();
            let msg = if !meta.genres.is_empty() {
                Some(format!("Genres: {}", meta.genres.join(", ")))
            } else {
                None
            };
            results.push(TagTrackResult {
                path: item.path,
                status: "tagged",
                bpm: meta.bpm,
                genre: primary_genre,
                genres: meta.genres,
                year: parsed_year,
                message: msg,
            });
        }
    }

    if tagged > 0 {
        state
            .scan_coalescer
            .trigger_immediate_scan(state.http.clone(), creds, true)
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
    #[serde(default)]
    pub skip_scan: bool,
    #[serde(default)]
    pub dry_run: bool,
    #[serde(default)]
    pub batch_id: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TagDiffEntry {
    pub file_path: String,
    pub before: crate::metadata::TagSnapshot,
    pub after: crate::metadata::TagSnapshot,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeAlbumsResponse {
    pub updated: usize,
    pub moved: usize,
    pub errors: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub batch_id: Option<String>,
    #[serde(default)]
    pub dry_run: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub diffs: Vec<TagDiffEntry>,
}

#[derive(Debug, Default)]
pub(crate) struct FolderConsolidationReport {
    pub canonical_dir: Option<PathBuf>,
    pub moved: usize,
    pub moved_paths: HashMap<PathBuf, PathBuf>,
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
                report.moved_paths.insert(src.clone(), dest.clone());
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

    let is_comp = req
        .compilation
        .or_else(|| Some(album_artist.eq_ignore_ascii_case("Various Artists")));
    let mut batch_inputs: Vec<(PathBuf, String, crate::metadata::CustomTagPatch<'_>)> = Vec::new();

    for raw_path in req.track_paths.into_iter().take(MAX_WRITE_TAG_TRACKS) {
        match resolve_safe_music_path(&state.music_dir, &raw_path) {
            Ok(canon) => {
                let patch = crate::metadata::CustomTagPatch {
                    album: Some(album_name),
                    album_artist: Some(album_artist),
                    compilation: is_comp,
                    clear_album_mbid: true,
                    ..Default::default()
                };
                batch_inputs.push((canon, raw_path, patch));
            }
            Err(e) => errors.push(format!("{raw_path}: {e}")),
        }
    }

    let canon_paths: Vec<PathBuf> = batch_inputs.iter().map(|(c, _, _)| c.clone()).collect();
    let before_map = crate::metadata::read_custom_tags_batch(&canon_paths)
        .await
        .unwrap_or_default();

    let mut diffs: Vec<TagDiffEntry> = Vec::with_capacity(batch_inputs.len());
    for (canon, raw_label, patch) in &batch_inputs {
        let key = canon.to_string_lossy().to_string();
        let before = before_map.get(&key).cloned().unwrap_or_default();
        let after = crate::metadata::apply_patch_to_snapshot(&before, patch);
        diffs.push(TagDiffEntry {
            file_path: raw_label.clone(),
            before,
            after,
        });
    }

    if req.dry_run {
        return Ok(Json(MergeAlbumsResponse {
            updated: 0,
            moved: 0,
            errors,
            batch_id: None,
            dry_run: true,
            diffs,
        }));
    }

    if !batch_inputs.is_empty() {
        match crate::metadata::write_custom_tag_patches_batch(&batch_inputs).await {
            Ok((batch_updated, batch_errors)) => {
                updated = batch_updated;
                let failed_labels: HashSet<&str> = batch_errors
                    .iter()
                    .filter_map(|e| e.split_once(": ").map(|(lbl, _)| lbl))
                    .collect();
                for (canon, raw_label, _) in &batch_inputs {
                    if !failed_labels.contains(raw_label.as_str()) {
                        updated_paths.push(canon.clone());
                    }
                }
                errors.extend(batch_errors);
            }
            Err(e) => errors.push(e),
        }
    }

    let mut moved = 0usize;
    let mut moved_paths: HashMap<PathBuf, PathBuf> = HashMap::new();
    if !updated_paths.is_empty() {
        let music_dir = state.music_dir.clone();
        let album_artist_owned = album_artist.to_string();
        if let Ok(report) = tokio::task::spawn_blocking(move || {
            consolidate_merged_album_folders(&music_dir, &updated_paths, &album_artist_owned)
        })
        .await
        {
            moved = report.moved;
            moved_paths = report.moved_paths;
            errors.extend(report.errors);
        }
    }

    let mut batch_id: Option<String> = None;
    if updated > 0 || moved > 0 {
        let updated_set: HashSet<PathBuf> = batch_inputs
            .iter()
            .filter_map(|(canon, raw_label, _)| {
                let failed = errors
                    .iter()
                    .any(|e| e.starts_with(&format!("{raw_label}: ")));
                if failed {
                    None
                } else {
                    Some(canon.clone())
                }
            })
            .collect();
        let mut journal_entries = Vec::new();
        for ((canon, _, _), diff) in batch_inputs.iter().zip(diffs.iter()) {
            if !updated_set.contains(canon) {
                continue;
            }
            let final_path = moved_paths.get(canon).unwrap_or(canon);
            let prev_path = moved_paths
                .get(canon)
                .map(|_| canon.to_string_lossy().to_string());
            journal_entries.push(crate::db::NewTagJournalEntry {
                file_path: final_path.to_string_lossy().to_string(),
                prev_file_path: prev_path,
                before_json: serde_json::to_string(&diff.before).unwrap_or_else(|_| "{}".into()),
                after_json: serde_json::to_string(&diff.after).unwrap_or_else(|_| "{}".into()),
            });
        }
        if !journal_entries.is_empty() {
            let new_id = resolve_journal_batch_id(req.batch_id.as_deref());
            let summary = req
                .summary
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("Merge album '{}' ({})", album_name, album_artist));
            if let Ok(batch) = state
                .db
                .insert_tag_journal_batch(&new_id, "merge_albums", &summary, journal_entries)
                .await
            {
                batch_id = Some(batch.id);
            }
        }
    }

    tracing::info!(
        "merge_multi_albums: album='{}' album_artist='{}' updated={} moved={} errors={} skip_scan={}",
        album_name,
        album_artist,
        updated,
        moved,
        errors.len(),
        req.skip_scan
    );

    if (updated > 0 || moved > 0) && !req.skip_scan {
        state
            .scan_coalescer
            .trigger_immediate_scan(state.http.clone(), creds, false)
            .await;
    }

    Ok(Json(MergeAlbumsResponse {
        updated,
        moved,
        errors,
        batch_id,
        dry_run: false,
        diffs,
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

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Ebur128Summary {
    pub integrated_lufs: f32,
    pub loudness_range_lu: f32,
    pub true_peak_linear: f32,
}

pub fn parse_ebur128_summary(stderr: &str) -> Option<Ebur128Summary> {
    let mut last_i: Option<f32> = None;
    let mut last_lra: Option<f32> = None;
    let mut last_peak_dbfs: Option<f32> = None;
    let mut in_true_peak_section = false;

    for line in stderr.lines() {
        let trimmed = line.trim();
        if trimmed.eq_ignore_ascii_case("True peak:") {
            in_true_peak_section = true;
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("I:") {
            if let Some(num_part) = rest.trim().split_whitespace().next() {
                if let Ok(val) = num_part.parse::<f32>() {
                    if val.is_finite() && val > -70.0 && val < 10.0 {
                        last_i = Some(val);
                    }
                }
            }
        } else if let Some(rest) = trimmed.strip_prefix("LRA:") {
            if let Some(num_part) = rest.trim().split_whitespace().next() {
                if let Ok(val) = num_part.parse::<f32>() {
                    if val.is_finite() && (0.0..=60.0).contains(&val) {
                        last_lra = Some(val);
                    }
                }
            }
        } else if let Some(rest) = trimmed.strip_prefix("Peak:") {
            if in_true_peak_section || rest.contains("dBFS") {
                if let Some(num_part) = rest.trim().split_whitespace().next() {
                    if let Ok(val) = num_part.parse::<f32>() {
                        if val.is_finite() && (-120.0..=12.0).contains(&val) {
                            last_peak_dbfs = Some(val);
                        }
                    }
                }
            }
        }
    }

    let integrated_lufs = last_i?;
    let loudness_range_lu = last_lra.unwrap_or(0.0);
    let true_peak_linear = last_peak_dbfs
        .map(|dbfs| 10.0_f32.powf(dbfs / 20.0).clamp(0.0001, 4.0))
        .unwrap_or(1.0);

    Some(Ebur128Summary {
        integrated_lufs,
        loudness_range_lu,
        true_peak_linear,
    })
}

pub fn parse_ebur128_integrated_lufs(stderr: &str) -> Option<f32> {
    parse_ebur128_summary(stderr).map(|s| s.integrated_lufs)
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
    #[serde(default)]
    pub image_url: Option<String>,
    #[serde(default)]
    pub image_data_url: Option<String>,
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

    let bytes = if let Some(raw_data_url) = req
        .image_data_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        use base64::Engine as _;
        let b64 = if let Some(comma) = raw_data_url.find(',') {
            let header = &raw_data_url[..comma].to_ascii_lowercase();
            if !header.starts_with("data:image/") || !header.contains(";base64") {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "Uploaded cover must be a base64 image data URL".into(),
                ));
            }
            &raw_data_url[comma + 1..]
        } else {
            raw_data_url
        };
        if b64.len() > (MAX_COVER_BYTES * 4) / 3 + 64 {
            return Err((
                StatusCode::BAD_REQUEST,
                "Cover image exceeds 8 MB limit".into(),
            ));
        }
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(b64.trim())
            .map_err(|_| (StatusCode::BAD_REQUEST, "Invalid base64 cover image".into()))?;
        if decoded.len() > MAX_COVER_BYTES {
            return Err((
                StatusCode::BAD_REQUEST,
                "Cover image exceeds 8 MB limit".into(),
            ));
        }
        decoded
    } else {
        let image_url = req
            .image_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                (
                    StatusCode::BAD_REQUEST,
                    "Provide either imageUrl or imageDataUrl".into(),
                )
            })?;
        if !is_allowed_cover_art_url(image_url) {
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
            .get(image_url)
            .header("User-Agent", "Gamify/2.8.0 (https://music.nodemi.nl)")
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
        let mut downloaded = Vec::with_capacity(128 * 1024);
        while let Some(chunk) = img_resp.chunk().await.map_err(|e| {
            warn!("Failed reading cover chunk: {e}");
            (StatusCode::BAD_GATEWAY, "Failed reading cover image".into())
        })? {
            if downloaded.len().saturating_add(chunk.len()) > MAX_COVER_BYTES {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "Cover image exceeds 8 MB limit".into(),
                ));
            }
            downloaded.extend_from_slice(&chunk);
        }
        downloaded
    };

    if !is_valid_image_bytes(&bytes) {
        return Err((
            StatusCode::BAD_REQUEST,
            "Downloaded file is not a valid JPEG, PNG, or WebP image".into(),
        ));
    }

    let cover_ext = if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        "png"
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "webp"
    } else {
        "jpg"
    };

    let is_shared_dir = |dir: &Path| -> bool {
        if dir == state.music_dir.as_path() {
            return true;
        }
        let base = dir
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if matches!(
            base.as_str(),
            "_unmatched"
                | "_unofficial"
                | "unmatched"
                | "unofficial"
                | "singles"
                | "uploads"
                | "downloads"
                | "unsorted"
                | "misc"
                | "music"
        ) {
            return true;
        }
        if let Ok(entries) = std::fs::read_dir(dir) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let name_str = name.to_string_lossy();
                if name_str.starts_with('.') {
                    continue;
                }
                if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                    return true;
                }
            }
        }
        false
    };

    let mut updated = 0usize;
    let mut errors = Vec::new();
    let mut touched_dirs = HashSet::new();
    let mut valid_track_paths: Vec<PathBuf> = Vec::new();
    for raw_path in req.track_paths.into_iter().take(MAX_BATCH_TRACKS) {
        match resolve_safe_music_path(&state.music_dir, &raw_path) {
            Ok(canon) => {
                valid_track_paths.push(canon.clone());
                // Save folder cover.jpg/cover.png alongside the album tracks using content-only write
                // (no tokio::fs::copy / fchmod so NFSv4 ACLs stay intact),
                // but NEVER write a folder-wide cover into shared/multi-album directories like _Unmatched
                // or through an existing symlink.
                if let Some(parent) = canon.parent() {
                    if !is_shared_dir(parent) && !touched_dirs.contains(parent) {
                        let cover_dest = parent.join(format!("cover.{cover_ext}"));
                        let is_symlink = tokio::fs::symlink_metadata(&cover_dest)
                            .await
                            .map(|m| m.file_type().is_symlink())
                            .unwrap_or(false);
                        if is_symlink {
                            errors.push(format!("{raw_path}: refused to write cover through symlink"));
                        } else if let Err(e) = tokio::fs::write(&cover_dest, &bytes).await {
                            warn!("Failed writing cover to {}: {e}", cover_dest.display());
                            errors.push(format!("{raw_path}: failed to save cover"));
                        } else {
                            // Remove stale cover/folder/front files with other extensions so Navidrome picks up the new cover
                            for base_name in ["cover", "folder", "front"] {
                                for stale_ext in ["jpg", "jpeg", "png", "webp"] {
                                    if base_name == "cover" && stale_ext == cover_ext {
                                        continue;
                                    }
                                    let stale = parent.join(format!("{base_name}.{stale_ext}"));
                                    if let Ok(m) = tokio::fs::symlink_metadata(&stale).await {
                                        if !m.file_type().is_symlink() {
                                            let _ = tokio::fs::remove_file(&stale).await;
                                        }
                                    }
                                }
                            }
                            touched_dirs.insert(parent.to_path_buf());
                        }
                    }
                }
            }
            Err(e) => errors.push(format!("{raw_path}: {e}")),
        }
    }

    // Also embed the cover art directly into each audio file via Mutagen (handles FLAC, Opus/Vorbis,
    // MP3, WAV, AIFF, M4A) and bump file mtimes so Navidrome always replaces cached/embedded art.
    if !valid_track_paths.is_empty() {
        let tmp_cover = std::env::temp_dir().join(format!(
            "gamify-cover-{}.{cover_ext}",
            uuid::Uuid::new_v4()
        ));
        if tokio::fs::write(&tmp_cover, &bytes).await.is_ok() {
            let paths_vec: Vec<String> = valid_track_paths
                .iter()
                .map(|p| p.to_string_lossy().to_string())
                .collect();
            let tmp_cover_clone = tmp_cover.clone();
            let embed_res = tokio::task::spawn_blocking(move || -> (usize, Vec<String>) {
                let payload = serde_json::json!({
                    "coverPath": tmp_cover_clone.to_string_lossy(),
                    "paths": paths_vec,
                });
                let mut child = match std::process::Command::new("python3")
                    .args(["-c", MUTAGEN_BATCH_EMBED_COVER_SCRIPT])
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped())
                    .spawn()
                {
                    Ok(c) => c,
                    Err(e) => return (0, vec![format!("Failed to spawn python3 cover embedder: {e}")]),
                };
                if let Some(mut stdin) = child.stdin.take() {
                    use std::io::Write as _;
                    let _ = stdin.write_all(payload.to_string().as_bytes());
                }
                match child.wait_with_output() {
                    Ok(out) if out.status.success() => {
                        if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&out.stdout) {
                            let u = v.get("updated").and_then(|x| x.as_u64()).unwrap_or(0) as usize;
                            let errs = v
                                .get("errors")
                                .and_then(|x| x.as_array())
                                .map(|arr| {
                                    arr.iter()
                                        .filter_map(|s| s.as_str().map(String::from))
                                        .collect()
                                })
                                .unwrap_or_default();
                            (u, errs)
                        } else {
                            (0, Vec::new())
                        }
                    }
                    Ok(out) => (
                        0,
                        vec![format!(
                            "Cover embedder error: {}",
                            String::from_utf8_lossy(&out.stderr).trim()
                        )],
                    ),
                    Err(e) => (0, vec![format!("Cover embedder failed: {e}")]),
                }
            })
            .await;
            let _ = tokio::fs::remove_file(&tmp_cover).await;
            if let Ok((emb_updated, emb_errors)) = embed_res {
                updated = updated.max(emb_updated);
                errors.extend(emb_errors);
            }
        }
        if updated == 0 && !touched_dirs.is_empty() {
            updated = valid_track_paths.len();
        }
    }

    for dir in touched_dirs {
        let _ = tokio::task::spawn_blocking(move || {
            let _ = std::process::Command::new("python3")
                .args([
                    "-c",
                    "import os, sys\ntry:\n os.utime(sys.argv[1], None)\nexcept OSError:\n pass",
                ])
                .arg(&dir)
                .status();
        })
        .await;
    }

    if updated > 0 {
        state
            .scan_coalescer
            .trigger_immediate_scan(state.http.clone(), creds, true)
            .await;
    }

    Ok(Json(EmbedCoverResponse { updated, errors }))
}

const MUTAGEN_BATCH_EMBED_COVER_SCRIPT: &str = r#"
import base64, json, os, sys, time
from mutagen import File
from mutagen.flac import FLAC, Picture
from mutagen.oggopus import OggOpus
from mutagen.oggvorbis import OggVorbis
from mutagen.mp3 import MP3
from mutagen.id3 import ID3, APIC
from mutagen.mp4 import MP4, MP4Cover
try:
    from mutagen.wave import WAVE
except Exception:
    WAVE = ()
try:
    from mutagen.aiff import AIFF
except Exception:
    AIFF = ()

payload = json.loads(sys.stdin.read())
cover_path = payload["coverPath"]
paths = payload.get("paths") or []

with open(cover_path, "rb") as f:
    cover_bytes = f.read()

if cover_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
    cover_mime = "image/png"
elif len(cover_bytes) >= 12 and cover_bytes[:4] == b"RIFF" and cover_bytes[8:12] == b"WEBP":
    cover_mime = "image/webp"
else:
    cover_mime = "image/jpeg"

updated = 0
errors = []

for path in paths:
    try:
        audio = File(path)
        if audio is None:
            continue
        if isinstance(audio, (OggOpus, OggVorbis, FLAC)):
            pic = Picture()
            pic.type = 3
            pic.mime = cover_mime
            pic.desc = "Cover"
            pic.data = cover_bytes
            if isinstance(audio, FLAC):
                audio.clear_pictures()
                audio.add_picture(pic)
            else:
                audio["metadata_block_picture"] = [base64.b64encode(pic.write()).decode("ascii")]
            audio.save()
        elif isinstance(audio, (MP3, WAVE, AIFF)) or isinstance(getattr(audio, "tags", None), ID3):
            if audio.tags is None:
                audio.add_tags()
            audio.tags.delall("APIC")
            audio.tags.add(APIC(encoding=3, mime=cover_mime, type=3, desc="Cover", data=cover_bytes))
            audio.save()
        elif isinstance(audio, MP4):
            fmt = MP4Cover.FORMAT_PNG if cover_mime == "image/png" else MP4Cover.FORMAT_JPEG
            audio["covr"] = [MP4Cover(cover_bytes, imageformat=fmt)]
            audio.save()
        else:
            continue
        try:
            st = os.stat(path)
            now = time.time()
            new_ts = max(now, st.st_mtime + 2.0)
            os.utime(path, (new_ts, new_ts))
        except OSError:
            pass
        updated += 1
    except Exception as exc:
        errors.append(f"{path}: {exc}")

print(json.dumps({"updated": updated, "errors": errors}))
"#;

const MUTAGEN_REPAIR_EMBEDDED_COVER_SCRIPT: &str = r#"
import base64, json, os, sys
from mutagen import File
from mutagen.flac import FLAC, Picture

COVER_NAMES = {
    "cover.jpg", "cover.jpeg", "cover.png",
    "folder.jpg", "folder.jpeg", "folder.png",
    "front.jpg", "front.jpeg", "front.png",
}
AUDIO_EXTS = (".opus", ".flac", ".ogg")

payload = json.loads(sys.stdin.read())
album_dir = payload["albumDir"]
repair = bool(payload.get("repair", False))

result = {
    "albumDir": album_dir,
    "hasCoverFile": False,
    "needsRepair": False,
    "hasNonFrontPicture": False,
    "repaired": False,
    "extractedCover": None,
    "bytes": 0,
}

if not os.path.isdir(album_dir):
    print(json.dumps(result))
    sys.exit(0)

entries = sorted(os.listdir(album_dir))
lower_entries = {e.lower() for e in entries}
if lower_entries & COVER_NAMES:
    result["hasCoverFile"] = True
    print(json.dumps(result))
    sys.exit(0)

# Never extract a folder-wide cover.jpg into shared/multi-album folders (e.g. _Unmatched, artist folders)
SHARED_FOLDER_NAMES = {
    "_unmatched", "_unofficial", "unmatched", "unofficial",
    "singles", "uploads", "downloads", "unsorted", "misc", "music",
}
base_dir_name = os.path.basename(os.path.normpath(album_dir)).lower()
has_subdirs = any(
    not e.startswith(".") and os.path.isdir(os.path.join(album_dir, e))
    for e in entries
)
if base_dir_name in SHARED_FOLDER_NAMES or has_subdirs:
    print(json.dumps(result))
    sys.exit(0)

audio_files = [e for e in entries if e.lower().endswith(AUDIO_EXTS)]
if len(audio_files) > 1:
    seen_albums = set()
    for af in audio_files[:16]:
        try:
            f = File(os.path.join(album_dir, af), easy=True)
            if f is None:
                continue
            alb = f.get("album")
            alb_name = (alb[0].strip().lower() if alb and alb[0] else "")
            if alb_name:
                seen_albums.add(alb_name)
                if len(seen_albums) > 1:
                    print(json.dumps(result))
                    sys.exit(0)
        except Exception:
            continue

def inspect_file(filepath):
    try:
        audio = File(filepath)
    except Exception:
        return None
    if audio is None:
        return None
    pics = []
    if isinstance(audio, FLAC) and getattr(audio, "pictures", None):
        pics.extend(audio.pictures)
    if getattr(audio, "tags", None):
        for raw in (audio.tags.get("metadata_block_picture") or []):
            try:
                pics.append(Picture(base64.b64decode(raw)))
            except Exception:
                continue
    best = None
    has_non_front = False
    for p in pics:
        data = getattr(p, "data", None)
        if not data or len(data) < 1024:
            continue
        if data.startswith(b"\xff\xd8\xff"):
            ext = "jpg"
        elif data.startswith(b"\x89PNG\r\n\x1a\n"):
            ext = "png"
        else:
            continue
        ptype = getattr(p, "type", None)
        if ptype != 3:
            has_non_front = True
        if ptype == 3:
            return (ext, data, has_non_front)
        if best is None or len(data) > len(best[1]):
            best = (ext, data, has_non_front)
    return best

found = None
for af in audio_files:
    found = inspect_file(os.path.join(album_dir, af))
    if found is not None:
        break

if found is not None:
    ext, data, has_non_front = found
    result["needsRepair"] = True
    result["hasNonFrontPicture"] = has_non_front
    result["bytes"] = len(data)
    if repair:
        dest = os.path.join(album_dir, f"cover.{ext}")
        # Content-only write (no fchmod) so NFSv4 ACLs stay intact; audio files are never touched
        with open(dest, "wb") as f:
            f.write(data)
        try:
            os.utime(album_dir, None)
        except OSError:
            pass
        result["repaired"] = True
        result["extractedCover"] = dest

print(json.dumps(result))
"#;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedCoverRepairResult {
    pub album_dir: String,
    pub has_cover_file: bool,
    pub needs_repair: bool,
    pub has_non_front_picture: bool,
    pub repaired: bool,
    pub extracted_cover: Option<String>,
    pub bytes: usize,
}

/// Inspects an album directory lacking `cover.jpg`/`cover.png`/`folder.jpg`/`front.jpg` for
/// embedded `metadata_block_picture` (including `pic.type != 3`) or FLAC pictures.
/// When `repair` is true, extracts the valid JPEG/PNG image into `cover.jpg`/`cover.png`
/// using a content-only NFSv4-safe write without modifying any audio files.
pub async fn inspect_and_repair_embedded_cover(
    album_dir: &Path,
    repair: bool,
) -> Result<EmbeddedCoverRepairResult, String> {
    use tokio::io::AsyncWriteExt;

    let payload = serde_json::json!({
        "albumDir": album_dir.to_string_lossy(),
        "repair": repair,
    });
    let mut cmd = tokio::process::Command::new("python3");
    cmd.kill_on_drop(true)
        .args(["-c", MUTAGEN_REPAIR_EMBEDDED_COVER_SCRIPT])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn python3 cover inspector: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(payload.to_string().as_bytes())
            .await
            .map_err(|e| format!("Failed writing cover inspector payload: {e}"))?;
    }
    let out = tokio::time::timeout(Duration::from_secs(15), child.wait_with_output())
        .await
        .map_err(|_| "Embedded cover inspector timed out".to_string())?
        .map_err(|e| format!("Failed waiting for cover inspector: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "Embedded cover inspector failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    serde_json::from_slice(&out.stdout)
        .map_err(|e| format!("Invalid JSON from embedded cover inspector: {e}"))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepairEmbeddedCoversRequest {
    pub track_paths: Vec<String>,
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepairEmbeddedCoversResponse {
    pub scanned: usize,
    pub needs_repair: usize,
    pub repaired: usize,
    pub results: Vec<EmbeddedCoverRepairResult>,
    pub errors: Vec<String>,
}

pub async fn repair_embedded_covers(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<RepairEmbeddedCoversRequest>,
) -> Result<Json<RepairEmbeddedCoversResponse>, (StatusCode, String)> {
    let creds = state.auth.verify_mutating_access(&headers).await?;
    let mut seen_dirs: HashSet<PathBuf> = HashSet::new();
    let mut results = Vec::new();
    let mut errors = Vec::new();
    let mut needs_repair = 0usize;
    let mut repaired = 0usize;

    for raw_path in req.track_paths.into_iter().take(MAX_WRITE_TAG_TRACKS) {
        match resolve_safe_music_path(&state.music_dir, &raw_path) {
            Ok(canon) => {
                if let Some(parent) = canon.parent() {
                    let parent_buf = parent.to_path_buf();
                    if !seen_dirs.insert(parent_buf.clone()) {
                        continue;
                    }
                    match inspect_and_repair_embedded_cover(&parent_buf, !req.dry_run).await {
                        Ok(res) => {
                            if res.needs_repair {
                                needs_repair += 1;
                            }
                            if res.repaired {
                                repaired += 1;
                            }
                            results.push(res);
                        }
                        Err(e) => errors.push(format!("{raw_path}: {e}")),
                    }
                }
            }
            Err(e) => errors.push(format!("{raw_path}: {e}")),
        }
    }

    if repaired > 0 {
        state
            .scan_coalescer
            .trigger_immediate_scan(state.http.clone(), creds, false)
            .await;
    }

    Ok(Json(RepairEmbeddedCoversResponse {
        scanned: seen_dirs.len(),
        needs_repair,
        repaired,
        results,
        errors,
    }))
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
    // Serialize heavy ffmpeg ebur128 scans (max 1 at a time) so disk/CPU stay free for streaming
    let _permit = state.loudness_sem.acquire().await.map_err(|_| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            "Loudness scanner busy".into(),
        )
    })?;
    let mut results = Vec::new();

    for (idx, raw_path) in req.track_paths.into_iter().take(20).enumerate() {
        if idx > 0 {
            let (is_listening, is_active) = state.gamifai.activity_throttle_state();
            if is_listening {
                tokio::time::sleep(Duration::from_millis(350)).await;
            } else if is_active {
                tokio::time::sleep(Duration::from_millis(120)).await;
            }
        }
        match resolve_safe_music_path(&state.music_dir, &raw_path) {
            Ok(canon) => {
                let mut cmd = tokio::process::Command::new("ffmpeg");
                cmd.kill_on_drop(true)
                    .args(["-threads", "1", "-nostats"])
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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackLoudnessInput {
    pub track_id: String,
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchTrackLoudnessRequest {
    pub tracks: Vec<TrackLoudnessInput>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackLoudnessItem {
    pub track_id: String,
    pub integrated_lufs: Option<f32>,
    pub loudness_range_lu: Option<f32>,
    pub true_peak_linear: Option<f32>,
    pub cached: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn file_mtime_secs(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// POST /api/v1/library/loudness — batch loudness lookup/measurement (up to 10 tracks).
/// Returns < 2ms SQLite cache hits when `(track_id, file_mtime)` matches; on cache miss
/// runs `ffmpeg -nostats -i <path> -filter_complex ebur128=peak=true -f null -` with 10s timeout.
pub async fn measure_track_loudness(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<BatchTrackLoudnessRequest>,
) -> Result<Json<Vec<TrackLoudnessItem>>, (StatusCode, String)> {
    let _creds = state.auth.verify_navidrome_user(&headers).await?;
    let mut results = Vec::with_capacity(req.tracks.len().min(10));

    for item in req.tracks.into_iter().take(10) {
        let track_id = item.track_id.trim().to_string();
        if track_id.is_empty() || track_id.len() > 256 {
            results.push(TrackLoudnessItem {
                track_id,
                integrated_lufs: None,
                loudness_range_lu: None,
                true_peak_linear: None,
                cached: false,
                error: Some("Invalid trackId".into()),
            });
            continue;
        }

        let resolved = item
            .path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|raw| resolve_safe_music_path(&state.music_dir, raw));

        let mtime = match &resolved {
            Some(Ok(canon)) => Some(file_mtime_secs(canon)),
            _ => None,
        };

        // Fast-path SQLite cache check (< 2 ms, no semaphore acquisition)
        if let Ok(Some(hit)) = state.db.get_track_loudness(&track_id).await {
            let mtime_matches = match mtime {
                Some(cur_mtime) => cur_mtime == 0 || hit.file_mtime == cur_mtime,
                None => true,
            };
            if mtime_matches {
                results.push(TrackLoudnessItem {
                    track_id,
                    integrated_lufs: Some(hit.integrated_lufs),
                    loudness_range_lu: Some(hit.loudness_range_lu),
                    true_peak_linear: Some(hit.true_peak_linear),
                    cached: true,
                    error: None,
                });
                continue;
            }
        }

        let canon = match resolved {
            Some(Ok(path)) => path,
            Some(Err(err)) => {
                results.push(TrackLoudnessItem {
                    track_id,
                    integrated_lufs: None,
                    loudness_range_lu: None,
                    true_peak_linear: None,
                    cached: false,
                    error: Some(err),
                });
                continue;
            }
            None => {
                results.push(TrackLoudnessItem {
                    track_id,
                    integrated_lufs: None,
                    loudness_range_lu: None,
                    true_peak_linear: None,
                    cached: false,
                    error: Some("Track loudness not cached and path omitted".into()),
                });
                continue;
            }
        };

        let _permit = state.loudness_sem.acquire().await.map_err(|_| {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                "Loudness scanner busy".into(),
            )
        })?;

        let mut cmd = tokio::process::Command::new("ffmpeg");
        cmd.kill_on_drop(true)
            .args(["-threads", "1", "-nostats"])
            .arg("-i")
            .arg(&canon)
            .args(["-filter_complex", "ebur128=peak=true", "-f", "null", "-"]);

        match tokio::time::timeout(Duration::from_secs(10), cmd.output()).await {
            Ok(Ok(out)) => {
                let stderr = String::from_utf8_lossy(&out.stderr);
                if let Some(summary) = parse_ebur128_summary(&stderr) {
                    let row = crate::db::TrackLoudnessCacheRow {
                        track_id: track_id.clone(),
                        file_path: item.path.clone().unwrap_or_default(),
                        file_mtime: mtime.unwrap_or(0),
                        integrated_lufs: summary.integrated_lufs,
                        loudness_range_lu: summary.loudness_range_lu,
                        true_peak_linear: summary.true_peak_linear,
                        updated_at: Utc::now().timestamp(),
                    };
                    if let Err(e) = state.db.upsert_track_loudness(row).await {
                        warn!("Failed to cache track loudness for {track_id}: {e}");
                    }
                    results.push(TrackLoudnessItem {
                        track_id,
                        integrated_lufs: Some(summary.integrated_lufs),
                        loudness_range_lu: Some(summary.loudness_range_lu),
                        true_peak_linear: Some(summary.true_peak_linear),
                        cached: false,
                        error: None,
                    });
                } else {
                    results.push(TrackLoudnessItem {
                        track_id,
                        integrated_lufs: None,
                        loudness_range_lu: None,
                        true_peak_linear: None,
                        cached: false,
                        error: Some("Could not parse ebur128 loudness from ffmpeg output".into()),
                    });
                }
            }
            Ok(Err(e)) => {
                warn!("ffmpeg loudness scan failed for {track_id}: {e}");
                results.push(TrackLoudnessItem {
                    track_id,
                    integrated_lufs: None,
                    loudness_range_lu: None,
                    true_peak_linear: None,
                    cached: false,
                    error: Some("ffmpeg unavailable".into()),
                });
            }
            Err(_) => {
                results.push(TrackLoudnessItem {
                    track_id,
                    integrated_lufs: None,
                    loudness_range_lu: None,
                    true_peak_linear: None,
                    cached: false,
                    error: Some("Loudness scan timed out".into()),
                });
            }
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
    #[serde(default)]
    pub replace_aliases: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteTagsRequest {
    pub tracks: Vec<WriteTrackTagsItem>,
    #[serde(default)]
    pub skip_scan: bool,
    #[serde(default)]
    pub dry_run: bool,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub batch_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteTagsResponse {
    pub updated: usize,
    pub skipped: usize,
    pub errors: Vec<String>,
    pub scan_triggered: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub batch_id: Option<String>,
    #[serde(default)]
    pub dry_run: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub diffs: Vec<TagDiffEntry>,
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

    struct PreparedWriteItem {
        canon: PathBuf,
        raw_path: String,
        title: Option<String>,
        artist: Option<String>,
        artists_list: Option<Vec<String>>,
        album: Option<String>,
        album_artist: Option<String>,
        genre: Option<String>,
        mood: Option<String>,
        bpm: Option<u32>,
        year: Option<u32>,
        compilation: Option<bool>,
        clear_album_mbid: bool,
        clear_artist_mbid: bool,
        replace_aliases: Option<Vec<String>>,
    }

    let mut prepared: Vec<PreparedWriteItem> = Vec::new();

    for item in req.tracks.into_iter().take(MAX_WRITE_TAG_TRACKS) {
        let canon = match resolve_safe_music_path(&state.music_dir, &item.path) {
            Ok(p) => p,
            Err(e) => {
                skipped += 1;
                errors.push(format!("{}: {e}", item.path));
                continue;
            }
        };

        fn clean_owned(v: Option<String>) -> Option<String> {
            v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
        }
        let title = clean_owned(item.title);
        let artist = clean_owned(item.artist);
        let album = clean_owned(item.album);
        let album_artist = clean_owned(item.album_artist);
        let genre = clean_owned(item.genre);
        let mood = clean_owned(item.mood);
        let valid_bpm = item.bpm.filter(|&b| (40..=260).contains(&b));
        let valid_year = item.year.filter(|&y| (1900..=2100).contains(&y));
        let clear_album_mbid = item.clear_album_mbid.unwrap_or(false);
        let clear_artist_mbid = item.clear_artist_mbid.unwrap_or(false);

        let cleaned_artists_list: Option<Vec<String>> = item
            .artists_list
            .map(|list| {
                list.into_iter()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty());

        let cleaned_replace_aliases: Option<Vec<String>> = item
            .replace_aliases
            .map(|list| {
                list.into_iter()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty());

        if title.is_none()
            && artist.is_none()
            && cleaned_artists_list.is_none()
            && album.is_none()
            && album_artist.is_none()
            && genre.is_none()
            && mood.is_none()
            && valid_bpm.is_none()
            && valid_year.is_none()
            && item.compilation.is_none()
            && !clear_album_mbid
            && !clear_artist_mbid
        {
            skipped += 1;
            errors.push(format!(
                "{}: no valid tag fields provided to write",
                item.path
            ));
            continue;
        }

        prepared.push(PreparedWriteItem {
            canon,
            raw_path: item.path,
            title,
            artist,
            artists_list: cleaned_artists_list,
            album,
            album_artist,
            genre,
            mood,
            bpm: valid_bpm,
            year: valid_year,
            compilation: item.compilation,
            clear_album_mbid,
            clear_artist_mbid,
            replace_aliases: cleaned_replace_aliases,
        });
    }

    let mut diffs: Vec<TagDiffEntry> = Vec::new();
    let mut batch_id: Option<String> = None;

    if !prepared.is_empty() {
        let canon_paths: Vec<PathBuf> = prepared.iter().map(|p| p.canon.clone()).collect();
        let before_map = crate::metadata::read_custom_tags_batch(&canon_paths)
            .await
            .unwrap_or_default();

        let batch_refs: Vec<(PathBuf, String, crate::metadata::CustomTagPatch<'_>)> = prepared
            .iter()
            .map(|p| {
                (
                    p.canon.clone(),
                    p.raw_path.clone(),
                    crate::metadata::CustomTagPatch {
                        title: p.title.as_deref(),
                        artist: p.artist.as_deref(),
                        artists_list: p.artists_list.as_deref(),
                        album: p.album.as_deref(),
                        album_artist: p.album_artist.as_deref(),
                        genre: p.genre.as_deref(),
                        mood: p.mood.as_deref(),
                        bpm: p.bpm,
                        year: p.year,
                        compilation: p.compilation,
                        clear_album_mbid: p.clear_album_mbid,
                        clear_artist_mbid: p.clear_artist_mbid,
                        replace_aliases: p.replace_aliases.as_deref(),
                    },
                )
            })
            .collect();

        for (canon, raw_path, patch) in &batch_refs {
            let key = canon.to_string_lossy().to_string();
            let before = before_map.get(&key).cloned().unwrap_or_default();
            let after = crate::metadata::apply_patch_to_snapshot(&before, patch);
            diffs.push(TagDiffEntry {
                file_path: raw_path.clone(),
                before,
                after,
            });
        }

        if req.dry_run {
            return Ok(Json(WriteTagsResponse {
                updated: 0,
                skipped,
                errors,
                scan_triggered: false,
                batch_id: None,
                dry_run: true,
                diffs,
            }));
        }

        match crate::metadata::write_custom_tag_patches_batch(&batch_refs).await {
            Ok((batch_updated, batch_errors)) => {
                updated = batch_updated;
                skipped += batch_errors.len();
                let failed_labels: HashSet<&str> = batch_errors
                    .iter()
                    .filter_map(|e| e.split_once(": ").map(|(lbl, _)| lbl))
                    .collect();
                let mut journal_entries = Vec::new();
                for ((canon, raw_path, _), diff) in batch_refs.iter().zip(diffs.iter()) {
                    if failed_labels.contains(raw_path.as_str()) {
                        continue;
                    }
                    journal_entries.push(crate::db::NewTagJournalEntry {
                        file_path: canon.to_string_lossy().to_string(),
                        prev_file_path: None,
                        before_json: serde_json::to_string(&diff.before)
                            .unwrap_or_else(|_| "{}".into()),
                        after_json: serde_json::to_string(&diff.after)
                            .unwrap_or_else(|_| "{}".into()),
                    });
                }
                if !journal_entries.is_empty() {
                    let new_id = resolve_journal_batch_id(req.batch_id.as_deref());
                    let summary = req
                        .summary
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string)
                        .unwrap_or_else(|| {
                            format!("Write tags ({} tracks)", journal_entries.len())
                        });
                    if let Ok(batch) = state
                        .db
                        .insert_tag_journal_batch(&new_id, "write_tags", &summary, journal_entries)
                        .await
                    {
                        batch_id = Some(batch.id);
                    }
                }
                errors.extend(batch_errors);
            }
            Err(e) => {
                skipped += batch_refs.len();
                errors.push(e);
            }
        }
    } else if req.dry_run {
        return Ok(Json(WriteTagsResponse {
            updated: 0,
            skipped,
            errors,
            scan_triggered: false,
            batch_id: None,
            dry_run: true,
            diffs,
        }));
    }

    tracing::info!(
        "write_library_tags: updated={} skipped={} errors={} skip_scan={}",
        updated,
        skipped,
        errors.len(),
        req.skip_scan
    );
    if !errors.is_empty() {
        tracing::warn!(
            "write_library_tags errors (first 3): {:?}",
            errors.iter().take(3).collect::<Vec<_>>()
        );
    }

    let scan_triggered = if updated > 0 && !req.skip_scan {
        state
            .scan_coalescer
            .trigger_immediate_scan(state.http.clone(), creds, false)
            .await
    } else {
        false
    };

    Ok(Json(WriteTagsResponse {
        updated,
        skipped,
        errors,
        scan_triggered,
        batch_id,
        dry_run: false,
        diffs,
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

// ---------------------------------------------------------------------------
// v2.7.1 Upgrade #10: Tag Studio SQLite Undo/Rollback Journal
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagJournalListResponse {
    pub batches: Vec<crate::db::TagJournalBatch>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagJournalRollbackResponse {
    pub batch_id: String,
    pub restored: usize,
    pub moved_back: usize,
    pub errors: Vec<String>,
    pub scan_triggered: bool,
}

/// `GET /api/v1/library/tag-journal` — returns the last 50 Tag Studio mutation batches.
pub async fn list_tag_journal(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<TagJournalListResponse>, (StatusCode, String)> {
    state.auth.verify_mutating_access(&headers).await?;
    let batches = state
        .db
        .list_tag_journal_batches(50)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
    Ok(Json(TagJournalListResponse { batches }))
}

/// NFSv4-safe contents-only copy without `fchmod`/`set_permissions`, verifying byte size.
fn copy_file_contents_only(src: &Path, dst: &Path) -> Result<u64, String> {
    let expected_len = std::fs::metadata(src)
        .map_err(|e| format!("Failed to stat source file: {e}"))?
        .len();
    let copied = match stream_copy_no_fchmod(src, dst) {
        Ok(n) => n,
        Err(e) => {
            let _ = std::fs::remove_file(dst);
            return Err(format!("Failed to copy file contents: {e}"));
        }
    };
    let dst_len = std::fs::metadata(dst).map(|m| m.len()).unwrap_or(0);
    if copied == 0 || dst_len != expected_len {
        let _ = std::fs::remove_file(dst);
        return Err("Rollback copy failed byte-size integrity check".into());
    }
    Ok(copied)
}

/// Moves `src` to `dst` using atomic `rename`, falling back to `copy_file_contents_only` +
/// `remove_file` on cross-mount (`EXDEV`) or NFSv4/SMB ACL (`EPERM`) errors.
fn move_file_nfs_safe(src: &Path, dst: &Path) -> Result<(), String> {
    if std::fs::rename(src, dst).is_ok() {
        return Ok(());
    }
    copy_file_contents_only(src, dst)?;
    if let Err(e) = std::fs::remove_file(src) {
        let _ = std::fs::remove_file(dst);
        return Err(format!("Failed to remove moved file after rollback copy: {e}"));
    }
    Ok(())
}

fn move_file_back_within_music_dir(
    music_dir: &Path,
    current_path: &Path,
    prev_path: &Path,
) -> Result<PathBuf, String> {
    let canonical_root = std::fs::canonicalize(music_dir)
        .map_err(|e| format!("Could not resolve music directory: {e}"))?;
    let canon_cur = std::fs::canonicalize(current_path)
        .map_err(|e| format!("Current file missing for rollback: {e}"))?;
    if !canon_cur.starts_with(&canonical_root) || !canon_cur.is_file() {
        return Err("Current file escaped music directory".into());
    }
    if canon_cur
        .strip_prefix(&canonical_root)
        .ok()
        .and_then(|r| r.components().next())
        .is_some_and(|c| c.as_os_str() == ".gamify_trash")
    {
        return Err("Cannot rollback files inside .gamify_trash".into());
    }

    let prev_str = prev_path.to_string_lossy();
    if prev_str.trim().is_empty() || prev_str.contains('\0') {
        return Err("Invalid previous track path".into());
    }
    if prev_path.components().any(|c| {
        matches!(
            c,
            std::path::Component::ParentDir | std::path::Component::Prefix(_)
        )
    }) {
        return Err("Previous path traversal is not permitted".into());
    }

    let rel_prev: PathBuf = if prev_path.is_absolute() {
        if let Ok(r) = prev_path.strip_prefix(&canonical_root) {
            r.to_path_buf()
        } else if let Ok(r) = prev_path.strip_prefix(music_dir) {
            r.to_path_buf()
        } else if let Ok(r) = prev_path.strip_prefix(Path::new("/music")) {
            r.to_path_buf()
        } else {
            return Err("Previous path escaped music directory".into());
        }
    } else {
        prev_path.to_path_buf()
    };

    if rel_prev.as_os_str().is_empty()
        || rel_prev.components().any(|c| {
            matches!(
                c,
                std::path::Component::ParentDir
                    | std::path::Component::RootDir
                    | std::path::Component::Prefix(_)
            )
        })
    {
        return Err("Previous path traversal is not permitted".into());
    }
    if rel_prev
        .components()
        .next()
        .is_some_and(|c| c.as_os_str() == ".gamify_trash")
    {
        return Err("Previous path inside .gamify_trash is not permitted".into());
    }
    let file_name = rel_prev
        .file_name()
        .ok_or_else(|| "Invalid previous file name".to_string())?;

    // Verify every existing ancestor inside `canonical_root` before creating directories so
    // `create_dir_all` can never follow a symlink outside `MUSIC_DIR`.
    let mut ancestor = canonical_root.clone();
    if let Some(rel_parent) = rel_prev.parent() {
        for comp in rel_parent.components() {
            ancestor.push(comp.as_os_str());
            if std::fs::symlink_metadata(&ancestor).is_ok() {
                let canon_anc = std::fs::canonicalize(&ancestor)
                    .map_err(|_| "Previous path contains broken or invalid symlink".to_string())?;
                if !canon_anc.starts_with(&canonical_root) {
                    return Err("Previous path escaped music directory via symlink".into());
                }
            }
        }
    }

    std::fs::create_dir_all(&ancestor)
        .map_err(|e| format!("Failed to recreate original directory: {e}"))?;
    let canon_parent = std::fs::canonicalize(&ancestor)
        .map_err(|e| format!("Failed to canonicalize destination directory: {e}"))?;
    if !canon_parent.starts_with(&canonical_root) {
        return Err("Previous path escaped music directory".into());
    }

    let target = canon_parent.join(file_name);
    if canon_cur == target {
        return Ok(canon_cur);
    }
    let final_dest = if std::fs::symlink_metadata(&target).is_ok() {
        unique_dest_path(&canon_parent, file_name)
    } else {
        target
    };

    move_file_nfs_safe(&canon_cur, &final_dest)?;

    let cur_lrc = canon_cur.with_extension("lrc");
    if cur_lrc != canon_cur
        && std::fs::symlink_metadata(&cur_lrc)
            .map(|m| m.file_type().is_file())
            .unwrap_or(false)
    {
        let dest_lrc = final_dest.with_extension("lrc");
        if std::fs::symlink_metadata(&dest_lrc).is_err() {
            let _ = move_file_nfs_safe(&cur_lrc, &dest_lrc);
        }
    }

    if let Some(cur_dir) = canon_cur.parent() {
        remove_empty_dirs_within_music_dir(cur_dir, &canonical_root);
        if cur_dir.is_dir() && cur_dir.starts_with(&canonical_root) {
            touch_dir_mtime(cur_dir);
        }
    }
    touch_dir_mtime(&canon_parent);
    if let Some(gp) = canon_parent.parent() {
        if gp != canonical_root && gp.starts_with(&canonical_root) {
            touch_dir_mtime(gp);
        }
    }
    Ok(final_dest)
}

/// `POST /api/v1/library/tag-journal/{batch_id}/rollback` — restores `before_json` tags
/// (including deleting tags that were absent prior to the write) and moves any consolidated
/// files back to `prev_file_path`, then triggers one Navidrome rescan.
pub async fn rollback_tag_journal_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(batch_id): AxumPath<String>,
) -> Result<Json<TagJournalRollbackResponse>, (StatusCode, String)> {
    let creds = state.auth.verify_mutating_access(&headers).await?;
    let Some((batch, entries)) = state
        .db
        .get_tag_journal_batch(&batch_id)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?
    else {
        return Err((StatusCode::NOT_FOUND, "Tag journal batch not found".into()));
    };
    if batch.rolled_back_at.is_some() {
        return Err((
            StatusCode::CONFLICT,
            "Tag journal batch has already been rolled back".into(),
        ));
    }

    let mut errors = Vec::new();
    let mut moved_back = 0usize;
    let mut batch_refs: Vec<(PathBuf, String, crate::metadata::TagSnapshot)> = Vec::new();

    for entry in entries {
        let snap: crate::metadata::TagSnapshot =
            serde_json::from_str(&entry.before_json).unwrap_or_default();
        let cur_path = match resolve_safe_music_path(&state.music_dir, &entry.file_path) {
            Ok(p) => p,
            Err(e) => {
                errors.push(format!("{}: {e}", entry.file_path));
                continue;
            }
        };

        let target_path = if let Some(prev) = entry.prev_file_path.as_deref() {
            let music_dir = state.music_dir.clone();
            let cur_clone = cur_path.clone();
            let prev_buf = PathBuf::from(prev);
            match tokio::task::spawn_blocking(move || {
                move_file_back_within_music_dir(&music_dir, &cur_clone, &prev_buf)
            })
            .await
            {
                Ok(Ok(restored_path)) => {
                    if restored_path != cur_path {
                        moved_back += 1;
                    }
                    restored_path
                }
                Ok(Err(e)) => {
                    errors.push(format!("{}: {e}", entry.file_path));
                    cur_path
                }
                Err(e) => {
                    errors.push(format!("{}: rollback move task failed: {e}", entry.file_path));
                    cur_path
                }
            }
        } else {
            cur_path
        };

        batch_refs.push((target_path, entry.file_path, snap));
    }

    let mut restored = 0usize;
    if !batch_refs.is_empty() {
        match crate::metadata::restore_tag_snapshots_batch(&batch_refs).await {
            Ok((ok_count, batch_errors)) => {
                restored = ok_count;
                errors.extend(batch_errors);
            }
            Err(e) => errors.push(e),
        }

        if restored > 0 {
            let music_dir = state.music_dir.clone();
            let dirs_to_touch: Vec<PathBuf> = batch_refs
                .iter()
                .filter_map(|(p, _, _)| p.parent().map(Path::to_path_buf))
                .collect::<HashSet<_>>()
                .into_iter()
                .collect();
            let _ = tokio::task::spawn_blocking(move || {
                if let Ok(canonical_root) = std::fs::canonicalize(&music_dir) {
                    for dir in dirs_to_touch {
                        if dir.starts_with(&canonical_root) {
                            touch_dir_mtime(&dir);
                        }
                    }
                }
            })
            .await;
        }
    }

    let now_ms = Utc::now().timestamp_millis();
    let _ = state.db.mark_tag_journal_rolled_back(&batch_id, now_ms).await;

    let scan_triggered = if restored > 0 || moved_back > 0 {
        state
            .scan_coalescer
            .trigger_immediate_scan(state.http.clone(), creds, false)
            .await
    } else {
        false
    };

    Ok(Json(TagJournalRollbackResponse {
        batch_id,
        restored,
        moved_back,
        errors,
        scan_triggered,
    }))
}

// ---------------------------------------------------------------------------
// v2.7.1 Upgrade #13: AcoustID Audio Fingerprinting (`fpcalc`)
// ---------------------------------------------------------------------------

const DEFAULT_ACOUSTID_CLIENT_KEY: &str = "8XaBELgH";

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcoustIdLookupRequest {
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub track_id: Option<String>,
    #[serde(default)]
    pub artist: Option<String>,
    #[serde(default)]
    pub album: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub duration_sec: Option<u32>,
    #[serde(default)]
    pub api_key: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct FpcalcOutput {
    pub duration: f64,
    pub fingerprint: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcoustIdCandidate {
    pub score: f64,
    pub recording_id: String,
    pub title: String,
    pub artist: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub year: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_sec: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcoustIdLookupResponse {
    pub acoustid_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_sec: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint_preview: Option<String>,
    pub candidates: Vec<AcoustIdCandidate>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Parses `fpcalc -json <file>` stdout into `(duration, fingerprint)`.
pub fn parse_fpcalc_json(stdout: &str) -> Result<FpcalcOutput, String> {
    let parsed: FpcalcOutput = serde_json::from_str(stdout.trim())
        .map_err(|e| format!("Invalid fpcalc JSON output: {e}"))?;
    if !parsed.duration.is_finite() || parsed.duration <= 0.0 {
        return Err("fpcalc returned non-positive duration".into());
    }
    if parsed.fingerprint.trim().is_empty() {
        return Err("fpcalc returned empty fingerprint".into());
    }
    Ok(parsed)
}

/// Parses an AcoustID `/v2/lookup` JSON payload into ranked recording/release candidates.
pub fn parse_acoustid_response(val: &serde_json::Value) -> Vec<AcoustIdCandidate> {
    let Some(results) = val.get("results").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out: Vec<AcoustIdCandidate> = Vec::new();
    let mut seen_recordings: HashSet<String> = HashSet::new();

    for res in results {
        let score = res.get("score").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let Some(recordings) = res.get("recordings").and_then(|v| v.as_array()) else {
            continue;
        };
        for rec in recordings {
            let Some(rec_id) = rec.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty())
            else {
                continue;
            };
            if !seen_recordings.insert(rec_id.to_string()) {
                continue;
            }
            let title = rec
                .get("title")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Unknown Title")
                .to_string();
            let artist = rec
                .get("artists")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|a| a.get("name").and_then(|n| n.as_str()))
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "Unknown Artist".to_string());
            let duration_sec = rec
                .get("duration")
                .and_then(|v| v.as_f64())
                .map(|d| d.round().max(0.0) as u32);

            let mut album: Option<String> = None;
            let mut release_id: Option<String> = None;
            let mut year: Option<u32> = None;

            if let Some(rgs) = rec.get("releasegroups").and_then(|v| v.as_array()) {
                if let Some(rg) = rgs.first() {
                    album = rg
                        .get("title")
                        .and_then(|v| v.as_str())
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    if let Some(rels) = rg.get("releases").and_then(|v| v.as_array()) {
                        if let Some(rel) = rels.first() {
                            release_id = rel
                                .get("id")
                                .and_then(|v| v.as_str())
                                .map(ToString::to_string);
                            year = rel
                                .get("date")
                                .and_then(|d| d.get("year"))
                                .and_then(|y| y.as_u64())
                                .map(|y| y as u32);
                        }
                    }
                }
            }

            out.push(AcoustIdCandidate {
                score,
                recording_id: rec_id.to_string(),
                title,
                artist,
                album,
                release_id,
                year,
                duration_sec,
            });
        }
    }

    out.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    out
}

fn is_audio_extension(ext: &str) -> bool {
    matches!(
        ext,
        "flac" | "opus" | "mp3" | "m4a" | "mp4" | "aac" | "ogg" | "wav" | "aiff" | "alac" | "wv"
    )
}

fn strip_leading_track_num(stem: &str) -> &str {
    let trimmed = stem.trim();
    let bytes = trimmed.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == 0 || i > 4 {
        return trimmed;
    }
    let rest = trimmed[i..].trim_start();
    if let Some(after_dash) = rest
        .strip_prefix('-')
        .or_else(|| rest.strip_prefix('.'))
        .or_else(|| rest.strip_prefix('_'))
    {
        let cleaned = after_dash.trim_start();
        if !cleaned.is_empty() {
            return cleaned;
        }
    }
    if rest != trimmed && !rest.is_empty() {
        return rest;
    }
    trimmed
}

/// Resolves an audio file inside `music_dir` by trying `resolve_safe_music_path`, suffix subpaths
/// (when container mount prefixes differ between Navidrome and Companion), and bounded
/// filename / artist+album+title matching inside `MUSIC_DIR`, strictly enforcing canonical root
/// containment.
fn resolve_library_audio_file_sync(
    music_dir: &Path,
    raw_path: Option<&str>,
    artist: Option<&str>,
    album: Option<&str>,
    title: Option<&str>,
) -> Result<PathBuf, String> {
    let canonical_root = std::fs::canonicalize(music_dir)
        .map_err(|e| format!("Could not resolve music directory: {e}"))?;

    let mut target_file_name: Option<String> = None;

    if let Some(raw) = raw_path.map(str::trim).filter(|s| !s.is_empty()) {
        match resolve_safe_music_path(music_dir, raw) {
            Ok(canon) => return Ok(canon),
            Err(e)
                if e.contains("traversal")
                    || e.contains("escaped")
                    || e.contains(".gamify_trash")
                    || e.contains("regular audio file")
                    || e.contains("invalid") =>
            {
                return Err(e);
            }
            Err(_) => {}
        }

        // Try trailing subpath suffixes (e.g. `/srv/navidrome/Artist/Album/01.flac` -> `Artist/Album/01.flac`)
        let slash_norm = raw.replace('\\', "/");
        let segs: Vec<&str> = slash_norm
            .split('/')
            .filter(|s| !s.is_empty())
            .collect();
        if let Some(last) = segs.last() {
            target_file_name = Some((*last).to_string());
        }
        for start in 1..segs.len() {
            let suffix = segs[start..].join("/");
            if let Ok(canon) = resolve_safe_music_path(music_dir, &suffix) {
                return Ok(canon);
            }
        }
    }

    let want_title = title
        .map(normalize_title)
        .filter(|s| !s.is_empty());
    let want_artist = artist
        .map(normalize_title)
        .filter(|s| !s.is_empty());
    let want_album = album
        .map(normalize_title)
        .filter(|s| !s.is_empty());

    if target_file_name.is_none() && want_title.is_none() {
        return Err("Provide a valid track path, trackId, or title to locate audio file".into());
    }

    // Bounded walk inside `canonical_root` (max 25,000 entries, never following symlinks outside root)
    let mut stack: Vec<PathBuf> = vec![canonical_root.clone()];
    let mut visited = 0usize;
    let mut best: Option<(i32, PathBuf)> = None;

    while let Some(dir) = stack.pop() {
        if visited >= 25_000 {
            break;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry_res in entries {
            let Ok(entry) = entry_res else {
                continue;
            };
            visited += 1;
            if visited >= 25_000 {
                break;
            }
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            if name_str == ".gamify_trash" || name_str.starts_with('.') {
                continue;
            }
            let path = entry.path();
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_dir() {
                stack.push(path);
                continue;
            }
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_lowercase())
                .unwrap_or_default();
            if !is_audio_extension(&ext) {
                continue;
            }

            let mut score = 0i32;
            if let Some(ref want_fn) = target_file_name {
                if name_str.eq_ignore_ascii_case(want_fn) {
                    score += 100;
                }
            }
            if let Some(ref wt) = want_title {
                if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                    let norm_full = normalize_title(stem);
                    let norm_stripped = normalize_title(strip_leading_track_num(stem));
                    if &norm_stripped == wt || &norm_full == wt {
                        score += 65;
                    } else if !norm_stripped.is_empty()
                        && (norm_stripped.contains(wt.as_str()) || wt.contains(&norm_stripped))
                    {
                        score += 35;
                    }
                }
            }
            if score == 0 {
                continue;
            }

            if let Some(parent_name) = path
                .parent()
                .and_then(|p| p.file_name())
                .and_then(|s| s.to_str())
            {
                let norm_parent = normalize_title(parent_name);
                if let Some(ref wa) = want_album {
                    if !norm_parent.is_empty()
                        && (&norm_parent == wa
                            || norm_parent.contains(wa.as_str())
                            || wa.contains(&norm_parent))
                    {
                        score += 30;
                    }
                }
            }
            if let Some(gp_name) = path
                .parent()
                .and_then(|p| p.parent())
                .and_then(|p| p.file_name())
                .and_then(|s| s.to_str())
            {
                let norm_gp = normalize_title(gp_name);
                if let Some(ref war) = want_artist {
                    if !norm_gp.is_empty()
                        && (&norm_gp == war
                            || norm_gp.contains(war.as_str())
                            || war.contains(&norm_gp))
                    {
                        score += 30;
                    }
                }
            }

            if score >= 60 && best.as_ref().is_none_or(|(b_score, _)| score > *b_score) {
                if let Ok(canon) = std::fs::canonicalize(&path) {
                    if canon.starts_with(&canonical_root)
                        && canon.is_file()
                        && !canon
                            .strip_prefix(&canonical_root)
                            .ok()
                            .and_then(|r| r.components().next())
                            .is_some_and(|c| c.as_os_str() == ".gamify_trash")
                    {
                        best = Some((score, canon));
                    }
                }
            }
        }
    }

    if let Some((_, canon)) = best {
        Ok(canon)
    } else {
        Err(format!(
            "Audio file not found in music_dir for '{}'",
            raw_path
                .or(title)
                .unwrap_or("<unknown>")
        ))
    }
}

async fn resolve_acoustid_audio_file(
    state: &AppState,
    creds: &emify_core::NavidromeCredentials,
    req: &AcoustIdLookupRequest,
) -> Result<(PathBuf, Option<String>), String> {
    let mut nav_path: Option<String> = None;
    let mut artist = req.artist.clone();
    let mut album = req.album.clone();
    let mut title = req.title.clone();

    // Fast path: try `req.path` directly before touching Navidrome HTTP
    if let Some(raw) = req.path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let music_dir = state.music_dir.clone();
        let raw_owned = raw.to_string();
        match tokio::task::spawn_blocking(move || {
            resolve_safe_music_path(&music_dir, &raw_owned)
        })
        .await
        .map_err(|e| format!("Path resolution task failed: {e}"))?
        {
            Ok(canon) => {
                let rel = std::fs::canonicalize(&state.music_dir)
                    .ok()
                    .and_then(|root| canon.strip_prefix(&root).ok().map(|p| p.to_string_lossy().to_string()));
                return Ok((canon, rel));
            }
            Err(e)
                if e.contains("traversal")
                    || e.contains("escaped")
                    || e.contains(".gamify_trash")
                    || e.contains("regular audio file")
                    || e.contains("invalid") =>
            {
                return Err(e);
            }
            Err(_) => {}
        }
    }

    // Secondary resolver: look up Navidrome `getSong(trackId)` raw JSON (including `song.path`) when available
    if let Some(tid) = req
        .track_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128)
    {
        let base_srv = creds.server_url.trim().trim_end_matches('/');
        if !base_srv.is_empty() {
            let nav = emify_core::NavidromeClient::with_client(state.http.clone(), creds.clone());
            let mut params = nav.auth_params();
            params.push(("id", tid.to_string()));
            if let Ok(Ok(resp)) = tokio::time::timeout(
                Duration::from_secs(3),
                state
                    .http
                    .get(format!("{base_srv}/rest/getSong.view"))
                    .query(&params)
                    .send(),
            )
            .await
            {
                if let Ok(json) = resp.json::<serde_json::Value>().await {
                    if let Some(song) = json.get("subsonic-response").and_then(|r| r.get("song")) {
                        nav_path = song
                            .get("path")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string);
                        if title.as_deref().map(str::trim).unwrap_or("").is_empty() {
                            title = song
                                .get("title")
                                .and_then(|v| v.as_str())
                                .map(ToString::to_string);
                        }
                        if artist.as_deref().map(str::trim).unwrap_or("").is_empty() {
                            artist = song
                                .get("artist")
                                .and_then(|v| v.as_str())
                                .map(ToString::to_string);
                        }
                        if album.as_deref().map(str::trim).unwrap_or("").is_empty() {
                            album = song
                                .get("album")
                                .and_then(|v| v.as_str())
                                .map(ToString::to_string);
                        }
                    }
                }
            }
        }
    }

    let music_dir = state.music_dir.clone();
    let candidate_path = nav_path.or_else(|| req.path.clone());
    let canon = tokio::task::spawn_blocking(move || {
        resolve_library_audio_file_sync(
            &music_dir,
            candidate_path.as_deref(),
            artist.as_deref(),
            album.as_deref(),
            title.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("Path resolution task failed: {e}"))??;

    let rel = std::fs::canonicalize(&state.music_dir)
        .ok()
        .and_then(|root| canon.strip_prefix(&root).ok().map(|p| p.to_string_lossy().to_string()));
    Ok((canon, rel))
}

/// `POST /api/v1/library/acoustid-lookup` — runs `fpcalc -json` and queries AcoustID/MusicBrainz
/// under a strict 15s combined timeout with multi-stage `MUSIC_DIR`-jailed path resolution.
/// Gracefully returns `acoustidAvailable: false` when `fpcalc` is not installed.
pub async fn acoustid_lookup(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<AcoustIdLookupRequest>,
) -> Result<Json<AcoustIdLookupResponse>, (StatusCode, String)> {
    let creds = state.auth.verify_mutating_access(&headers).await?;
    let (canon, resolved_path) = resolve_acoustid_audio_file(&state, &creds, &req)
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;

    let total_budget = Duration::from_secs(15);
    let started_at = std::time::Instant::now();

    let mut cmd = tokio::process::Command::new("fpcalc");
    cmd.kill_on_drop(true)
        .arg("-json")
        .arg(&canon)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Json(AcoustIdLookupResponse {
                acoustid_available: false,
                resolved_path,
                duration_sec: None,
                fingerprint_preview: None,
                candidates: Vec::new(),
                message: Some(
                    "fpcalc (libchromaprint-tools) is not installed on the companion server"
                        .to_string(),
                ),
            }));
        }
        Err(e) => {
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to launch fpcalc: {e}"),
            ));
        }
    };

    let output = tokio::time::timeout(total_budget, child.wait_with_output())
        .await
        .map_err(|_| (StatusCode::GATEWAY_TIMEOUT, "fpcalc timed out (15s limit)".to_string()))?
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("fpcalc failed: {e}")))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err((
            StatusCode::BAD_GATEWAY,
            format!("fpcalc exited with error: {}", stderr.trim()),
        ));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let fp = parse_fpcalc_json(&stdout).map_err(|e| (StatusCode::BAD_GATEWAY, e))?;
    let dur_int = fp.duration.round().max(1.0) as u32;
    let preview: String = fp.fingerprint.chars().take(24).collect();

    let api_key = req
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            std::env::var("ACOUSTID_API_KEY")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| DEFAULT_ACOUSTID_CLIENT_KEY.to_string());

    let remaining_budget = total_budget
        .checked_sub(started_at.elapsed())
        .unwrap_or(Duration::from_millis(250))
        .max(Duration::from_millis(250));

    let resp = tokio::time::timeout(
        remaining_budget,
        state
            .http
            .post("https://api.acoustid.org/v2/lookup")
            .header(
                reqwest::header::USER_AGENT,
                "Gamify/2.7.1 (https://music.nodemi.nl)",
            )
            .form(&[
                ("client", api_key.as_str()),
                ("meta", "recordings releasegroups releases compress"),
                ("duration", &dur_int.to_string()),
                ("fingerprint", fp.fingerprint.as_str()),
            ])
            .send(),
    )
    .await;

    match resp {
        Ok(Ok(r)) if r.status().is_success() => {
            let json: serde_json::Value = r.json().await.unwrap_or(serde_json::Value::Null);
            let candidates = parse_acoustid_response(&json);
            let message = if candidates.is_empty() {
                Some("No matching recordings found on AcoustID".to_string())
            } else {
                None
            };
            Ok(Json(AcoustIdLookupResponse {
                acoustid_available: true,
                resolved_path,
                duration_sec: Some(dur_int),
                fingerprint_preview: Some(preview),
                candidates,
                message,
            }))
        }
        Ok(Ok(r)) => Ok(Json(AcoustIdLookupResponse {
            acoustid_available: true,
            resolved_path,
            duration_sec: Some(dur_int),
            fingerprint_preview: Some(preview),
            candidates: Vec::new(),
            message: Some(format!("AcoustID API returned HTTP {}", r.status())),
        })),
        _ => Ok(Json(AcoustIdLookupResponse {
            acoustid_available: true,
            resolved_path,
            duration_sec: Some(dur_int),
            fingerprint_preview: Some(preview),
            candidates: Vec::new(),
            message: Some("AcoustID lookup request failed or timed out".to_string()),
        })),
    }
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

  Loudness range:
    LRA:        11.6 LU
    Threshold: -33.8 LUFS
    LRA low:   -19.2 LUFS
    LRA high:   -7.6 LUFS

  True peak:
    Peak:       -0.2 dBFS
";
        let lufs = parse_ebur128_integrated_lufs(sample).expect("parsed LUFS");
        assert!((lufs - (-13.4)).abs() < 0.01);
        let gain = lufs_to_replaygain_db(lufs);
        assert!((gain - (-4.6)).abs() < 0.01);

        let summary = parse_ebur128_summary(sample).expect("parsed full ebur128 summary");
        assert!((summary.integrated_lufs - (-13.4)).abs() < 0.01);
        assert!((summary.loudness_range_lu - 11.6).abs() < 0.01);
        let expected_peak = 10.0_f32.powf(-0.2 / 20.0);
        assert!((summary.true_peak_linear - expected_peak).abs() < 1e-3);

        // Positive intersample peak (+0.6 dBFS) and missing LRA fallback
        let intersample = "
[Parsed_ebur128_0 @ 0x2] Summary:
  Integrated loudness:
    I:          -7.1 LUFS
  True peak:
    Peak:        0.6 dBFS
";
        let s2 = parse_ebur128_summary(intersample).expect("intersample summary");
        assert!((s2.integrated_lufs - (-7.1)).abs() < 0.01);
        assert_eq!(s2.loudness_range_lu, 0.0);
        assert!((s2.true_peak_linear - 10.0_f32.powf(0.6 / 20.0)).abs() < 1e-3);

        assert!(parse_ebur128_summary("no loudness here").is_none());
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

    #[test]
    fn fpcalc_and_acoustid_response_parsers_extract_ranked_candidates() {
        let fp = parse_fpcalc_json(r#"{"duration": 214.6, "fingerprint": "AQADtMmyJUmSR4k"}"#)
            .expect("valid fpcalc json");
        assert!((fp.duration - 214.6).abs() < 0.01);
        assert_eq!(fp.fingerprint, "AQADtMmyJUmSR4k");

        assert!(parse_fpcalc_json(r#"{"duration": 0, "fingerprint": "abc"}"#).is_err());
        assert!(parse_fpcalc_json(r#"{"duration": 10, "fingerprint": ""}"#).is_err());
        assert!(parse_fpcalc_json("not json").is_err());

        let sample = serde_json::json!({
            "status": "ok",
            "results": [
                {
                    "score": 0.96,
                    "recordings": [
                        {
                            "id": "rec-1",
                            "title": "Digital Love",
                            "duration": 298.4,
                            "artists": [{ "name": "Daft Punk" }],
                            "releasegroups": [
                                {
                                    "title": "Discovery",
                                    "releases": [{ "id": "rel-1", "date": { "year": 2001 } }]
                                }
                            ]
                        }
                    ]
                },
                {
                    "score": 0.72,
                    "recordings": [
                        {
                            "id": "rec-2",
                            "title": "Digital Love (Radio Edit)",
                            "duration": 240.0,
                            "artists": [{ "name": "Daft Punk" }]
                        }
                    ]
                }
            ]
        });
        let cands = parse_acoustid_response(&sample);
        assert_eq!(cands.len(), 2);
        assert_eq!(cands[0].recording_id, "rec-1");
        assert_eq!(cands[0].title, "Digital Love");
        assert_eq!(cands[0].artist, "Daft Punk");
        assert_eq!(cands[0].album.as_deref(), Some("Discovery"));
        assert_eq!(cands[0].year, Some(2001));
        assert_eq!(cands[0].duration_sec, Some(298));
        assert!(cands[0].score > cands[1].score);
    }

    #[tokio::test]
    async fn tag_journal_sqlite_roundtrip_and_file_move_rollback() {
        let tmp = tempfile::TempDir::new().unwrap();
        let db = crate::db::CompanionDb::open(&tmp.path().join("companion.sqlite")).unwrap();
        let music_dir = tmp.path().join("music");
        let orig_dir = music_dir.join("SplitArtist").join("Discovery");
        let merged_dir = music_dir.join("Daft Punk").join("Discovery");
        std::fs::create_dir_all(&orig_dir).unwrap();
        std::fs::create_dir_all(&merged_dir).unwrap();

        let moved_file = merged_dir.join("02 - Aerodynamic.flac");
        let moved_lrc = merged_dir.join("02 - Aerodynamic.lrc");
        let orig_file = orig_dir.join("02 - Aerodynamic.flac");
        std::fs::write(&moved_file, b"audio-bytes").unwrap();
        std::fs::write(&moved_lrc, b"[00:01.00] lyric").unwrap();

        let before = crate::metadata::TagSnapshot {
            title: Some("Aerodynamic".into()),
            album: Some("Discovery (Split)".into()),
            album_artist: Some("SplitArtist".into()),
            ..Default::default()
        };
        let patch = crate::metadata::CustomTagPatch {
            album: Some("Discovery"),
            album_artist: Some("Daft Punk"),
            ..Default::default()
        };
        let after = crate::metadata::apply_patch_to_snapshot(&before, &patch);
        assert_eq!(after.album.as_deref(), Some("Discovery"));
        assert_eq!(after.album_artist.as_deref(), Some("Daft Punk"));
        assert_eq!(after.title.as_deref(), Some("Aerodynamic"));

        let batch = db
            .insert_tag_journal_batch(
                "batch-1",
                "merge_albums",
                "Merge album 'Discovery'",
                vec![crate::db::NewTagJournalEntry {
                    file_path: moved_file.to_string_lossy().to_string(),
                    prev_file_path: Some(orig_file.to_string_lossy().to_string()),
                    before_json: serde_json::to_string(&before).unwrap(),
                    after_json: serde_json::to_string(&after).unwrap(),
                }],
            )
            .await
            .unwrap();
        assert_eq!(batch.track_count, 1);
        assert!(batch.rolled_back_at.is_none());

        let listed = db.list_tag_journal_batches(50).await.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "batch-1");

        let (loaded, entries) = db.get_tag_journal_batch("batch-1").await.unwrap().unwrap();
        assert_eq!(loaded.operation, "merge_albums");
        assert_eq!(entries.len(), 1);

        let restored =
            move_file_back_within_music_dir(&music_dir, &moved_file, &orig_file).unwrap();
        assert_eq!(restored, orig_file);
        assert!(orig_file.exists());
        assert!(orig_file.with_extension("lrc").exists());
        assert!(!moved_file.exists());

        db.mark_tag_journal_rolled_back("batch-1", 123456789)
            .await
            .unwrap();
        let (reloaded, _) = db.get_tag_journal_batch("batch-1").await.unwrap().unwrap();
        assert_eq!(reloaded.rolled_back_at, Some(123456789));
    }

    #[tokio::test]
    async fn chunked_tag_journal_batches_coalesce_into_single_undo_batch() {
        let tmp = tempfile::TempDir::new().unwrap();
        let db = crate::db::CompanionDb::open(&tmp.path().join("companion.sqlite")).unwrap();

        for chunk_idx in 0..4usize {
            let entries: Vec<crate::db::NewTagJournalEntry> = (0..50usize)
                .map(|i| crate::db::NewTagJournalEntry {
                    file_path: format!("/music/Artist/Album/track_{}_{}.flac", chunk_idx, i),
                    prev_file_path: None,
                    before_json: "{}".into(),
                    after_json: "{\"albumArtist\":\"Unified\"}".into(),
                })
                .collect();
            let b = db
                .insert_tag_journal_batch(
                    "wt-unified-200",
                    "write_tags",
                    "Write tags (50 tracks)",
                    entries,
                )
                .await
                .unwrap();
            assert_eq!(b.track_count, (chunk_idx + 1) * 50);
        }

        let batches = db.list_tag_journal_batches(50).await.unwrap();
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].id, "wt-unified-200");
        assert_eq!(batches[0].track_count, 200);
        assert_eq!(batches[0].summary, "Write tags (200 tracks)");

        let (_, all_entries) = db
            .get_tag_journal_batch("wt-unified-200")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(all_entries.len(), 200);

        // Once rolled back, appending more chunks to the same batch_id is rejected
        db.mark_tag_journal_rolled_back("wt-unified-200", 999)
            .await
            .unwrap();
        let append_after_rb = db
            .insert_tag_journal_batch(
                "wt-unified-200",
                "write_tags",
                "Write tags (1 tracks)",
                vec![crate::db::NewTagJournalEntry {
                    file_path: "/music/extra.flac".into(),
                    prev_file_path: None,
                    before_json: "{}".into(),
                    after_json: "{}".into(),
                }],
            )
            .await;
        assert!(append_after_rb.is_err());
    }

    #[test]
    fn rollback_move_blocks_symlink_escape_and_path_traversal() {
        let tmp = tempfile::TempDir::new().unwrap();
        let music_dir = tmp.path().join("music");
        let outside_dir = tmp.path().join("outside");
        let album_dir = music_dir.join("Daft Punk").join("Discovery");
        std::fs::create_dir_all(&album_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        let cur_file = album_dir.join("01 - One More Time.flac");
        std::fs::write(&cur_file, b"flac-audio-data").unwrap();

        // 1. Absolute path outside music_dir rejected
        assert!(move_file_back_within_music_dir(
            &music_dir,
            &cur_file,
            &outside_dir.join("stolen.flac")
        )
        .is_err());

        // 2. Relative ParentDir traversal rejected
        assert!(move_file_back_within_music_dir(
            &music_dir,
            &cur_file,
            Path::new("../outside/stolen.flac")
        )
        .is_err());

        // 3. Symlink inside music_dir pointing outside music_dir MUST NOT be followed
        #[cfg(unix)]
        {
            let evil_link = music_dir.join("evil_artist");
            std::os::unix::fs::symlink(&outside_dir, &evil_link).unwrap();
            let res = move_file_back_within_music_dir(
                &music_dir,
                &cur_file,
                Path::new("evil_artist/SubAlbum/01 - One More Time.flac"),
            );
            assert!(res.is_err(), "symlink escape must be rejected");
            assert!(
                !outside_dir.join("SubAlbum").exists(),
                "create_dir_all must never create directories outside music_dir via symlink"
            );
        }

        // 4. Container `/music/...` prefix maps safely inside `music_dir`
        let restored = move_file_back_within_music_dir(
            &music_dir,
            &cur_file,
            Path::new("/music/Original Artist/Discovery/01 - One More Time.flac"),
        )
        .unwrap();
        assert!(restored.starts_with(std::fs::canonicalize(&music_dir).unwrap()));
        assert!(restored.is_file());
    }

    #[test]
    fn acoustid_library_resolver_handles_relative_mount_suffix_and_metadata_fallback() {
        let tmp = tempfile::TempDir::new().unwrap();
        let music_dir = tmp.path().join("music");
        let outside_file = tmp.path().join("secret.flac");
        std::fs::write(&outside_file, b"outside").unwrap();

        let album_dir = music_dir.join("Daft Punk").join("Discovery");
        std::fs::create_dir_all(&album_dir).unwrap();
        let track_file = album_dir.join("04 - Harder Better Faster Stronger.flac");
        std::fs::write(&track_file, b"flac-data").unwrap();
        let canon_track = std::fs::canonicalize(&track_file).unwrap();

        // 1. Relative path without `/music/` prefix
        let r1 = resolve_library_audio_file_sync(
            &music_dir,
            Some("Daft Punk/Discovery/04 - Harder Better Faster Stronger.flac"),
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(r1, canon_track);

        // 2. Different container mount prefix on a NAS share
        let r2 = resolve_library_audio_file_sync(
            &music_dir,
            Some("/mnt/nas/media_pool/Daft Punk/Discovery/04 - Harder Better Faster Stronger.flac"),
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(r2, canon_track);

        // 3. Browser OpenSubsonic track with NO path at all — resolved by artist + album + title
        let r3 = resolve_library_audio_file_sync(
            &music_dir,
            None,
            Some("Daft Punk"),
            Some("Discovery"),
            Some("Harder, Better, Faster, Stronger"),
        )
        .unwrap();
        assert_eq!(r3, canon_track);

        // 4. Traversal attack MUST fail even when valid metadata is also passed
        assert!(resolve_library_audio_file_sync(
            &music_dir,
            Some("../../secret.flac"),
            Some("Daft Punk"),
            Some("Discovery"),
            Some("Harder, Better, Faster, Stronger"),
        )
        .is_err());

        // 5. Symlink inside music_dir pointing outside music_dir MUST NOT be returned by fallback search
        #[cfg(unix)]
        {
            let esc_dir = music_dir.join("Evil").join("Escape");
            std::fs::create_dir_all(&esc_dir).unwrap();
            std::os::unix::fs::symlink(&outside_file, esc_dir.join("01 - Secret Song.flac"))
                .unwrap();
            assert!(resolve_library_audio_file_sync(
                &music_dir,
                None,
                Some("Evil"),
                Some("Escape"),
                Some("Secret Song"),
            )
            .is_err());
        }
    }

    #[tokio::test]
    async fn detects_and_repairs_embedded_non_front_metadata_block_picture_into_cover_jpg() {
        let dir = tempfile::tempdir().unwrap();
        let album_dir = dir.path().join("Emmanuele Baldini").join("2022 - Pleyel");
        std::fs::create_dir_all(&album_dir).unwrap();
        let opus_path = album_dir.join("01 - Rondo.opus");

        let mk_opus = std::process::Command::new("ffmpeg")
            .args([
                "-y", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", "0.2",
                "-c:a", "libopus", opus_path.to_str().unwrap(),
            ])
            .output()
            .unwrap();
        assert!(mk_opus.status.success(), "ffmpeg opus generation failed");

        // Embed a valid JPEG (> 1024 bytes) with pic.type = 0 (OTHER, i.e. type != 3)
        let mut jpeg_bytes = vec![0xFFu8, 0xD8, 0xFF, 0xE0];
        jpeg_bytes.extend(std::iter::repeat_n(0x5Au8, 2048));
        jpeg_bytes.extend_from_slice(&[0xFF, 0xD9]);
        let src_jpg = dir.path().join("embed.jpg");
        std::fs::write(&src_jpg, &jpeg_bytes).unwrap();

        let seed = std::process::Command::new("python3")
            .args([
                "-c",
                r#"
import base64, sys
from mutagen.oggopus import OggOpus
from mutagen.flac import Picture

audio = OggOpus(sys.argv[1])
with open(sys.argv[2], "rb") as f:
    data = f.read()
pic = Picture()
pic.type = 0  # OTHER (non-COVER_FRONT, ignored by Navidrome/TagLib)
pic.mime = "image/jpeg"
pic.data = data
audio["metadata_block_picture"] = [base64.b64encode(pic.write()).decode("ascii")]
audio.save()
"#,
                opus_path.to_str().unwrap(),
                src_jpg.to_str().unwrap(),
            ])
            .output()
            .unwrap();
        assert!(
            seed.status.success(),
            "mutagen seed failed: {}",
            String::from_utf8_lossy(&seed.stderr)
        );

        let opus_bytes_before = std::fs::read(&opus_path).unwrap();

        // Dry-run detection: recognizes embedded non-front picture with missing cover.jpg
        let dry = inspect_and_repair_embedded_cover(&album_dir, false)
            .await
            .unwrap();
        assert!(!dry.has_cover_file);
        assert!(dry.needs_repair);
        assert!(dry.has_non_front_picture);
        assert!(!dry.repaired);
        assert_eq!(dry.bytes, jpeg_bytes.len());
        assert!(!album_dir.join("cover.jpg").exists());

        // Repair mode: extracts cover.jpg without modifying audio file
        let repaired = inspect_and_repair_embedded_cover(&album_dir, true)
            .await
            .unwrap();
        assert!(repaired.needs_repair);
        assert!(repaired.has_non_front_picture);
        assert!(repaired.repaired);
        let cover_path = album_dir.join("cover.jpg");
        assert!(cover_path.exists());
        assert_eq!(std::fs::read(&cover_path).unwrap(), jpeg_bytes);
        assert_eq!(
            std::fs::read(&opus_path).unwrap(),
            opus_bytes_before,
            "repair must never modify audio files"
        );

        // Re-inspecting after repair sees cover.jpg present and needs_repair == false
        let after = inspect_and_repair_embedded_cover(&album_dir, false)
            .await
            .unwrap();
        assert!(after.has_cover_file);
        assert!(!after.needs_repair);
    }
}
