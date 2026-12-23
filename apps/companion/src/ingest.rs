use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use emify_core::{NavidromeClient, NavidromeCredentials};
use emify_protocol::IngestStatus;
use reqwest::Client;
use serde::Deserialize;
use tokio::process::Command;
use tokio::sync::Mutex;
use tracing::{info, warn};
use uuid::Uuid;

use crate::db::CompanionDb;

pub const ALLOWED_AUDIO_EXTS: &[&str] = &[
    "flac", "mp3", "m4a", "aac", "opus", "ogg", "wav", "aiff", "alac", "wv", "ape",
];
pub const MAX_UPLOAD_STEM_BYTES: usize = 140;
pub const MAX_PATH_SEGMENT_BYTES: usize = 180;

fn truncate_utf8(input: &str, max_bytes: usize) -> &str {
    if input.len() <= max_bytes {
        return input;
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    &input[..end]
}

/// Coalesces rapid Navidrome scan triggers (e.g. batch uploads or multi-track direct ingests)
/// into a single lightweight incremental scan (`fullScan=false`) after a short settle window.
#[derive(Clone, Default)]
pub struct ScanCoalescer {
    inner: Arc<Mutex<ScanCoalescerInner>>,
}

#[derive(Default)]
struct ScanCoalescerInner {
    generation: u64,
    pending: bool,
    creds: Option<NavidromeCredentials>,
}

impl ScanCoalescer {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn schedule_incremental_scan(&self, http: Client, creds: NavidromeCredentials) {
        let should_spawn = {
            let mut guard = self.inner.lock().await;
            guard.generation = guard.generation.wrapping_add(1);
            guard.creds = Some(creds);
            if guard.pending {
                false
            } else {
                guard.pending = true;
                true
            }
        };

        if !should_spawn {
            return;
        }

        let inner = Arc::clone(&self.inner);
        tokio::spawn(async move {
            loop {
                let seen_gen = {
                    let guard = inner.lock().await;
                    guard.generation
                };
                tokio::time::sleep(Duration::from_secs(2)).await;
                let maybe_creds = {
                    let mut guard = inner.lock().await;
                    if guard.generation != seen_gen {
                        // Another track finished during the settle window — wait one more window.
                        None
                    } else {
                        guard.pending = false;
                        guard.creds.take()
                    }
                };
                if let Some(c) = maybe_creds {
                    if c.server_url.trim().is_empty() {
                        break;
                    }
                    let nav = NavidromeClient::with_client(http.clone(), c);
                    if let Err(e) = nav.start_scan().await {
                        warn!("Navidrome incremental scan trigger failed: {e}");
                    } else {
                        info!("Triggered lightweight incremental Navidrome scan (fullScan=false)");
                    }
                    break;
                }
            }
        });
    }

    /// Triggers a Navidrome scan immediately (without the 2-second coalescer settle delay)
    /// so Tag Studio writes return HTTP 200 only after Navidrome has actually been notified.
    pub async fn trigger_immediate_scan(
        &self,
        http: Client,
        creds: NavidromeCredentials,
        full_scan: bool,
    ) -> bool {
        if creds.server_url.trim().is_empty() {
            return false;
        }
        let nav = NavidromeClient::with_client(http, creds);
        match nav.start_scan_with_mode(full_scan).await {
            Ok(()) => {
                info!(
                    "Triggered immediate Navidrome scan (fullScan={})",
                    full_scan
                );
                true
            }
            Err(e) => {
                warn!(
                    "Immediate Navidrome scan trigger failed (fullScan={}): {e}",
                    full_scan
                );
                false
            }
        }
    }
}

/// RAII guard that removes a temporary upload file if dropped before being disarmed.
#[derive(Debug)]
pub struct TempFileGuard {
    path: Option<PathBuf>,
}

impl TempFileGuard {
    pub fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    pub fn path(&self) -> &Path {
        self.path
            .as_deref()
            .expect("TempFileGuard accessed after disarm")
    }

    pub fn disarm(&mut self) -> Option<PathBuf> {
        self.path.take()
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

#[derive(Debug, Deserialize)]
struct FfprobeOutput {
    format: Option<FfprobeFormat>,
    #[serde(default)]
    streams: Vec<FfprobeStream>,
}

#[derive(Debug, Deserialize)]
struct FfprobeFormat {
    duration: Option<String>,
    tags: Option<std::collections::HashMap<String, String>>,
}

#[derive(Debug, Deserialize)]
struct FfprobeStream {
    codec_type: Option<String>,
    tags: Option<std::collections::HashMap<String, String>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LrclibResponse {
    synced_lyrics: Option<String>,
    plain_lyrics: Option<String>,
}

pub fn sanitize_path_segment(input: &str, fallback: &str) -> String {
    let cleaned: String = input
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0' => '_',
            _ if c.is_control() => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.').replace("..", "_");
    let final_seg = truncate_utf8(trimmed.trim().trim_matches('.'), MAX_PATH_SEGMENT_BYTES)
        .trim()
        .trim_matches('.');
    if final_seg.is_empty() {
        fallback.to_string()
    } else {
        final_seg.to_string()
    }
}

/// Validate and sanitize an uploaded filename.
/// Rejects path traversal attempts (`..`, `/`, `\`, `\0`) outright with `Err`.
pub fn validate_upload_filename(raw: &str) -> Result<(String, String), String> {
    if raw.is_empty() {
        return Err("Filename cannot be empty".to_string());
    }
    if raw.contains("..") || raw.contains('/') || raw.contains('\\') || raw.contains('\0') {
        return Err("Invalid filename: path traversal characters are forbidden".to_string());
    }

    let base = Path::new(raw)
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "Invalid filename".to_string())?;

    let raw_ext = Path::new(base)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let ext = if ALLOWED_AUDIO_EXTS.contains(&raw_ext.as_str()) {
        raw_ext
    } else {
        "flac".to_string()
    };

    let stem = Path::new(base)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("upload");
    let safe_stem: String = stem
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ' ') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = safe_stem.trim().trim_matches('.');
    let capped = truncate_utf8(trimmed, MAX_UPLOAD_STEM_BYTES)
        .trim_end()
        .trim_end_matches('.');
    let final_stem = if capped.is_empty() { "upload" } else { capped };

    Ok((format!("{final_stem}.{ext}"), ext))
}


/// Fetch synced `.lrc` lyrics from LRCLIB and write a sidecar `.lrc` next to `audio_path`.
pub async fn fetch_and_write_lrc(
    http: &Client,
    audio_path: &Path,
    artist: &str,
    title: &str,
    album: Option<&str>,
    duration_secs: Option<u32>,
) {
    let mut params = vec![
        ("artist_name", artist.to_string()),
        ("track_name", title.to_string()),
    ];
    if let Some(alb) = album {
        if !alb.is_empty() {
            params.push(("album_name", alb.to_string()));
        }
    }
    if let Some(dur) = duration_secs {
        if dur > 0 {
            params.push(("duration", dur.to_string()));
        }
    }

    let resp = match http
        .get("https://lrclib.net/api/get")
        .header("User-Agent", "EmifyCompanion/0.1.0")
        .query(&params)
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r,
        _ => return,
    };

    if let Ok(body) = resp.json::<LrclibResponse>().await {
        if let Some(lyrics) = body.synced_lyrics.or(body.plain_lyrics) {
            let lrc_path = audio_path.with_extension("lrc");
            if let Err(e) = tokio::fs::write(&lrc_path, lyrics).await {
                warn!("Failed writing sidecar LRC {:?}: {e}", lrc_path);
            } else {
                info!("Saved synced lyrics to {:?}", lrc_path);
            }
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct ProbedTrack {
    pub artist: String,
    pub album_artist: Option<String>,
    pub album: String,
    pub year: String,
    pub album_folder: String,
    pub title: String,
    pub duration: Option<u32>,
}

/// Extract the primary artist name from a collaboration string (e.g. "Artist A & Artist B" -> "Artist A").
pub(crate) fn extract_primary_artist(raw: &str) -> String {
    let cleaned = raw
        .trim()
        .trim_end_matches(" - Topic")
        .trim_end_matches(" - topic");
    let lower = cleaned.to_ascii_lowercase();
    let mut end = cleaned.len();
    for sep in [" feat. ", " ft. ", " featuring ", " with ", " & ", ", ", " × ", " x "] {
        if let Some(idx) = lower.find(sep) {
            if idx > 0 && idx < end {
                end = idx;
            }
        }
    }
    cleaned[..end].trim().to_string()
}

/// Determine a unified ALBUMARTIST (and whether the album is a compilation) for a group of tracks
/// sharing the same album title. Prevents multi-artist / collab albums from splitting in Navidrome.
pub(crate) fn resolve_unified_album_artist(tracks: &[ProbedTrack]) -> (String, bool) {
    if tracks.is_empty() {
        return ("Various Artists".to_string(), true);
    }

    // Check if all tracks already share one non-empty, non-collab-split album_artist
    let distinct_aa: std::collections::HashSet<String> = tracks
        .iter()
        .filter_map(|t| t.album_artist.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("Unknown Artist"))
        .map(|s| s.to_ascii_lowercase())
        .collect();
    if distinct_aa.len() == 1 {
        if let Some(first) = tracks.iter().find_map(|t| {
            t.album_artist
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("Unknown Artist"))
        }) {
            let is_va = first.eq_ignore_ascii_case("Various Artists");
            return (first.to_string(), is_va);
        }
    }

    // Count primary artist frequency across all tracks
    let mut counts: std::collections::HashMap<String, (usize, String)> =
        std::collections::HashMap::new();
    for t in tracks {
        let candidate = t
            .album_artist
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&t.artist);
        let primary = extract_primary_artist(candidate);
        if primary.is_empty() || primary.eq_ignore_ascii_case("Unknown Artist") {
            continue;
        }
        let key = primary.to_ascii_lowercase();
        let entry = counts.entry(key).or_insert((0, primary));
        entry.0 += 1;
    }

    if let Some((_, (top_count, top_name))) = counts.into_iter().max_by_key(|(_, (c, _))| *c) {
        // If one primary artist appears on >= 50% of tracks, use them as the album artist
        // while keeping each individual track's full collaboration artist tag intact.
        if top_count * 2 >= tracks.len() {
            let is_va = top_name.eq_ignore_ascii_case("Various Artists");
            return (top_name, is_va);
        }
    }

    ("Various Artists".to_string(), true)
}

fn is_generic_album_name(album: &str) -> bool {
    let trimmed = album.trim();
    trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("Singles")
        || trimmed.eq_ignore_ascii_case("Uploads")
        || trimmed.eq_ignore_ascii_case("Unknown Album")
        || trimmed.eq_ignore_ascii_case("[Unknown Album]")
        || trimmed.eq_ignore_ascii_case("NA")
}

/// Copy file contents without calling `fchmod`/`set_permissions`, which fails with
/// `EPERM (os error 1)` on NFSv4 ZFS (`aclmode=restricted`) and SMB/CIFS mounts.
async fn copy_file_contents_only(src: &Path, dst: &Path) -> std::io::Result<u64> {
    use tokio::io::AsyncWriteExt;
    let mut reader = tokio::fs::File::open(src).await?;
    let mut writer = tokio::fs::File::create(dst).await?;
    let bytes = tokio::io::copy(&mut reader, &mut writer).await?;
    writer.flush().await?;
    Ok(bytes)
}

/// Probe detailed tags from an audio file using `ffprobe` with a 15-second kill-on-drop timeout.
/// Reads BOTH `format.tags` (MP3/FLAC/M4A) AND audio `streams[*].tags` (Ogg/Opus Vorbis comments).
async fn probe_tags_detailed(path: &Path) -> ProbedTrack {
    let mut cmd = Command::new("ffprobe");
    cmd.kill_on_drop(true).args([
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        "-i",
        path.to_str().unwrap_or_default(),
    ]);

    let output = tokio::time::timeout(Duration::from_secs(15), cmd.output()).await;

    if let Ok(Ok(out)) = output {
        if out.status.success() {
            if let Ok(parsed) = serde_json::from_slice::<FfprobeOutput>(&out.stdout) {
                let duration = parsed
                    .format
                    .as_ref()
                    .and_then(|f| f.duration.as_deref())
                    .and_then(|d| d.parse::<f64>().ok())
                    .map(|d| d.round() as u32);
                // Merge stream-level Vorbis comments (Opus/Ogg) first, then format-level tags
                let mut tags: std::collections::HashMap<String, String> =
                    std::collections::HashMap::new();
                for stream in &parsed.streams {
                    // Skip attached cover-art video streams whose `title` is "Cover"
                    if stream
                        .codec_type
                        .as_deref()
                        .is_some_and(|ct| ct.eq_ignore_ascii_case("video"))
                    {
                        continue;
                    }
                    if let Some(stags) = &stream.tags {
                        for (k, v) in stags {
                            if !v.trim().is_empty() {
                                tags.insert(k.clone(), v.clone());
                            }
                        }
                    }
                }
                if let Some(ftags) = parsed.format.and_then(|f| f.tags) {
                    for (k, v) in ftags {
                        if !v.trim().is_empty() {
                            tags.insert(k, v);
                        }
                    }
                }

                if !tags.is_empty() || duration.is_some() {
                    let get_tag = |keys: &[&str]| -> Option<String> {
                        for k in keys {
                            for (tk, tv) in &tags {
                                if tk.eq_ignore_ascii_case(k) && !tv.trim().is_empty() {
                                    return Some(tv.trim().to_string());
                                }
                            }
                        }
                        None
                    };
                    let album_artist = get_tag(&["album_artist", "albumartist", "aART", "albumartists"]);
                    let artist = get_tag(&["artist", "artists", "performer"])
                        .or_else(|| album_artist.clone())
                        .unwrap_or_else(|| "Unknown Artist".into());
                    let album = get_tag(&["album"]).unwrap_or_else(|| "Singles".into());
                    let year = get_tag(&["date", "year"])
                        .map(|y| y.chars().take(4).collect::<String>())
                        .filter(|y| y.len() == 4 && y.chars().all(|c| c.is_ascii_digit()))
                        .unwrap_or_default();
                    let album_folder = if year.len() == 4 {
                        format!("{year} - {album}")
                    } else {
                        album.clone()
                    };
                    let title = get_tag(&["title"]).unwrap_or_else(|| {
                        path.file_stem()
                            .and_then(|s| s.to_str())
                            .unwrap_or("Untitled")
                            .to_string()
                    });
                    return ProbedTrack {
                        artist,
                        album_artist,
                        album,
                        year,
                        album_folder,
                        title,
                        duration,
                    };
                }
            }
        }
    }

    let fallback_title = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled")
        .to_string();
    ProbedTrack {
        artist: "Unknown Artist".into(),
        album_artist: None,
        album: "Uploads".into(),
        year: String::new(),
        album_folder: "Uploads".into(),
        title: fallback_title,
        duration: None,
    }
}

/// Probe tags from an audio file using `ffprobe` with a 15-second kill-on-drop timeout.
async fn probe_tags(path: &Path) -> (String, String, String, Option<u32>) {
    let probed = probe_tags_detailed(path).await;
    let display_artist = probed.album_artist.unwrap_or(probed.artist);
    (display_artist, probed.album_folder, probed.title, probed.duration)
}


/// Organize a directly uploaded audio file into `Artist/Year - Album/`, fetch LRCLIB lyrics,
/// and trigger a Navidrome library scan. Always cleans up `temp_guard`.
pub async fn process_direct_upload(
    job_id: Uuid,
    mut temp_guard: TempFileGuard,
    validated_ext: String,
    music_dir: PathBuf,
    db: CompanionDb,
    http: Client,
    scan_coalescer: ScanCoalescer,
    creds: Option<NavidromeCredentials>,
) {
    let _ = db
        .update_job_status(job_id, IngestStatus::Tagging, 45, None)
        .await;
    let (artist, album_folder, title, dur) = probe_tags(temp_guard.path()).await;

    let ext = if ALLOWED_AUDIO_EXTS.contains(&validated_ext.as_str()) {
        validated_ext
    } else {
        "flac".to_string()
    };

    let target_dir = music_dir
        .join(sanitize_path_segment(&artist, "Unknown Artist"))
        .join(sanitize_path_segment(&album_folder, "Uploads"));

    if let Err(e) = tokio::fs::create_dir_all(&target_dir).await {
        let _ = tokio::fs::remove_file(temp_guard.path()).await;
        temp_guard.disarm();
        let _ = db
            .update_job_status(
                job_id,
                IngestStatus::Failed,
                100,
                Some(format!("Could not create target folder: {e}")),
            )
            .await;
        return;
    }

    let base_name = sanitize_path_segment(&title, "Track");
    let mut final_path = target_dir.join(format!("{base_name}.{ext}"));
    // Avoid overwriting existing library tracks when tags collide
    if tokio::fs::try_exists(&final_path).await.unwrap_or(false) {
        let mut chosen = None;
        for suffix in 2..=999u32 {
            let candidate = target_dir.join(format!("{base_name} ({suffix}).{ext}"));
            if !tokio::fs::try_exists(&candidate).await.unwrap_or(true) {
                chosen = Some(candidate);
                break;
            }
        }
        match chosen {
            Some(path) => final_path = path,
            None => {
                let _ = tokio::fs::remove_file(temp_guard.path()).await;
                temp_guard.disarm();
                let _ = db
                    .update_job_status(
                        job_id,
                        IngestStatus::Failed,
                        100,
                        Some("Too many duplicate filenames in target album folder".to_string()),
                    )
                    .await;
                return;
            }
        }
    }

    // Stream-copy bytes + remove instead of rename/std::fs::copy so cross-filesystem moves
    // (/tmp -> NFSv4/SMB /music) never fail on fchmod() with EPERM (os error 1).
    if let Err(e) = copy_file_contents_only(temp_guard.path(), &final_path).await {
        let _ = tokio::fs::remove_file(temp_guard.path()).await;
        temp_guard.disarm();
        let _ = db
            .update_job_status(
                job_id,
                IngestStatus::Failed,
                100,
                Some(format!("Failed saving uploaded file to music volume: {e}")),
            )
            .await;
        return;
    }
    let _ = tokio::fs::remove_file(temp_guard.path()).await;
    temp_guard.disarm();

    crate::metadata::enrich_track_metadata_and_cover(
        &http,
        &final_path,
        &artist,
        &album_folder,
        &title,
    )
    .await;
    fetch_and_write_lrc(&http, &final_path, &artist, &title, Some(&album_folder), dur).await;

    let _ = db
        .update_job_status(job_id, IngestStatus::ScanningNavidrome, 90, None)
        .await;
    if let Some(c) = creds {
        scan_coalescer.schedule_incremental_scan(http, c).await;
    }

    let _ = db
        .update_job_status(job_id, IngestStatus::Completed, 100, None)
        .await;
    info!("Organized uploaded track into {:?}", final_path);
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_path_segment_neutralizes_traversal_and_special_chars() {
        let sanitized = sanitize_path_segment("../../etc/passwd", "Track");
        assert!(!sanitized.contains("..") && !sanitized.contains('/'));
        assert_eq!(sanitized, "___etc_passwd");
        assert_eq!(sanitize_path_segment("///", "Fallback"), "___");
        assert_eq!(sanitize_path_segment("...", "Fallback"), "Fallback");
        assert_eq!(sanitize_path_segment("Daft Punk: Discovery", "Track"), "Daft Punk_ Discovery");
    }

    #[test]
    fn validate_upload_filename_rejects_traversal_and_sanitizes_valid() {
        assert!(validate_upload_filename("../../evil.flac").is_err());
        assert!(validate_upload_filename("sub/evil.flac").is_err());
        assert!(validate_upload_filename("sub\\evil.flac").is_err());
        assert!(validate_upload_filename("bad\0.flac").is_err());

        let (name, ext) = validate_upload_filename("01 - Midnight (Mix).FLAC").unwrap();
        assert_eq!(ext, "flac");
        assert_eq!(name, "01 - Midnight _Mix_.flac");

        let (name2, ext2) = validate_upload_filename("script.exe").unwrap();
        assert_eq!(ext2, "flac");
        assert_eq!(name2, "script.flac");
    }

    #[test]
    fn validate_upload_filename_caps_long_stems() {
        let long_name = format!("{}.flac", "a".repeat(300));
        let (safe, ext) = validate_upload_filename(&long_name).unwrap();
        assert_eq!(ext, "flac");
        assert!(safe.len() <= 145);
        assert!(format!("{}-{safe}", Uuid::new_v4()).len() < 255);

        let trailing_space = format!("{}   {}.mp3", "b".repeat(138), "c".repeat(50));
        let (safe2, _) = validate_upload_filename(&trailing_space).unwrap();
        assert!(!safe2.ends_with(" .mp3"));
    }

    #[test]
    fn temp_file_guard_cleans_up_on_drop_unless_disarmed() {
        let dir = tempfile::tempdir().unwrap();
        let armed_path = dir.path().join("armed.flac");
        std::fs::write(&armed_path, b"abc").unwrap();
        {
            let _guard = TempFileGuard::new(armed_path.clone());
        }
        assert!(!armed_path.exists());

        let disarmed_path = dir.path().join("disarmed.flac");
        std::fs::write(&disarmed_path, b"abc").unwrap();
        {
            let mut guard = TempFileGuard::new(disarmed_path.clone());
            guard.disarm();
        }
        assert!(disarmed_path.exists());
    }


    #[test]
    fn extract_primary_artist_strips_collabs_and_topic_suffix() {
        assert_eq!(extract_primary_artist("Isaa Corva & Derivakat"), "Isaa Corva");
        assert_eq!(extract_primary_artist("M83 - Topic"), "M83");
        assert_eq!(extract_primary_artist("Porter Robinson feat. Madeon"), "Porter Robinson");
        assert_eq!(extract_primary_artist("Artist A, Artist B"), "Artist A");
    }

    #[test]
    fn resolve_unified_album_artist_handles_dominant_artist_and_compilations() {
        let make = |artist: &str, aa: Option<&str>| ProbedTrack {
            artist: artist.to_string(),
            album_artist: aa.map(ToString::to_string),
            album: "Collab LP".to_string(),
            year: "2026".to_string(),
            album_folder: "2026 - Collab LP".to_string(),
            title: "Track".to_string(),
            duration: Some(180),
        };

        // Dominant primary artist (>= 50% of tracks) -> unified to that artist, compilation=false
        let dominant = vec![
            make("Isaa Corva", None),
            make("Isaa Corva & Derivakat", None),
            make("Derivakat", None),
        ];
        assert_eq!(
            resolve_unified_album_artist(&dominant),
            ("Isaa Corva".to_string(), false)
        );

        // True multi-artist compilation (no single artist >= 50%) -> Various Artists, compilation=true
        let compilation = vec![
            make("Artist A", None),
            make("Artist B", None),
            make("Artist C", None),
            make("Artist D", None),
        ];
        assert_eq!(
            resolve_unified_album_artist(&compilation),
            ("Various Artists".to_string(), true)
        );

        // Already unified album_artist -> preserved
        let already = vec![
            make("Artist A feat. B", Some("Main Artist")),
            make("Artist A feat. C", Some("Main Artist")),
        ];
        assert_eq!(
            resolve_unified_album_artist(&already),
            ("Main Artist".to_string(), false)
        );
    }

}
