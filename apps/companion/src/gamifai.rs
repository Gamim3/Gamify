use std::collections::{HashMap, HashSet, VecDeque};
use std::f32::consts::PI;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, Notify};
use tracing::{debug, info, warn};
use uuid::Uuid;

use crate::db::CompanionDb;
use crate::AppState;

pub const GAMIFAI_SCHEMA_VERSION: u32 = 1;
pub const MAX_BATCH_PROFILE_IDS: usize = 500;

const SAMPLE_RATE: u32 = 16_000;
const HEAD_PROBE_SEC: f32 = 24.0;
const MID_PROBE_SEC: f32 = 15.0;
const TAIL_PROBE_SEC: f32 = 28.0;
const SHORT_TRACK_FULL_DECODE_SEC: f32 = 45.0;

const AUDIO_EXTENSIONS: &[&str] = &[
    "flac", "mp3", "opus", "ogg", "m4a", "aac", "wav", "aiff", "aif", "wv", "ape", "alac", "wma",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GamifaiTrackProfile {
    pub schema_version: u32,
    pub track_id: String,
    pub file_path: String,
    pub file_mtime: i64,
    pub file_size: u64,
    pub duration_sec: f32,
    pub bpm: f32,
    pub bpm_source: String,
    pub beat_confidence: f32,
    pub beat_grid_offset_sec: f32,
    pub intro_onset_sec: f32,
    pub intro_phrase_end_sec: f32,
    pub outro_phrase_start_sec: f32,
    #[serde(default)]
    pub outro_ramp_down_sec: Option<f32>,
    pub outro_decay_sec: f32,
    #[serde(default)]
    pub first_vocal_sec: Option<f32>,
    #[serde(default)]
    pub last_vocal_sec: Option<f32>,
    pub intro_energy: f32,
    pub body_energy: f32,
    pub outro_energy: f32,
    pub intro_brightness: f32,
    pub outro_brightness: f32,
    pub cold_open: bool,
    pub abrupt_ending: bool,
    pub source: String,
    pub analyzed_at: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GamifaiProfilesRequest {
    #[serde(default)]
    pub track_ids: Vec<String>,
    #[serde(default)]
    pub tracks: Vec<GamifaiTrackHint>,
    #[serde(default)]
    pub enqueue_missing: bool,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GamifaiTrackHint {
    pub id: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub bpm: Option<f32>,
    #[serde(default)]
    pub duration_secs: Option<f32>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GamifaiProfilesResponse {
    pub profiles: HashMap<String, GamifaiTrackProfile>,
    pub missing_count: usize,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GamifaiStatusResponse {
    pub analyzed_count: usize,
    pub queued_count: usize,
    pub scanning: bool,
    pub sidecar_enabled: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GamifaiScanResponse {
    pub started: bool,
    pub queued_count: usize,
    pub scanning: bool,
}

// -----------------------------------------------------------------------------
// Canonical Music Directory Path Jail & Hidden Sidecar Storage
// -----------------------------------------------------------------------------

/// Safely resolves a track path inside `music_dir`, rejecting `..`, null bytes,
/// drive/UNC prefixes, `.gamify_trash`, `.gamifai`, and symlinks escaping `music_dir`.
pub fn resolve_safe_music_path(music_dir: &Path, raw_rel: &str) -> Result<PathBuf, String> {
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
            if let Ok(rel_canon) = canon.strip_prefix(&root) {
                for comp in rel_canon.components() {
                    let s = comp.as_os_str();
                    if s == ".gamify_trash" || s == ".gamifai" {
                        return Err("Cannot operate on internal hidden directories".into());
                    }
                }
            }
            return Ok(canon);
        }
    }

    Err(format!(
        "Audio file not found in music_dir for path '{}'",
        trimmed
    ))
}

/// Computes the hidden internal sidecar path `<album_dir>/.gamifai/<audio_filename>.gamifai.json`
/// while strictly enforcing that neither `.gamifai` nor the sidecar file escapes `music_dir`.
pub fn sidecar_path_for_audio(music_dir: &Path, canon_audio: &Path) -> Result<PathBuf, String> {
    let root = std::fs::canonicalize(music_dir)
        .map_err(|e| format!("Could not resolve music directory: {e}"))?;
    let canon = std::fs::canonicalize(canon_audio)
        .map_err(|e| format!("Could not resolve audio path: {e}"))?;
    if !canon.starts_with(&root) || !canon.is_file() {
        return Err("Audio path escaped music directory".into());
    }
    let album_dir = canon
        .parent()
        .ok_or_else(|| "Audio file has no parent directory".to_string())?;
    if !album_dir.starts_with(&root) {
        return Err("Album directory escaped music directory".into());
    }
    let audio_filename = canon
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty() && !s.contains('/') && !s.contains('\\'))
        .ok_or_else(|| "Invalid audio filename".to_string())?;

    let sidecar_dir = album_dir.join(".gamifai");
    if let Ok(meta) = std::fs::symlink_metadata(&sidecar_dir) {
        if meta.file_type().is_symlink() {
            return Err("Symlinked .gamifai directory is not permitted".into());
        }
        let canon_dir = std::fs::canonicalize(&sidecar_dir)
            .map_err(|e| format!("Could not resolve .gamifai directory: {e}"))?;
        if !canon_dir.starts_with(&root) {
            return Err(".gamifai directory escaped music directory".into());
        }
    }

    let sidecar_file = sidecar_dir.join(format!("{audio_filename}.gamifai.json"));
    if let Ok(meta) = std::fs::symlink_metadata(&sidecar_file) {
        if meta.file_type().is_symlink() {
            return Err("Symlinked sidecar file is not permitted".into());
        }
    }
    Ok(sidecar_file)
}

pub fn file_mtime_and_size(path: &Path) -> Result<(i64, u64), String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("stat failed: {e}"))?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    Ok((mtime, meta.len()))
}

pub fn relative_music_path(music_dir: &Path, canon_audio: &Path) -> String {
    if let Ok(root) = std::fs::canonicalize(music_dir) {
        if let Ok(rel) = canon_audio.strip_prefix(&root) {
            return rel.to_string_lossy().replace('\\', "/");
        }
    }
    canon_audio.to_string_lossy().replace('\\', "/")
}

/// Loads a sidecar profile if it exists and matches `(schemaVersion, fileMtime, fileSize)`.
pub fn load_valid_sidecar(
    music_dir: &Path,
    canon_audio: &Path,
    file_mtime: i64,
    file_size: u64,
) -> Option<GamifaiTrackProfile> {
    let sidecar_path = sidecar_path_for_audio(music_dir, canon_audio).ok()?;
    let raw = std::fs::read_to_string(&sidecar_path).ok()?;
    let profile: GamifaiTrackProfile = serde_json::from_str(&raw).ok()?;
    if profile.schema_version == GAMIFAI_SCHEMA_VERSION
        && profile.file_mtime == file_mtime
        && profile.file_size == file_size
        && profile.outro_ramp_down_sec.is_some()
    {
        Some(profile)
    } else {
        None
    }
}

/// Atomically writes `<album_dir>/.gamifai/<audio_filename>.gamifai.json`.
/// Never touches the audio file itself.
pub fn write_sidecar_atomic(
    music_dir: &Path,
    canon_audio: &Path,
    profile: &GamifaiTrackProfile,
) -> Result<PathBuf, String> {
    let root = std::fs::canonicalize(music_dir)
        .map_err(|e| format!("Could not resolve music directory: {e}"))?;
    let sidecar_path = sidecar_path_for_audio(music_dir, canon_audio)?;
    let sidecar_dir = sidecar_path
        .parent()
        .ok_or_else(|| "Missing sidecar parent dir".to_string())?;

    std::fs::create_dir_all(sidecar_dir)
        .map_err(|e| format!("Failed to create .gamifai directory: {e}"))?;
    let canon_dir = std::fs::canonicalize(sidecar_dir)
        .map_err(|e| format!("Failed to canonicalize .gamifai directory: {e}"))?;
    if !canon_dir.starts_with(&root) {
        return Err(".gamifai directory escaped music directory".into());
    }

    let serialized = serde_json::to_string_pretty(profile)
        .map_err(|e| format!("Failed to serialize GamifAI profile: {e}"))?;
    let tmp_path = canon_dir.join(format!(".tmp.{}.json", Uuid::new_v4()));
    std::fs::write(&tmp_path, serialized.as_bytes())
        .map_err(|e| format!("Failed to write temporary sidecar: {e}"))?;
    if let Err(e) = std::fs::rename(&tmp_path, &sidecar_path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("Failed to rename sidecar into place: {e}"));
    }
    Ok(sidecar_path)
}

// -----------------------------------------------------------------------------
// Adjacent .lrc Parser
// -----------------------------------------------------------------------------

/// Parses an adjacent `.lrc` file (same stem as audio file) for first and last vocal timestamps.
pub fn parse_adjacent_lrc(music_dir: &Path, canon_audio: &Path, duration_sec: f32) -> Option<(f32, f32)> {
    let root = std::fs::canonicalize(music_dir).ok()?;
    let lrc_path = canon_audio.with_extension("lrc");
    let meta = std::fs::symlink_metadata(&lrc_path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let canon_lrc = std::fs::canonicalize(&lrc_path).ok()?;
    if !canon_lrc.starts_with(&root) {
        return None;
    }
    let content = std::fs::read_to_string(&canon_lrc).ok()?;
    parse_lrc_vocal_bounds(&content, duration_sec)
}

pub fn parse_lrc_vocal_bounds(content: &str, duration_sec: f32) -> Option<(f32, f32)> {
    let mut min_ts: Option<f32> = None;
    let mut max_ts: Option<f32> = None;

    for raw_line in content.lines() {
        let mut line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let mut timestamps = Vec::new();
        while line.starts_with('[') {
            let Some(close_idx) = line.find(']') else {
                break;
            };
            let tag = &line[1..close_idx];
            if let Some(secs) = parse_lrc_timestamp(tag) {
                timestamps.push(secs);
            }
            line = line[close_idx + 1..].trim_start();
        }
        if timestamps.is_empty() {
            continue;
        }
        let lyric_text = line.trim();
        let has_words = lyric_text.chars().any(|c| c.is_alphanumeric());
        if !has_words {
            continue;
        }
        for ts in timestamps {
            if ts >= 0.0 && (duration_sec <= 0.0 || ts <= duration_sec + 1.0) {
                min_ts = Some(match min_ts {
                    Some(cur) => cur.min(ts),
                    None => ts,
                });
                max_ts = Some(match max_ts {
                    Some(cur) => cur.max(ts),
                    None => ts,
                });
            }
        }
    }

    match (min_ts, max_ts) {
        (Some(first), Some(last)) => {
            let first_clamped = first.clamp(0.0, duration_sec.max(0.0));
            let last_est = (last + 2.5).clamp(first_clamped, duration_sec.max(first_clamped));
            Some((round2(first_clamped), round2(last_est)))
        }
        _ => None,
    }
}

fn parse_lrc_timestamp(tag: &str) -> Option<f32> {
    let (min_str, sec_str) = tag.split_once(':')?;
    let mins: f32 = min_str.trim().parse().ok()?;
    let secs: f32 = sec_str.trim().parse().ok()?;
    if mins < 0.0 || secs < 0.0 || secs >= 60.0 {
        return None;
    }
    Some(mins * 60.0 + secs)
}

// -----------------------------------------------------------------------------
// Fast Head + Mid + Tail ffmpeg PCM Probe
// -----------------------------------------------------------------------------

#[derive(Debug, Default)]
struct ProbeMeta {
    duration_sec: Option<f32>,
    tag_bpm: Option<f32>,
}

async fn probe_audio_metadata(canon_audio: &Path) -> Result<ProbeMeta, String> {
    let mut cmd = tokio::process::Command::new("ffprobe");
    cmd.kill_on_drop(true)
        .args([
            "-v",
            "error",
            "-show_entries",
            "format=duration:format_tags=bpm,TBPM,BPM:stream_tags=bpm,TBPM,BPM",
            "-of",
            "json",
        ])
        .arg(canon_audio);

    let output = tokio::time::timeout(Duration::from_secs(6), cmd.output())
        .await
        .map_err(|_| "ffprobe timed out".to_string())?
        .map_err(|e| format!("ffprobe failed to execute: {e}"))?;

    if !output.status.success() {
        return Err(format!(
            "ffprobe exited with {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }

    let val: serde_json::Value = serde_json::from_slice(&output.stdout)
        .map_err(|e| format!("Invalid ffprobe JSON: {e}"))?;

    let duration_sec = val
        .get("format")
        .and_then(|f| f.get("duration"))
        .and_then(|d| {
            d.as_f64()
                .or_else(|| d.as_str().and_then(|s| s.parse::<f64>().ok()))
        })
        .map(|d| d as f32)
        .filter(|d| d.is_finite() && *d > 0.0);

    let extract_bpm = |tags: Option<&serde_json::Value>| -> Option<f32> {
        let obj = tags?.as_object()?;
        for (k, v) in obj {
            if k.eq_ignore_ascii_case("bpm") || k.eq_ignore_ascii_case("tbpm") {
                let parsed = v
                    .as_f64()
                    .or_else(|| v.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
                    .map(|x| x as f32);
                if let Some(b) = parsed {
                    if b.is_finite() && (40.0..=240.0).contains(&b) {
                        return Some(b);
                    }
                }
            }
        }
        None
    };

    let mut tag_bpm = extract_bpm(val.get("format").and_then(|f| f.get("tags")));
    if tag_bpm.is_none() {
        if let Some(streams) = val.get("streams").and_then(|s| s.as_array()) {
            for s in streams {
                if let Some(b) = extract_bpm(s.get("tags")) {
                    tag_bpm = Some(b);
                    break;
                }
            }
        }
    }

    Ok(ProbeMeta {
        duration_sec,
        tag_bpm,
    })
}

async fn decode_pcm_window(
    canon_audio: &Path,
    start_sec: f32,
    duration_sec: Option<f32>,
) -> Result<Vec<(f32, f32)>, String> {
    let mut cmd = tokio::process::Command::new("ffmpeg");
    cmd.kill_on_drop(true)
        .args(["-threads", "1", "-v", "error", "-nostdin"]);
    if start_sec > 0.001 {
        cmd.arg("-ss").arg(format!("{start_sec:.3}"));
    }
    cmd.arg("-i").arg(canon_audio);
    if let Some(dur) = duration_sec {
        cmd.arg("-t").arg(format!("{dur:.3}"));
    }
    cmd.args([
        "-vn",
        "-sn",
        "-dn",
        "-ac",
        "2",
        "-ar",
        &SAMPLE_RATE.to_string(),
        "-f",
        "f32le",
        "pipe:1",
    ]);

    let output = tokio::time::timeout(Duration::from_secs(12), cmd.output())
        .await
        .map_err(|_| "ffmpeg PCM probe timed out".to_string())?
        .map_err(|e| format!("ffmpeg failed to execute: {e}"))?;

    if !output.status.success() {
        return Err(format!(
            "ffmpeg PCM probe exited with {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }

    let bytes = &output.stdout;
    let frame_count = bytes.len() / 8;
    let mut frames = Vec::with_capacity(frame_count);
    for chunk in bytes.chunks_exact(8) {
        let l = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        let r = f32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]);
        frames.push((
            if l.is_finite() { l } else { 0.0 },
            if r.is_finite() { r } else { 0.0 },
        ));
    }
    Ok(frames)
}

// -----------------------------------------------------------------------------
// Pure-Rust DSP Engine
// -----------------------------------------------------------------------------

pub struct PcmWindows {
    pub sample_rate: u32,
    pub duration_sec: f32,
    pub head: Vec<(f32, f32)>,
    pub mid: Vec<(f32, f32)>,
    pub mid_start_sec: f32,
    pub tail: Vec<(f32, f32)>,
    pub tail_start_sec: f32,
}

#[derive(Debug, Clone)]
pub struct DspAnalysis {
    pub bpm: f32,
    pub bpm_source: String,
    pub beat_confidence: f32,
    pub beat_grid_offset_sec: f32,
    pub intro_onset_sec: f32,
    pub intro_phrase_end_sec: f32,
    pub outro_phrase_start_sec: f32,
    pub outro_ramp_down_sec: Option<f32>,
    pub outro_decay_sec: f32,
    pub first_vocal_sec: Option<f32>,
    pub last_vocal_sec: Option<f32>,
    pub intro_energy: f32,
    pub body_energy: f32,
    pub outro_energy: f32,
    pub intro_brightness: f32,
    pub outro_brightness: f32,
    pub cold_open: bool,
    pub abrupt_ending: bool,
}

pub fn analyze_pcm_windows(windows: &PcmWindows, tag_bpm: Option<f32>) -> DspAnalysis {
    let sr = windows.sample_rate as usize;
    let duration = windows.duration_sec.max(0.1);

    // 1. RMS Envelopes (50ms hop, 100ms window)
    let hop = (sr / 20).max(1); // 50ms
    let win = (sr / 10).max(1); // 100ms
    let hop_sec = hop as f32 / sr as f32;

    let head_db = compute_rms_db_frames(&windows.head, win, hop);
    let mid_db = compute_rms_db_frames(&windows.mid, win, hop);
    let tail_db = compute_rms_db_frames(&windows.tail, win, hop);

    let body_ref_db = percentile_db(&mid_db, 0.70)
        .or_else(|| percentile_db(&head_db, 0.70))
        .unwrap_or(-18.0);
    let max_head_db = head_db
        .iter()
        .copied()
        .fold(f32::NEG_INFINITY, f32::max);

    // 2. Energy metrics (0..100) for first 12s, mid body, final 12s
    let twelve_sec_samples = sr * 12;
    let intro_slice = &windows.head[..windows.head.len().min(twelve_sec_samples)];
    let outro_start_idx = windows.tail.len().saturating_sub(twelve_sec_samples);
    let outro_slice = &windows.tail[outro_start_idx..];

    let intro_energy = rms_db_to_energy(compute_mono_rms_db(intro_slice));
    let body_energy = rms_db_to_energy(compute_mono_rms_db(&windows.mid));
    let outro_energy = rms_db_to_energy(compute_mono_rms_db(outro_slice));

    // 3. Spectral Brightness (0..1) at boundaries
    let intro_brightness = compute_spectral_brightness(intro_slice, windows.sample_rate);
    let outro_brightness = compute_spectral_brightness(outro_slice, windows.sample_rate);

    // 4. Intro onset & coldOpen
    let onset_thresh_db = if max_head_db >= -24.0 {
        -24.0
    } else {
        (max_head_db - 12.0).max(-54.0)
    };
    let intro_onset_sec = head_db
        .iter()
        .position(|&db| db >= onset_thresh_db)
        .map(|idx| idx as f32 * hop_sec)
        .unwrap_or(0.0)
        .clamp(0.0, duration);

    let initial_half_sec_frames = (0.5 / hop_sec).ceil() as usize;
    let initial_peak_db = head_db
        .iter()
        .take(initial_half_sec_frames.max(1))
        .copied()
        .fold(f32::NEG_INFINITY, f32::max);
    let cold_open = intro_onset_sec < 0.35
        && (initial_peak_db >= -18.0 || initial_peak_db >= body_ref_db - 10.0);

    // 5. Outro decay & abruptEnding
    let strong_outro_thresh = (-18.0_f32).min(body_ref_db - 10.0).max(-36.0);
    let last_audible_idx = tail_db.iter().rposition(|&db| db >= -42.0);
    let last_strong_idx = tail_db.iter().rposition(|&db| db >= strong_outro_thresh);

    let tail_dur_sec = windows.tail.len() as f32 / sr as f32;
    let audible_end_sec = last_audible_idx
        .map(|i| (windows.tail_start_sec + (i + 1) as f32 * hop_sec).min(duration))
        .unwrap_or(duration);
    let strong_end_sec = last_strong_idx
        .map(|i| (windows.tail_start_sec + (i + 1) as f32 * hop_sec).min(duration))
        .unwrap_or(windows.tail_start_sec);

    let outro_decay_sec = if last_strong_idx.is_some() {
        strong_end_sec.clamp(0.0, duration)
    } else {
        audible_end_sec.clamp(0.0, duration)
    };

    let decay_tail_len = (audible_end_sec - strong_end_sec).max(0.0);
    let dist_from_end = (duration - strong_end_sec).max(0.0);
    let abrupt_ending =
        last_strong_idx.is_some() && decay_tail_len < 0.65 && dist_from_end < 0.85 && tail_dur_sec > 0.5;

    // 5b. Sustained Outro Ramp-Down Knee (where energy starts dying down -4.0 dB below body_ref_db)
    let min_ramp_sec = (duration - 28.0).max(duration * 0.72).max(0.0);
    let outro_ramp_down_sec = if !tail_db.is_empty() && !abrupt_ending {
        // 5-frame (~250ms) moving average smooths single-beat dips
        let mut smooth_db = Vec::with_capacity(tail_db.len());
        for i in 0..tail_db.len() {
            let lo = i.saturating_sub(2);
            let hi = (i + 3).min(tail_db.len());
            let avg = tail_db[lo..hi].iter().copied().sum::<f32>() / (hi - lo) as f32;
            smooth_db.push(avg);
        }
        let drop_thresh = (body_ref_db - 4.0).max(-38.0);
        let rebound_thresh = (body_ref_db - 2.2).max(-34.0);
        let end_idx = last_strong_idx.unwrap_or(smooth_db.len().saturating_sub(1));
        let mut knee_sec: Option<f32> = None;
        for i in 0..=end_idx.min(smooth_db.len().saturating_sub(1)) {
            let t_sec = windows.tail_start_sec + i as f32 * hop_sec;
            if t_sec < min_ramp_sec {
                continue;
            }
            if smooth_db[i] <= drop_thresh {
                // Confirm energy stays below rebound_thresh for at least 1.0s (20 frames) or through end_idx
                let check_end = (i + 20).min(end_idx + 1).min(smooth_db.len());
                if check_end > i && smooth_db[i..check_end].iter().all(|&db| db <= rebound_thresh) {
                    let tail_tail = &smooth_db[i..=end_idx.min(smooth_db.len() - 1)];
                    let rebounds = tail_tail.iter().filter(|&&db| db > rebound_thresh + 0.8).count();
                    if rebounds <= 3 {
                        knee_sec = Some(t_sec.clamp(min_ramp_sec, outro_decay_sec));
                        break;
                    }
                }
            }
        }
        Some(round2(knee_sec.unwrap_or(outro_decay_sec).clamp(min_ramp_sec.min(outro_decay_sec), outro_decay_sec)))
    } else {
        Some(round2(outro_decay_sec))
    };

    // 6. BPM, beatConfidence, beatGridOffsetSec
    let tempo_pcm = if windows.mid.len() >= sr * 4 {
        &windows.mid
    } else if windows.head.len() >= sr * 4 {
        &windows.head
    } else {
        &windows.tail
    };
    let (bpm, bpm_source, beat_confidence) = detect_bpm_and_confidence(tempo_pcm, windows.sample_rate, tag_bpm);
    let phase_pcm = if !windows.head.is_empty() {
        &windows.head
    } else {
        tempo_pcm
    };
    let beat_grid_offset_sec = detect_beat_grid_offset(phase_pcm, windows.sample_rate, bpm);

    // 7. Mid vs Side Vocal Boundary Detection (300 Hz - 3.5 kHz)
    let first_vocal_head = detect_first_vocal(&windows.head, windows.sample_rate, 0.0);
    let first_vocal_sec = first_vocal_head.or_else(|| {
        detect_first_vocal(&windows.mid, windows.sample_rate, windows.mid_start_sec)
    });
    let last_vocal_sec =
        detect_last_vocal(&windows.tail, windows.sample_rate, windows.tail_start_sec)
            .or_else(|| detect_last_vocal(&windows.mid, windows.sample_rate, windows.mid_start_sec));

    // 8. Intro & Outro Phrase Boundaries
    let bar_sec = (60.0 / bpm.max(40.0)) * 4.0;
    let mut intro_phrase_end_sec = {
        // Look for first sustained frame reaching within 4 dB of body_ref_db after intro_onset_sec
        let start_frame = (intro_onset_sec / hop_sec).floor() as usize;
        let target_db = body_ref_db - 4.0;
        let mut found = None;
        for i in start_frame..head_db.len().saturating_sub(4) {
            if head_db[i..i + 4].iter().all(|&db| db >= target_db) {
                found = Some(i as f32 * hop_sec);
                break;
            }
        }
        let raw_end = match (found, first_vocal_sec) {
            (Some(e), Some(v)) if v > intro_onset_sec + 1.0 && v < 22.0 => e.max(v),
            (Some(e), _) => e.max(intro_onset_sec + (bar_sec * 2.0).min(8.0)),
            (None, Some(v)) if v < 22.0 => v,
            (None, _) => intro_onset_sec + (bar_sec * 4.0).min(16.0),
        };
        if beat_confidence >= 0.55 && bar_sec > 0.5 {
            let bars = ((raw_end - beat_grid_offset_sec) / bar_sec).round().max(1.0);
            beat_grid_offset_sec + bars * bar_sec
        } else {
            raw_end
        }
    };
    intro_phrase_end_sec = intro_phrase_end_sec.clamp(intro_onset_sec, (duration * 0.35).min(24.0).max(intro_onset_sec));

    let mut outro_phrase_start_sec = {
        let default_runway = if beat_confidence >= 0.55 {
            (bar_sec * 4.0).clamp(6.0, 18.0)
        } else {
            10.0
        };
        let candidate = (outro_decay_sec - default_runway).max(windows.tail_start_sec);
        let candidate = match last_vocal_sec {
            Some(lv) if lv > windows.tail_start_sec && lv < outro_decay_sec - 1.5 => {
                lv.min(outro_decay_sec)
            }
            _ => candidate,
        };
        if beat_confidence >= 0.55 && bar_sec > 0.5 {
            let bars = ((candidate - beat_grid_offset_sec) / bar_sec).floor().max(0.0);
            beat_grid_offset_sec + bars * bar_sec
        } else {
            candidate
        }
    };
    outro_phrase_start_sec = outro_phrase_start_sec.clamp(
        (duration - 28.0).max(0.0),
        outro_decay_sec,
    );

    DspAnalysis {
        bpm: round2(bpm),
        bpm_source,
        beat_confidence: round3(beat_confidence.clamp(0.0, 1.0)),
        beat_grid_offset_sec: round3(beat_grid_offset_sec),
        intro_onset_sec: round2(intro_onset_sec),
        intro_phrase_end_sec: round2(intro_phrase_end_sec),
        outro_phrase_start_sec: round2(outro_phrase_start_sec),
        outro_ramp_down_sec,
        outro_decay_sec: round2(outro_decay_sec),
        first_vocal_sec: first_vocal_sec.map(|v| round2(v.clamp(0.0, duration))),
        last_vocal_sec: last_vocal_sec.map(|v| round2(v.clamp(0.0, duration))),
        intro_energy: round1(intro_energy),
        body_energy: round1(body_energy),
        outro_energy: round1(outro_energy),
        intro_brightness: round3(intro_brightness.clamp(0.0, 1.0)),
        outro_brightness: round3(outro_brightness.clamp(0.0, 1.0)),
        cold_open,
        abrupt_ending,
    }
}

fn compute_rms_db_frames(samples: &[(f32, f32)], win: usize, hop: usize) -> Vec<f32> {
    if samples.is_empty() {
        return Vec::new();
    }
    let mut frames = Vec::with_capacity(samples.len() / hop + 1);
    let mut pos = 0;
    while pos < samples.len() {
        let end = (pos + win).min(samples.len());
        let slice = &samples[pos..end];
        let mut sum_sq = 0.0_f64;
        for &(l, r) in slice {
            let lf = l as f64;
            let rf = r as f64;
            sum_sq += 0.5 * (lf * lf + rf * rf);
        }
        let rms = (sum_sq / slice.len().max(1) as f64).sqrt() as f32;
        let db = 20.0 * rms.max(1e-7).log10();
        frames.push(db);
        if end == samples.len() {
            break;
        }
        pos += hop;
    }
    frames
}

fn compute_mono_rms_db(samples: &[(f32, f32)]) -> f32 {
    if samples.is_empty() {
        return -96.0;
    }
    let mut sum_sq = 0.0_f64;
    for &(l, r) in samples {
        let lf = l as f64;
        let rf = r as f64;
        sum_sq += 0.5 * (lf * lf + rf * rf);
    }
    let rms = (sum_sq / samples.len() as f64).sqrt() as f32;
    20.0 * rms.max(1e-7).log10()
}

fn rms_db_to_energy(db: f32) -> f32 {
    ((db + 48.0) / 42.0 * 100.0).clamp(0.0, 100.0)
}

fn percentile_db(frames: &[f32], q: f32) -> Option<f32> {
    if frames.is_empty() {
        return None;
    }
    let mut sorted = frames.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let idx = ((sorted.len() - 1) as f32 * q.clamp(0.0, 1.0)).round() as usize;
    sorted.get(idx).copied()
}

/// 1-pole crossover at 1500 Hz measuring high-vs-low energy ratio in [0, 1].
fn compute_spectral_brightness(samples: &[(f32, f32)], sample_rate: u32) -> f32 {
    if samples.is_empty() {
        return 0.5;
    }
    let dt = 1.0 / sample_rate as f32;
    let rc = 1.0 / (2.0 * PI * 1500.0);
    let alpha = dt / (rc + dt);

    let mut lp_l = 0.0_f32;
    let mut lp_r = 0.0_f32;
    let mut low_sq = 0.0_f64;
    let mut high_sq = 0.0_f64;

    for &(l, r) in samples {
        lp_l += alpha * (l - lp_l);
        lp_r += alpha * (r - lp_r);
        let hp_l = l - lp_l;
        let hp_r = r - lp_r;
        low_sq += 0.5 * ((lp_l as f64) * (lp_l as f64) + (lp_r as f64) * (lp_r as f64));
        high_sq += 0.5 * ((hp_l as f64) * (hp_l as f64) + (hp_r as f64) * (hp_r as f64));
    }

    let low_rms = (low_sq / samples.len() as f64).sqrt();
    let high_rms = (high_sq / samples.len() as f64).sqrt();
    let denom = low_rms + high_rms;
    if denom < 1e-8 {
        return 0.0;
    }
    (high_rms / denom) as f32
}

/// Computes onset strength envelope at 100 Hz (10ms hop).
fn compute_onset_envelope(samples: &[(f32, f32)], sample_rate: u32) -> Vec<f32> {
    let hop = (sample_rate as usize / 100).max(1); // 10ms
    let num_frames = samples.len() / hop;
    if num_frames < 8 {
        return Vec::new();
    }

    // 1-pole LP at 250 Hz to separate kick/bass band from mid/high transient band
    let dt = 1.0 / sample_rate as f32;
    let alpha_low = dt / (1.0 / (2.0 * PI * 250.0) + dt);
    let mut lp = 0.0_f32;

    let mut low_e = Vec::with_capacity(num_frames);
    let mut high_e = Vec::with_capacity(num_frames);

    for f in 0..num_frames {
        let slice = &samples[f * hop..(f + 1) * hop];
        let mut l_sq = 0.0_f64;
        let mut h_sq = 0.0_f64;
        for &(l, r) in slice {
            let m = 0.5 * (l + r);
            lp += alpha_low * (m - lp);
            let hp = m - lp;
            l_sq += (lp as f64) * (lp as f64);
            h_sq += (hp as f64) * (hp as f64);
        }
        let l_rms = (l_sq / slice.len() as f64).sqrt() as f32;
        let h_rms = (h_sq / slice.len() as f64).sqrt() as f32;
        low_e.push((1.0 + 120.0 * l_rms).ln());
        high_e.push((1.0 + 120.0 * h_rms).ln());
    }

    let mut raw_onset = vec![0.0_f32; num_frames];
    for i in 1..num_frames {
        let dl = (low_e[i] - low_e[i - 1]).max(0.0);
        let dh = (high_e[i] - high_e[i - 1]).max(0.0);
        raw_onset[i] = dl + 0.8 * dh;
    }

    // Adaptive local mean subtraction (0.5s window = 50 frames)
    let half_w = 25usize;
    let mut onset = vec![0.0_f32; num_frames];
    for i in 0..num_frames {
        let lo = i.saturating_sub(half_w);
        let hi = (i + half_w + 1).min(num_frames);
        let mean: f32 = raw_onset[lo..hi].iter().sum::<f32>() / (hi - lo) as f32;
        onset[i] = (raw_onset[i] - mean * 0.85).max(0.0);
    }
    onset
}

fn normalized_autocorr(onset: &[f32], lag: usize) -> f32 {
    if lag == 0 || lag >= onset.len() {
        return 0.0;
    }
    let n = onset.len() - lag;
    let mut num = 0.0_f64;
    let mut e1 = 0.0_f64;
    let mut e2 = 0.0_f64;
    for i in 0..n {
        let a = onset[i] as f64;
        let b = onset[i + lag] as f64;
        num += a * b;
        e1 += a * a;
        e2 += b * b;
    }
    let denom = (e1 * e2).sqrt();
    if denom < 1e-9 {
        0.0
    } else {
        (num / denom) as f32
    }
}

fn detect_bpm_and_confidence(
    samples: &[(f32, f32)],
    sample_rate: u32,
    tag_bpm: Option<f32>,
) -> (f32, String, f32) {
    let onset = compute_onset_envelope(samples, sample_rate);
    if onset.len() < 250 {
        let fallback_bpm = tag_bpm.unwrap_or(120.0);
        let source = if tag_bpm.is_some() { "tag" } else { "detected" };
        return (fallback_bpm, source.into(), 0.0);
    }

    // Lags at 100 Hz: 32 frames (187.5 BPM) to 100 frames (60 BPM)
    let min_lag = 32usize;
    let max_lag = 100usize.min(onset.len() / 2);
    let mut ac = vec![0.0_f32; max_lag * 2 + 2];
    for lag in (min_lag / 2)..=(max_lag * 2).min(onset.len() - 1) {
        ac[lag] = normalized_autocorr(&onset, lag);
    }

    let mut ac_vals: Vec<f32> = (min_lag..=max_lag).map(|l| ac[l]).collect();
    ac_vals.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let median_ac = ac_vals[ac_vals.len() / 2];

    if let Some(tbpm) = tag_bpm.filter(|b| b.is_finite() && (40.0..=240.0).contains(b)) {
        // Measure beatConfidence around the tag BPM (or its octave harmonics)
        let mut best_r = 0.0_f32;
        for mult in [0.5_f32, 1.0, 2.0] {
            let candidate_bpm = tbpm * mult;
            let lag_f = 6000.0 / candidate_bpm;
            let lag = lag_f.round() as usize;
            if lag >= min_lag && lag <= max_lag {
                for delta in -1isize..=1 {
                    let l = (lag as isize + delta).clamp(min_lag as isize, max_lag as isize) as usize;
                    best_r = best_r.max(ac[l]);
                }
            }
        }
        let conf = compute_beat_confidence(best_r, median_ac);
        return (tbpm, "tag".into(), conf);
    }

    let mut best_lag = 50usize;
    let mut best_score = -1.0_f32;
    let mut scores = vec![0.0_f32; max_lag + 1];

    for lag in min_lag..=max_lag {
        let bpm_est = 6000.0 / lag as f32;
        // Mild Gaussian tempo prior centered at 120 BPM (width 55 BPM) to disambiguate half/double-time
        let prior = (-0.5 * ((bpm_est - 120.0) / 55.0).powi(2)).exp();
        let h2 = if lag * 2 < ac.len() { ac[lag * 2] } else { 0.0 };
        let h_half = ac[lag / 2];
        let combined = ac[lag] + 0.35 * h2 + 0.15 * h_half;
        let score = combined * (0.85 + 0.15 * prior);
        scores[lag] = score;
        if score > best_score {
            best_score = score;
            best_lag = lag;
        }
    }

    // Parabolic interpolation around best_lag on raw ac[]
    let refined_lag = if best_lag > min_lag && best_lag < max_lag {
        let y0 = ac[best_lag - 1];
        let y1 = ac[best_lag];
        let y2 = ac[best_lag + 1];
        let denom = y0 - 2.0 * y1 + y2;
        if denom.abs() > 1e-6 {
            let delta = (0.5 * (y0 - y2) / denom).clamp(-0.5, 0.5);
            best_lag as f32 + delta
        } else {
            best_lag as f32
        }
    } else {
        best_lag as f32
    };

    let detected_bpm = (6000.0 / refined_lag).clamp(60.0, 190.0);
    let peak_r = ac[best_lag];
    let conf = compute_beat_confidence(peak_r, median_ac);

    (detected_bpm, "detected".into(), conf)
}

fn compute_beat_confidence(peak_r: f32, median_ac: f32) -> f32 {
    if peak_r <= 0.05 {
        return 0.0;
    }
    let contrast = ((peak_r - median_ac) / (1.0 - median_ac).max(0.1)).clamp(0.0, 1.0);
    (0.55 * peak_r + 0.45 * contrast).clamp(0.0, 1.0)
}

fn detect_beat_grid_offset(samples: &[(f32, f32)], sample_rate: u32, bpm: f32) -> f32 {
    let onset = compute_onset_envelope(samples, sample_rate);
    if onset.is_empty() || bpm <= 0.0 {
        return 0.0;
    }
    let period_sec = 60.0 / bpm;
    let period_frames = (period_sec * 100.0).round().max(1.0) as usize;
    let mut phase_bins = vec![0.0_f32; period_frames];
    for (idx, &val) in onset.iter().enumerate() {
        phase_bins[idx % period_frames] += val;
    }
    let best_bin = phase_bins
        .iter()
        .enumerate()
        .max_by(|a, b| a.1.partial_cmp(b.1).unwrap_or(std::cmp::Ordering::Equal))
        .map(|(i, _)| i)
        .unwrap_or(0);
    ((best_bin as f32) * 0.01) % period_sec
}

/// Cascaded 1-pole HP (300 Hz) + 1-pole LP (3500 Hz) vocal-band filter state.
struct VocalBandFilter {
    hp_alpha: f32,
    lp_alpha: f32,
    hp_prev_in: f32,
    hp_prev_out: f32,
    lp_state: f32,
}

impl VocalBandFilter {
    fn new(sample_rate: u32) -> Self {
        let dt = 1.0 / sample_rate as f32;
        let rc_hp = 1.0 / (2.0 * PI * 300.0);
        let rc_lp = 1.0 / (2.0 * PI * 3500.0);
        Self {
            hp_alpha: rc_hp / (rc_hp + dt),
            lp_alpha: dt / (rc_lp + dt),
            hp_prev_in: 0.0,
            hp_prev_out: 0.0,
            lp_state: 0.0,
        }
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        let hp = self.hp_alpha * (self.hp_prev_out + x - self.hp_prev_in);
        self.hp_prev_in = x;
        self.hp_prev_out = hp;
        self.lp_state += self.lp_alpha * (hp - self.lp_state);
        self.lp_state
    }
}

/// Computes per-100ms-frame boolean vector indicating strong center-vocal-band presence
/// using Mid `(L+R)/2` vs Side `(L-R)/2` in `300 Hz - 3.5 kHz`.
fn compute_vocal_frames(samples: &[(f32, f32)], sample_rate: u32) -> Vec<bool> {
    let hop = (sample_rate as usize / 10).max(1); // 100ms
    let num_frames = samples.len() / hop;
    if num_frames == 0 {
        return Vec::new();
    }

    let mut mid_flt = VocalBandFilter::new(sample_rate);
    let mut side_flt = VocalBandFilter::new(sample_rate);
    let mut flags = Vec::with_capacity(num_frames);

    for f in 0..num_frames {
        let slice = &samples[f * hop..(f + 1) * hop];
        let mut mid_band_sq = 0.0_f64;
        let mut side_band_sq = 0.0_f64;
        let mut total_sq = 0.0_f64;

        for &(l, r) in slice {
            let mid = 0.5 * (l + r);
            let side = 0.5 * (l - r);
            let mb = mid_flt.process(mid);
            let sb = side_flt.process(side);
            mid_band_sq += (mb as f64) * (mb as f64);
            side_band_sq += (sb as f64) * (sb as f64);
            total_sq += (mid as f64) * (mid as f64) + (side as f64) * (side as f64);
        }

        let n = slice.len() as f64;
        let mid_band_rms = (mid_band_sq / n).sqrt() as f32;
        let side_band_rms = (side_band_sq / n).sqrt() as f32;
        let total_rms = (total_sq / n).sqrt() as f32;

        let mid_db = 20.0 * mid_band_rms.max(1e-7).log10();
        let center_ratio = mid_band_rms / (mid_band_rms + side_band_rms + 1e-9);
        let vocal_band_share = mid_band_rms / (total_rms + 1e-9);

        let is_vocal = mid_db >= -30.0 && center_ratio >= 0.72 && vocal_band_share >= 0.28;
        flags.push(is_vocal);
    }

    flags
}

fn detect_first_vocal(samples: &[(f32, f32)], sample_rate: u32, window_start_sec: f32) -> Option<f32> {
    let flags = compute_vocal_frames(samples, sample_rate);
    let min_run = 3usize; // 300ms sustained center vocal
    let mut run = 0usize;
    for (i, &is_v) in flags.iter().enumerate() {
        if is_v {
            run += 1;
            if run >= min_run {
                let start_idx = i + 1 - min_run;
                return Some(window_start_sec + start_idx as f32 * 0.1);
            }
        } else {
            run = 0;
        }
    }
    None
}

fn detect_last_vocal(samples: &[(f32, f32)], sample_rate: u32, window_start_sec: f32) -> Option<f32> {
    let flags = compute_vocal_frames(samples, sample_rate);
    let min_run = 3usize;
    let mut run = 0usize;
    for i in (0..flags.len()).rev() {
        if flags[i] {
            run += 1;
            if run >= min_run {
                let end_idx = i + min_run;
                return Some(window_start_sec + end_idx as f32 * 0.1);
            }
        } else {
            run = 0;
        }
    }
    None
}

fn round1(v: f32) -> f32 {
    (v * 10.0).round() / 10.0
}

fn round2(v: f32) -> f32 {
    (v * 100.0).round() / 100.0
}

fn round3(v: f32) -> f32 {
    (v * 1000.0).round() / 1000.0
}

// -----------------------------------------------------------------------------
// End-to-End Track Analyzer (Sidecar-Aware, Never Mutates Audio)
// -----------------------------------------------------------------------------

pub async fn analyze_or_hydrate_track(
    music_dir: &Path,
    track_id: &str,
    canon_audio: &Path,
    bpm_hint: Option<f32>,
    duration_hint: Option<f32>,
    sidecar_enabled: bool,
) -> Result<GamifaiTrackProfile, String> {
    let (file_mtime, file_size) = file_mtime_and_size(canon_audio)?;
    let rel_path = relative_music_path(music_dir, canon_audio);

    // 1. Check valid sidecar on disk first (fast hydration without decoding audio)
    if sidecar_enabled {
        if let Some(mut cached) = load_valid_sidecar(music_dir, canon_audio, file_mtime, file_size) {
            let needs_id_update = !track_id.is_empty() && cached.track_id != track_id;
            if needs_id_update {
                cached.track_id = track_id.to_string();
                let _ = write_sidecar_atomic(music_dir, canon_audio, &cached);
            }
            cached.file_path = rel_path;
            return Ok(cached);
        }
    }

    // 2. Probe duration + tag BPM via ffprobe
    let meta = probe_audio_metadata(canon_audio).await.unwrap_or_default();
    let duration_sec = meta
        .duration_sec
        .or_else(|| duration_hint.filter(|d| d.is_finite() && *d > 0.0))
        .ok_or_else(|| "Could not determine audio duration".to_string())?;
    let tag_bpm = meta
        .tag_bpm
        .or_else(|| bpm_hint.filter(|b| b.is_finite() && (40.0..=240.0).contains(b)));

    // 3. Fast Head (24s) + Mid (15s) + Tail (28s) PCM decode
    let windows = if duration_sec <= SHORT_TRACK_FULL_DECODE_SEC {
        let full = decode_pcm_window(canon_audio, 0.0, None).await?;
        let sr = SAMPLE_RATE as usize;
        let head_len = full.len().min((HEAD_PROBE_SEC * sr as f32) as usize);
        let head = full[..head_len].to_vec();

        let mid_start_sec = (duration_sec * 0.5 - MID_PROBE_SEC * 0.5).max(0.0);
        let mid_start_idx = ((mid_start_sec * sr as f32) as usize).min(full.len());
        let mid_end_idx = (mid_start_idx + (MID_PROBE_SEC * sr as f32) as usize).min(full.len());
        let mid = full[mid_start_idx..mid_end_idx].to_vec();

        let tail_start_sec = (duration_sec - TAIL_PROBE_SEC).max(0.0);
        let tail_start_idx = ((tail_start_sec * sr as f32) as usize).min(full.len());
        let tail = full[tail_start_idx..].to_vec();

        let actual_dur = (full.len() as f32 / sr as f32).max(0.1);
        PcmWindows {
            sample_rate: SAMPLE_RATE,
            duration_sec: if (actual_dur - duration_sec).abs() > 0.5 {
                actual_dur
            } else {
                duration_sec
            },
            head,
            mid,
            mid_start_sec,
            tail,
            tail_start_sec,
        }
    } else {
        let mid_start_sec = (duration_sec * 0.5 - MID_PROBE_SEC * 0.5).max(0.0);
        let tail_start_sec = (duration_sec - TAIL_PROBE_SEC).max(0.0);
        let (head, mid, tail) = tokio::try_join!(
            decode_pcm_window(canon_audio, 0.0, Some(HEAD_PROBE_SEC)),
            decode_pcm_window(canon_audio, mid_start_sec, Some(MID_PROBE_SEC)),
            decode_pcm_window(canon_audio, tail_start_sec, Some(TAIL_PROBE_SEC)),
        )?;
        PcmWindows {
            sample_rate: SAMPLE_RATE,
            duration_sec,
            head,
            mid,
            mid_start_sec,
            tail,
            tail_start_sec,
        }
    };

    // 4. Run pure-Rust DSP on blocking threadpool so Tokio worker stays responsive
    let final_dur = windows.duration_sec;
    let dsp = tokio::task::spawn_blocking(move || analyze_pcm_windows(&windows, tag_bpm))
        .await
        .map_err(|e| format!("DSP task join error: {e}"))?;

    // 5. Check adjacent .lrc for higher-precision vocal boundaries
    let lrc_bounds = parse_adjacent_lrc(music_dir, canon_audio, final_dur);
    let (first_vocal_sec, last_vocal_sec, source) = match lrc_bounds {
        Some((first, last)) => (Some(first), Some(last), "pcm+lyrics".to_string()),
        None => (dsp.first_vocal_sec, dsp.last_vocal_sec, "pcm".to_string()),
    };

    let profile = GamifaiTrackProfile {
        schema_version: GAMIFAI_SCHEMA_VERSION,
        track_id: track_id.to_string(),
        file_path: rel_path,
        file_mtime,
        file_size,
        duration_sec: round2(final_dur),
        bpm: dsp.bpm,
        bpm_source: dsp.bpm_source,
        beat_confidence: dsp.beat_confidence,
        beat_grid_offset_sec: dsp.beat_grid_offset_sec,
        intro_onset_sec: dsp.intro_onset_sec,
        intro_phrase_end_sec: dsp.intro_phrase_end_sec,
        outro_phrase_start_sec: dsp.outro_phrase_start_sec,
        outro_ramp_down_sec: dsp.outro_ramp_down_sec,
        outro_decay_sec: dsp.outro_decay_sec,
        first_vocal_sec,
        last_vocal_sec,
        intro_energy: dsp.intro_energy,
        body_energy: dsp.body_energy,
        outro_energy: dsp.outro_energy,
        intro_brightness: dsp.intro_brightness,
        outro_brightness: dsp.outro_brightness,
        cold_open: dsp.cold_open,
        abrupt_ending: dsp.abrupt_ending,
        source,
        analyzed_at: Utc::now().timestamp(),
    };

    if sidecar_enabled {
        if let Err(e) = write_sidecar_atomic(music_dir, canon_audio, &profile) {
            warn!("GamifAI sidecar write skipped for {}: {e}", profile.file_path);
        }
    }

    Ok(profile)
}

// -----------------------------------------------------------------------------
// Throttled Idle Background Worker
// -----------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct GamifaiJob {
    pub track_id: String,
    pub path: String,
    pub bpm_hint: Option<f32>,
    pub duration_hint: Option<f32>,
}

struct WorkerQueues {
    priority: VecDeque<GamifaiJob>,
    background: VecDeque<GamifaiJob>,
    queued_keys: HashSet<String>,
}

#[derive(Clone)]
pub struct GamifaiWorker {
    queues: Arc<Mutex<WorkerQueues>>,
    notify: Arc<Notify>,
    scanning: Arc<AtomicBool>,
    walk_in_progress: Arc<AtomicBool>,
    fast_mode: Arc<AtomicBool>,
    last_user_activity_ms: Arc<AtomicU64>,
    last_listening_ms: Arc<AtomicU64>,
    sidecar_enabled: bool,
    pace_delay: Duration,
}

impl GamifaiWorker {
    pub fn new() -> Self {
        let sidecar_enabled = !matches!(
            std::env::var("EMIFY_GAMIFAI_SIDECAR").ok().as_deref(),
            Some("0") | Some("false") | Some("FALSE")
        );
        let fast_default = matches!(
            std::env::var("EMIFY_GAMIFAI_FAST").ok().as_deref(),
            Some("1") | Some("true") | Some("TRUE")
        );
        let pace_ms = std::env::var("EMIFY_GAMIFAI_PACE_MS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(50)
            .clamp(5, 5_000);

        Self {
            queues: Arc::new(Mutex::new(WorkerQueues {
                priority: VecDeque::new(),
                background: VecDeque::new(),
                queued_keys: HashSet::new(),
            })),
            notify: Arc::new(Notify::new()),
            scanning: Arc::new(AtomicBool::new(false)),
            walk_in_progress: Arc::new(AtomicBool::new(false)),
            fast_mode: Arc::new(AtomicBool::new(fast_default)),
            last_user_activity_ms: Arc::new(AtomicU64::new(0)),
            last_listening_ms: Arc::new(AtomicU64::new(0)),
            sidecar_enabled,
            pace_delay: Duration::from_millis(pace_ms),
        }
    }

    /// Records live user access / playback activity so background scans automatically throttle down.
    pub fn record_user_activity(&self, is_listening: bool) {
        let now_ms = Utc::now().timestamp_millis().max(0) as u64;
        self.last_user_activity_ms.store(now_ms, Ordering::Relaxed);
        if is_listening {
            self.last_listening_ms.store(now_ms, Ordering::Relaxed);
        }
    }

    /// Returns `(is_listening, is_active)` based on recent user requests (30s listening / 20s browsing).
    pub fn activity_throttle_state(&self) -> (bool, bool) {
        let now_ms = Utc::now().timestamp_millis().max(0) as u64;
        let last_listen = self.last_listening_ms.load(Ordering::Relaxed);
        let last_active = self.last_user_activity_ms.load(Ordering::Relaxed);
        let is_listening = last_listen > 0 && now_ms.saturating_sub(last_listen) <= 30_000;
        let is_active = last_active > 0 && now_ms.saturating_sub(last_active) <= 20_000;
        (is_listening, is_active)
    }

    pub fn set_fast_mode(&self, enabled: bool) {
        self.fast_mode.store(enabled, Ordering::Relaxed);
    }

    pub fn is_fast_mode(&self) -> bool {
        self.fast_mode.load(Ordering::Relaxed)
    }

    pub fn sidecar_enabled(&self) -> bool {
        self.sidecar_enabled
    }

    pub fn is_scanning(&self) -> bool {
        self.scanning.load(Ordering::Relaxed) || self.walk_in_progress.load(Ordering::Relaxed)
    }

    pub async fn queued_count(&self) -> usize {
        let q = self.queues.lock().await;
        q.priority.len() + q.background.len()
    }

    /// Enqueues newly requested tracks at the front of the priority queue.
    pub async fn enqueue_priority(&self, jobs: Vec<GamifaiJob>) -> usize {
        let mut added = 0usize;
        {
            let mut q = self.queues.lock().await;
            for job in jobs.into_iter().rev() {
                let key = if !job.track_id.is_empty() {
                    format!("id:{}", job.track_id)
                } else {
                    format!("path:{}", job.path)
                };
                if q.queued_keys.insert(key) {
                    q.priority.push_front(job);
                    added += 1;
                }
            }
        }
        if added > 0 {
            self.notify.notify_one();
        }
        added
    }

    /// Enqueues background sweep tracks at the back of the low-priority queue.
    pub async fn enqueue_background(&self, jobs: Vec<GamifaiJob>) -> usize {
        let mut added = 0usize;
        {
            let mut q = self.queues.lock().await;
            for job in jobs {
                let key = if !job.track_id.is_empty() {
                    format!("id:{}", job.track_id)
                } else {
                    format!("path:{}", job.path)
                };
                if q.queued_keys.insert(key) {
                    q.background.push_back(job);
                    added += 1;
                }
            }
        }
        if added > 0 {
            self.notify.notify_one();
        }
        added
    }

    async fn pop_next(&self) -> Option<GamifaiJob> {
        let mut q = self.queues.lock().await;
        let job = q.priority.pop_front().or_else(|| q.background.pop_front())?;
        let key = if !job.track_id.is_empty() {
            format!("id:{}", job.track_id)
        } else {
            format!("path:{}", job.path)
        };
        q.queued_keys.remove(&key);
        Some(job)
    }

    /// Spawns the single low-priority idle background worker loop.
    pub fn spawn_background_loop(
        &self,
        music_dir: PathBuf,
        db: CompanionDb,
        active_ingest_jobs: Arc<Mutex<HashMap<Uuid, tokio::task::AbortHandle>>>,
    ) {
        let worker = self.clone();
        tokio::spawn(async move {
            loop {
                let (is_listening, is_active) = worker.activity_throttle_state();
                // Automatically drop to 1 worker whenever anyone is accessing or listening to Gamify
                let batch_size = if is_listening || is_active {
                    1
                } else if worker.is_fast_mode() {
                    4
                } else {
                    1
                };
                let mut jobs = Vec::with_capacity(batch_size);
                while jobs.len() < batch_size {
                    if let Some(j) = worker.pop_next().await {
                        jobs.push(j);
                    } else {
                        break;
                    }
                }
                if jobs.is_empty() {
                    worker.scanning.store(false, Ordering::Relaxed);
                    worker.notify.notified().await;
                    continue;
                }

                worker.scanning.store(true, Ordering::Relaxed);

                // Yield cleanly while active direct ingest transcodes are running
                loop {
                    let busy = !active_ingest_jobs.lock().await.is_empty();
                    if !busy {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }

                let futs = jobs.into_iter().map(|job| {
                    let music_dir = music_dir.clone();
                    let db = db.clone();
                    let sidecar_enabled = worker.sidecar_enabled;
                    async move {
                        let canon = match resolve_safe_music_path(&music_dir, &job.path) {
                            Ok(p) => p,
                            Err(e) => {
                                debug!("GamifAI skipping invalid path '{}': {e}", job.path);
                                return;
                            }
                        };

                        // Skip if SQLite already has an up-to-date profile for this track_id + mtime + size
                        if let Ok((mtime, size)) = file_mtime_and_size(&canon) {
                            if let Ok(existing) =
                                db.get_gamifai_profiles_batch(std::slice::from_ref(&job.track_id)).await
                            {
                                if let Some(hit) = existing.get(&job.track_id) {
                                    if hit.schema_version == GAMIFAI_SCHEMA_VERSION
                                        && hit.file_mtime == mtime
                                        && hit.file_size == size
                                        && hit.outro_ramp_down_sec.is_some()
                                    {
                                        return;
                                    }
                                }
                            }
                        }

                        match analyze_or_hydrate_track(
                            &music_dir,
                            &job.track_id,
                            &canon,
                            job.bpm_hint,
                            job.duration_hint,
                            sidecar_enabled,
                        )
                        .await
                        {
                            Ok(profile) => {
                                if let Err(e) = db.upsert_gamifai_profile(profile).await {
                                    warn!("GamifAI DB upsert failed for {}: {e}", job.track_id);
                                }
                            }
                            Err(e) => {
                                debug!("GamifAI analysis failed for '{}': {e}", job.path);
                            }
                        }
                    }
                });

                futures_util::future::join_all(futs).await;

                let (post_listening, post_active) = worker.activity_throttle_state();
                let delay = if post_listening {
                    Duration::from_millis(1200)
                } else if post_active {
                    Duration::from_millis(450)
                } else if worker.is_fast_mode() {
                    Duration::from_millis(10)
                } else {
                    worker.pace_delay
                };
                tokio::time::sleep(delay).await;
            }
        });
    }

    /// Triggers an asynchronous background sweep of `music_dir`.
    pub fn trigger_library_sweep(&self, music_dir: PathBuf, db: CompanionDb) -> bool {
        if self
            .walk_in_progress
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return false;
        }
        let worker = self.clone();
        tokio::spawn(async move {
            let found = tokio::task::spawn_blocking(move || collect_music_files(&music_dir))
                .await
                .unwrap_or_default();
            let mut jobs = Vec::new();
            for (rel_path, mtime, size) in found {
                if let Ok(Some(hit)) = db.get_gamifai_profile_by_path(&rel_path).await {
                    if hit.schema_version == GAMIFAI_SCHEMA_VERSION
                        && hit.file_mtime == mtime
                        && hit.file_size == size
                    {
                        continue;
                    }
                }
                let synthetic_id = format!("path:{rel_path}");
                jobs.push(GamifaiJob {
                    track_id: synthetic_id,
                    path: rel_path,
                    bpm_hint: None,
                    duration_hint: None,
                });
            }
            let added = worker.enqueue_background(jobs).await;
            info!("GamifAI library sweep queued {added} unindexed track(s)");
            worker.walk_in_progress.store(false, Ordering::SeqCst);
        });
        true
    }
}

impl Default for GamifaiWorker {
    fn default() -> Self {
        Self::new()
    }
}

fn collect_music_files(music_dir: &Path) -> Vec<(String, i64, u64)> {
    let Ok(root) = std::fs::canonicalize(music_dir) else {
        return Vec::new();
    };
    let mut stack = vec![root.clone()];
    let mut out = Vec::new();

    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            // Never follow symlinks during sweep (prevents escaping music_dir or loops)
            if meta.file_type().is_symlink() {
                continue;
            }
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if name_str.starts_with('.') {
                continue;
            }
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file() {
                let ext = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|s| s.to_ascii_lowercase())
                    .unwrap_or_default();
                if AUDIO_EXTENSIONS.contains(&ext.as_str()) {
                    if let Ok(rel) = path.strip_prefix(&root) {
                        let mtime = meta
                            .modified()
                            .ok()
                            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                            .map(|d| d.as_secs() as i64)
                            .unwrap_or(0);
                        out.push((rel.to_string_lossy().replace('\\', "/"), mtime, meta.len()));
                    }
                }
            }
        }
    }
    out
}

// -----------------------------------------------------------------------------
// Authenticated HTTP Endpoints
// -----------------------------------------------------------------------------

/// POST /api/v1/gamifai/profiles
/// Batch lookup of up to 500 GamifAI track profiles from SQLite (< 2ms), optionally
/// priority-enqueueing missing tracks for background analysis / sidecar hydration.
pub async fn post_gamifai_profiles(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<GamifaiProfilesRequest>,
) -> Result<Json<GamifaiProfilesResponse>, (StatusCode, String)> {
    let _creds = state.auth.verify_navidrome_user(&headers).await?;

    let mut ordered_ids: Vec<String> = Vec::with_capacity(
        (req.track_ids.len() + req.tracks.len()).min(MAX_BATCH_PROFILE_IDS),
    );
    let mut seen = HashSet::new();
    let mut hints_by_id: HashMap<String, GamifaiTrackHint> = HashMap::new();

    for raw in req.track_ids {
        let id = raw.trim().to_string();
        if !id.is_empty() && id.len() <= 256 && seen.insert(id.clone()) {
            ordered_ids.push(id);
            if ordered_ids.len() >= MAX_BATCH_PROFILE_IDS {
                break;
            }
        }
    }

    for hint in req.tracks {
        let id = hint.id.trim().to_string();
        if id.is_empty() || id.len() > 256 {
            continue;
        }
        if seen.insert(id.clone()) && ordered_ids.len() < MAX_BATCH_PROFILE_IDS {
            ordered_ids.push(id.clone());
        }
        hints_by_id.insert(id, hint);
    }

    let profiles = state
        .db
        .get_gamifai_profiles_batch(&ordered_ids)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("DB error: {e}")))?;

    let mut missing_count = 0usize;
    let mut to_enqueue = Vec::new();
    let mut to_lazy_upgrade = Vec::new();
    for id in &ordered_ids {
        if let Some(hit) = profiles.get(id) {
            if req.enqueue_missing && hit.outro_ramp_down_sec.is_none() {
                if let Some(hint) = hints_by_id.get(id) {
                    if let Some(path) = hint.path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                        to_lazy_upgrade.push(GamifaiJob {
                            track_id: id.clone(),
                            path: path.to_string(),
                            bpm_hint: hint.bpm,
                            duration_hint: hint.duration_secs,
                        });
                    }
                }
            }
        } else {
            missing_count += 1;
            if req.enqueue_missing {
                if let Some(hint) = hints_by_id.get(id) {
                    if let Some(path) = hint.path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                        to_enqueue.push(GamifaiJob {
                            track_id: id.clone(),
                            path: path.to_string(),
                            bpm_hint: hint.bpm,
                            duration_hint: hint.duration_secs,
                        });
                    }
                }
            }
        }
    }

    if !to_enqueue.is_empty() {
        state.gamifai.enqueue_priority(to_enqueue).await;
    }
    if !to_lazy_upgrade.is_empty() {
        state.gamifai.enqueue_background(to_lazy_upgrade).await;
    }

    Ok(Json(GamifaiProfilesResponse {
        profiles,
        missing_count,
    }))
}

/// GET /api/v1/gamifai/status
pub async fn get_gamifai_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<GamifaiStatusResponse>, (StatusCode, String)> {
    let _creds = state.auth.verify_navidrome_user(&headers).await?;
    let analyzed_count = state
        .db
        .get_gamifai_counts()
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("DB error: {e}")))?;
    let queued_count = state.gamifai.queued_count().await;
    Ok(Json(GamifaiStatusResponse {
        analyzed_count,
        queued_count,
        scanning: state.gamifai.is_scanning(),
        sidecar_enabled: state.gamifai.sidecar_enabled(),
    }))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GamifaiScanRequest {
    #[serde(default)]
    pub fast: Option<bool>,
}

/// POST /api/v1/gamifai/scan
pub async fn post_gamifai_scan(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Option<Json<GamifaiScanRequest>>,
) -> Result<Json<GamifaiScanResponse>, (StatusCode, String)> {
    let _creds = state.auth.verify_mutating_access(&headers).await?;
    if let Some(Json(req)) = payload {
        if let Some(fast) = req.fast {
            state.gamifai.set_fast_mode(fast);
        }
    }
    let started = state
        .gamifai
        .trigger_library_sweep(state.music_dir.clone(), state.db.clone());
    let queued_count = state.gamifai.queued_count().await;
    Ok(Json(GamifaiScanResponse {
        started,
        queued_count,
        scanning: state.gamifai.is_scanning() || started,
    }))
}

// -----------------------------------------------------------------------------
// Unit & Integration Tests
// -----------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    /// Writes a 16-bit stereo PCM WAV file at `sample_rate` Hz.
    fn write_stereo_wav(path: &Path, sample_rate: u32, frames: &[(f32, f32)]) {
        let num_channels: u16 = 2;
        let bits_per_sample: u16 = 16;
        let byte_rate = sample_rate * u32::from(num_channels) * u32::from(bits_per_sample / 8);
        let block_align = num_channels * (bits_per_sample / 8);
        let data_size = (frames.len() * 4) as u32;
        let chunk_size = 36 + data_size;

        let mut f = std::fs::File::create(path).unwrap();
        f.write_all(b"RIFF").unwrap();
        f.write_all(&chunk_size.to_le_bytes()).unwrap();
        f.write_all(b"WAVE").unwrap();
        f.write_all(b"fmt ").unwrap();
        f.write_all(&16u32.to_le_bytes()).unwrap();
        f.write_all(&1u16.to_le_bytes()).unwrap(); // PCM
        f.write_all(&num_channels.to_le_bytes()).unwrap();
        f.write_all(&sample_rate.to_le_bytes()).unwrap();
        f.write_all(&byte_rate.to_le_bytes()).unwrap();
        f.write_all(&block_align.to_le_bytes()).unwrap();
        f.write_all(&bits_per_sample.to_le_bytes()).unwrap();
        f.write_all(b"data").unwrap();
        f.write_all(&data_size.to_le_bytes()).unwrap();
        for &(l, r) in frames {
            let ls = (l.clamp(-1.0, 1.0) * 32767.0) as i16;
            let rs = (r.clamp(-1.0, 1.0) * 32767.0) as i16;
            f.write_all(&ls.to_le_bytes()).unwrap();
            f.write_all(&rs.to_le_bytes()).unwrap();
        }
    }

    #[test]
    fn path_jail_rejects_traversal_and_symlink_escapes() {
        let tmp = tempfile::TempDir::new().unwrap();
        let music_dir = tmp.path().join("music");
        let album_dir = music_dir.join("Artist").join("Album");
        std::fs::create_dir_all(&album_dir).unwrap();
        let outside = tmp.path().join("secret.wav");
        std::fs::write(&outside, b"secret").unwrap();

        let track = album_dir.join("01 - Track.wav");
        std::fs::write(&track, b"audio").unwrap();
        let canon_track = std::fs::canonicalize(&track).unwrap();

        assert_eq!(
            resolve_safe_music_path(&music_dir, "Artist/Album/01 - Track.wav").unwrap(),
            canon_track
        );
        assert_eq!(
            resolve_safe_music_path(&music_dir, "/music/Artist/Album/01 - Track.wav").unwrap(),
            canon_track
        );

        // Traversal & invalid paths rejected
        assert!(resolve_safe_music_path(&music_dir, "../secret.wav").is_err());
        assert!(resolve_safe_music_path(&music_dir, "Artist/../../secret.wav").is_err());
        assert!(resolve_safe_music_path(&music_dir, "bad\0path.wav").is_err());
        assert!(resolve_safe_music_path(&music_dir, "C:\\secret.wav").is_err());

        // Symlink escaping music_dir rejected
        #[cfg(unix)]
        {
            let link = album_dir.join("escape.wav");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            assert!(resolve_safe_music_path(&music_dir, "Artist/Album/escape.wav").is_err());

            // Symlinked .gamifai dir pointing outside music_dir rejected
            let evil_dir = tmp.path().join("evil_sidecars");
            std::fs::create_dir_all(&evil_dir).unwrap();
            let sidecar_link = album_dir.join(".gamifai");
            std::os::unix::fs::symlink(&evil_dir, &sidecar_link).unwrap();
            assert!(sidecar_path_for_audio(&music_dir, &canon_track).is_err());
        }
    }

    #[tokio::test]
    async fn sidecar_creation_invalidation_and_sqlite_batch_roundtrip() {
        let tmp = tempfile::TempDir::new().unwrap();
        let music_dir = tmp.path().join("music");
        let album_dir = music_dir.join("Daft Punk").join("Discovery");
        std::fs::create_dir_all(&album_dir).unwrap();

        let wav_path = album_dir.join("01 - Test.wav");
        let sr = 16_000u32;
        let frames: Vec<(f32, f32)> = (0..(sr * 6))
            .map(|i| {
                let t = i as f32 / sr as f32;
                let s = 0.5 * (2.0 * PI * 440.0 * t).sin();
                (s, s)
            })
            .collect();
        write_stereo_wav(&wav_path, sr, &frames);
        let bytes_before = std::fs::read(&wav_path).unwrap();
        let (mtime_before, size_before) = file_mtime_and_size(&wav_path).unwrap();

        let canon = resolve_safe_music_path(&music_dir, "Daft Punk/Discovery/01 - Test.wav").unwrap();
        let profile = analyze_or_hydrate_track(&music_dir, "trk-101", &canon, None, None, true)
            .await
            .unwrap();

        // Audio file bytes & mtime must NEVER be mutated
        assert_eq!(std::fs::read(&wav_path).unwrap(), bytes_before);
        let (mtime_after, size_after) = file_mtime_and_size(&wav_path).unwrap();
        assert_eq!(mtime_before, mtime_after);
        assert_eq!(size_before, size_after);

        // Hidden sidecar exists at <album_dir>/.gamifai/<audio_filename>.gamifai.json
        let sidecar = album_dir.join(".gamifai").join("01 - Test.wav.gamifai.json");
        assert!(sidecar.is_file(), "sidecar should be written");
        assert_eq!(profile.schema_version, GAMIFAI_SCHEMA_VERSION);
        assert_eq!(profile.track_id, "trk-101");

        // Hydrating from sidecar returns the cached profile without re-analyzing
        let hydrated = load_valid_sidecar(&music_dir, &canon, mtime_before, size_before)
            .expect("valid sidecar should hydrate");
        assert_eq!(hydrated.track_id, "trk-101");
        assert_eq!(hydrated.bpm, profile.bpm);

        // Invalidation when mtime or size changes
        assert!(load_valid_sidecar(&music_dir, &canon, mtime_before + 10, size_before).is_none());
        assert!(load_valid_sidecar(&music_dir, &canon, mtime_before, size_before + 1).is_none());

        // Invalidation when schemaVersion changes
        let mut stale = profile.clone();
        stale.schema_version = 99;
        std::fs::write(&sidecar, serde_json::to_string(&stale).unwrap()).unwrap();
        assert!(load_valid_sidecar(&music_dir, &canon, mtime_before, size_before).is_none());

        // SQLite batch round-trip
        let db = CompanionDb::open(&tmp.path().join("companion.sqlite")).unwrap();
        assert_eq!(db.get_gamifai_counts().await.unwrap(), 0);
        db.upsert_gamifai_profile(profile.clone()).await.unwrap();
        assert_eq!(db.get_gamifai_counts().await.unwrap(), 1);

        let batch = db
            .get_gamifai_profiles_batch(&["trk-101".into(), "trk-missing".into()])
            .await
            .unwrap();
        assert_eq!(batch.len(), 1);
        assert_eq!(batch.get("trk-101").unwrap(), &profile);
    }

    #[tokio::test]
    async fn synthetic_wav_dsp_detects_non_120_bpm_boundaries_energy_and_vocals() {
        let tmp = tempfile::TempDir::new().unwrap();
        let music_dir = tmp.path().join("music");
        let album_dir = music_dir.join("Synth").join("Tests");
        std::fs::create_dir_all(&album_dir).unwrap();

        let sr = 16_000u32;

        // 1. Non-120 BPM (136 BPM) percussive pulse + coldOpen + abruptEnding
        let bpm_target = 136.0_f32;
        let beat_period = 60.0 / bpm_target;
        let dur_sec = 16.0_f32;
        let total_samples = (sr as f32 * dur_sec) as usize;
        let mut beat_frames = Vec::with_capacity(total_samples);
        for i in 0..total_samples {
            let t = i as f32 / sr as f32;
            let phase = t % beat_period;
            // Sharp punchy kick/click transient every beat
            let env = (-phase * 42.0).exp();
            let kick = (2.0 * PI * 90.0 * phase).sin() * env * 0.85;
            let click = (2.0 * PI * 2200.0 * phase).sin() * (-phase * 110.0).exp() * 0.35;
            let s = (kick + click).clamp(-0.98, 0.98);
            beat_frames.push((s, s));
        }
        let beat_wav = album_dir.join("01 - 136bpm_cold_abrupt.wav");
        write_stereo_wav(&beat_wav, sr, &beat_frames);

        let p_beat = analyze_or_hydrate_track(&music_dir, "t-136", &beat_wav, None, None, false)
            .await
            .unwrap();
        assert_eq!(p_beat.bpm_source, "detected");
        assert!(
            (p_beat.bpm - bpm_target).abs() <= 3.0,
            "expected BPM near {bpm_target}, got {}",
            p_beat.bpm
        );
        assert!(
            p_beat.beat_confidence >= 0.60,
            "expected high beatConfidence for steady 136 BPM pulse, got {}",
            p_beat.beat_confidence
        );
        assert!(p_beat.cold_open, "expected coldOpen=true for immediate 0:00 attack");
        assert!(p_beat.abrupt_ending, "expected abruptEnding=true for hard cut");

        // 2. Quiet intro -> loud outro + gradual decay (NOT coldOpen, NOT abruptEnding)
        let dur2 = 24.0_f32;
        let n2 = (sr as f32 * dur2) as usize;
        let mut energy_frames = Vec::with_capacity(n2);
        for i in 0..n2 {
            let t = i as f32 / sr as f32;
            let amp = if t < 2.0 {
                0.0 // 2s silence -> not coldOpen
            } else if t < 12.0 {
                0.08 // quiet intro
            } else if t < 20.0 {
                0.75 // loud body/outro
            } else {
                // 4s smooth exponential fade-out -> not abruptEnding
                0.75 * (-(t - 20.0) * 1.4).exp()
            };
            let s = amp * (2.0 * PI * 300.0 * t).sin();
            energy_frames.push((s, -s)); // pure Side stereo -> no center vocals
        }
        let energy_wav = album_dir.join("02 - quiet_intro_fade_outro.wav");
        write_stereo_wav(&energy_wav, sr, &energy_frames);

        let p_energy = analyze_or_hydrate_track(&music_dir, "t-energy", &energy_wav, None, None, false)
            .await
            .unwrap();
        assert!(!p_energy.cold_open, "2s silent intro must not be coldOpen");
        assert!(p_energy.intro_onset_sec >= 1.8, "introOnsetSec should be ~2s, got {}", p_energy.intro_onset_sec);
        assert!(!p_energy.abrupt_ending, "4s fade-out must not be abruptEnding");
        assert!(
            p_energy.outro_energy > p_energy.intro_energy + 15.0,
            "expected outroEnergy ({}) > introEnergy ({})",
            p_energy.outro_energy,
            p_energy.intro_energy
        );
        assert!(
            p_energy.first_vocal_sec.is_none(),
            "wide out-of-phase stereo instrument should not trigger center vocals, got {:?}",
            p_energy.first_vocal_sec
        );

        // 3. Mid/Side center vocals (wide stereo intro 0..5s, center mono 1000Hz vocal 5..11s, wide stereo outro 11..16s)
        let dur3 = 16.0_f32;
        let n3 = (sr as f32 * dur3) as usize;
        let mut vocal_frames = Vec::with_capacity(n3);
        for i in 0..n3 {
            let t = i as f32 / sr as f32;
            // Wide stereo backing throughout (opposite phase = pure Side)
            let side = 0.20 * (2.0 * PI * 500.0 * t).sin();
            // Center vocal (in-phase = pure Mid) in vocal band (1100 Hz) from 5.0s to 11.0s
            let vocal = if (5.0..=11.0).contains(&t) {
                0.55 * (2.0 * PI * 1100.0 * t).sin()
            } else {
                0.0
            };
            vocal_frames.push((vocal + side, vocal - side));
        }
        let vocal_wav = album_dir.join("03 - center_vocals.wav");
        write_stereo_wav(&vocal_wav, sr, &vocal_frames);

        let p_vocal = analyze_or_hydrate_track(&music_dir, "t-vocal", &vocal_wav, None, None, false)
            .await
            .unwrap();
        assert_eq!(p_vocal.source, "pcm");
        let fv = p_vocal.first_vocal_sec.expect("should detect center vocal entry");
        let lv = p_vocal.last_vocal_sec.expect("should detect center vocal exit");
        assert!(
            (fv - 5.0).abs() <= 0.6,
            "expected firstVocalSec near 5.0s, got {fv}"
        );
        assert!(
            (lv - 11.0).abs() <= 0.6,
            "expected lastVocalSec near 11.0s, got {lv}"
        );

        // 4. Adjacent .lrc overrides PCM vocal detection and sets source="pcm+lyrics"
        let lrc_path = vocal_wav.with_extension("lrc");
        std::fs::write(
            &lrc_path,
            "[ar:Synth]\n[ti:Test]\n[00:03.20] Hello world\n[00:12.50] Final line\n",
        )
        .unwrap();
        let p_lrc = analyze_or_hydrate_track(&music_dir, "t-vocal-lrc", &vocal_wav, None, None, false)
            .await
            .unwrap();
        assert_eq!(p_lrc.source, "pcm+lyrics");
        assert!((p_lrc.first_vocal_sec.unwrap() - 3.2).abs() < 0.05);
        assert!((p_lrc.last_vocal_sec.unwrap() - 15.0).abs() < 0.05);

        // Verify camelCase JSON schema keys
        let json_val = serde_json::to_value(&p_lrc).unwrap();
        for key in [
            "schemaVersion",
            "trackId",
            "filePath",
            "fileMtime",
            "fileSize",
            "durationSec",
            "bpm",
            "bpmSource",
            "beatConfidence",
            "beatGridOffsetSec",
            "introOnsetSec",
            "introPhraseEndSec",
            "outroPhraseStartSec",
            "outroDecaySec",
            "firstVocalSec",
            "lastVocalSec",
            "introEnergy",
            "bodyEnergy",
            "outroEnergy",
            "introBrightness",
            "outroBrightness",
            "coldOpen",
            "abruptEnding",
            "source",
            "analyzedAt",
        ] {
            assert!(
                json_val.get(key).is_some(),
                "missing expected camelCase key '{key}' in serialized GamifaiTrackProfile"
            );
        }
    }

    #[tokio::test]
    async fn background_worker_processes_priority_queue_and_hydrates_from_sidecar() {
        let tmp = tempfile::TempDir::new().unwrap();
        let music_dir = tmp.path().join("music");
        let album_dir = music_dir.join("WorkerArtist").join("WorkerAlbum");
        std::fs::create_dir_all(&album_dir).unwrap();

        let wav_path = album_dir.join("01 - Groove.wav");
        let sr = 16_000u32;
        let frames: Vec<(f32, f32)> = (0..(sr * 5))
            .map(|i| {
                let t = i as f32 / sr as f32;
                let s = 0.4 * (2.0 * PI * 220.0 * t).sin();
                (s, s)
            })
            .collect();
        write_stereo_wav(&wav_path, sr, &frames);

        let db1 = CompanionDb::open(&tmp.path().join("db1.sqlite")).unwrap();
        let active_ingest = Arc::new(Mutex::new(HashMap::new()));
        let worker = GamifaiWorker::new();
        worker.spawn_background_loop(music_dir.clone(), db1.clone(), active_ingest.clone());

        let added = worker
            .enqueue_priority(vec![GamifaiJob {
                track_id: "trk-worker-1".into(),
                path: "WorkerArtist/WorkerAlbum/01 - Groove.wav".into(),
                bpm_hint: Some(124.0),
                duration_hint: Some(5.0),
            }])
            .await;
        assert_eq!(added, 1);

        // Wait up to 5s for background worker to analyze and persist to SQLite + sidecar
        let mut found = None;
        for _ in 0..100 {
            let batch = db1
                .get_gamifai_profiles_batch(&["trk-worker-1".into()])
                .await
                .unwrap();
            if let Some(p) = batch.get("trk-worker-1").cloned() {
                found = Some(p);
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let profile = found.expect("worker should populate SQLite profile");
        assert_eq!(profile.bpm, 124.0);
        assert_eq!(profile.bpm_source, "tag");
        assert!(album_dir
            .join(".gamifai")
            .join("01 - Groove.wav.gamifai.json")
            .is_file());

        // Simulate fresh SQLite DB hydrating directly from existing sidecar
        let db2 = CompanionDb::open(&tmp.path().join("db2.sqlite")).unwrap();
        let worker2 = GamifaiWorker::new();
        worker2.spawn_background_loop(music_dir.clone(), db2.clone(), active_ingest);
        worker2
            .enqueue_priority(vec![GamifaiJob {
                track_id: "trk-worker-1".into(),
                path: "WorkerArtist/WorkerAlbum/01 - Groove.wav".into(),
                bpm_hint: None,
                duration_hint: None,
            }])
            .await;

        let mut hydrated = None;
        for _ in 0..60 {
            let batch = db2
                .get_gamifai_profiles_batch(&["trk-worker-1".into()])
                .await
                .unwrap();
            if let Some(p) = batch.get("trk-worker-1").cloned() {
                hydrated = Some(p);
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let hydrated = hydrated.expect("db2 should hydrate from sidecar");
        assert_eq!(hydrated.bpm, 124.0);
        assert_eq!(hydrated.bpm_source, "tag");
        assert!(hydrated.outro_ramp_down_sec.is_some());
        assert_eq!(db2.get_gamifai_counts().await.unwrap(), 1);
    }

    #[test]
    fn outro_ramp_down_knee_detects_early_energy_drop_and_deserializes_legacy_v1_json() {
        let sr = 16_000usize;
        // 30s synthetic tail (representing 170s..200s of a 200s track):
        // full body amplitude 0.5 for first 12s (170..182s), then drops to 0.18 (-9 dB) for 182..196s, then silence
        let mid: Vec<(f32, f32)> = (0..(sr * 10))
            .map(|i| {
                let s = 0.5 * (2.0 * PI * 220.0 * (i as f32 / sr as f32)).sin();
                (s, s)
            })
            .collect();
        let mut tail: Vec<(f32, f32)> = Vec::with_capacity(sr * 28);
        for i in 0..(sr * 28) {
            let t = i as f32 / sr as f32;
            let amp = if t < 10.0 {
                0.5
            } else if t < 24.0 {
                0.18
            } else {
                0.001
            };
            let s = amp * (2.0 * PI * 220.0 * t).sin();
            tail.push((s, s));
        }
        let windows = PcmWindows {
            sample_rate: sr as u32,
            duration_sec: 200.0,
            head: mid.clone(),
            mid,
            mid_start_sec: 90.0,
            tail,
            tail_start_sec: 172.0,
        };
        let dsp = analyze_pcm_windows(&windows, Some(120.0));
        let knee = dsp.outro_ramp_down_sec.expect("ramp-down knee should be detected");
        assert!(
            (180.0..=184.5).contains(&knee),
            "expected ramp-down knee near 182s, got {knee}"
        );

        // Legacy v1 JSON without outroRampDownSec deserializes cleanly with None
        let legacy_json = r#"{
            "schemaVersion": 1,
            "trackId": "legacy-1",
            "filePath": "a/b.flac",
            "fileMtime": 100,
            "fileSize": 1024,
            "durationSec": 200.0,
            "bpm": 120.0,
            "bpmSource": "tag",
            "beatConfidence": 0.7,
            "beatGridOffsetSec": 0.1,
            "introOnsetSec": 0.2,
            "introPhraseEndSec": 8.0,
            "outroPhraseStartSec": 188.0,
            "outroDecaySec": 198.0,
            "firstVocalSec": 8.5,
            "lastVocalSec": 184.0,
            "introEnergy": 55.0,
            "bodyEnergy": 82.0,
            "outroEnergy": 30.0,
            "introBrightness": 0.4,
            "outroBrightness": 0.35,
            "coldOpen": false,
            "abruptEnding": false,
            "source": "pcm+lyrics",
            "analyzedAt": 1700000000
        }"#;
        let parsed: GamifaiTrackProfile = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(parsed.track_id, "legacy-1");
        assert_eq!(parsed.outro_ramp_down_sec, None);
    }
}
