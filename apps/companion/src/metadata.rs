use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex as StdMutex, OnceLock};
use std::time::{Duration, UNIX_EPOCH};

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tracing::{info, warn};

use crate::AppState;

const USER_AGENT: &str = "GamifyConnect/0.1 (https://music.nodemi.nl)";
const MAX_COVER_BYTES: usize = 10 * 1024 * 1024;

const MOOD_KEYWORDS: &[&str] = &[
    "aggressive",
    "ambient",
    "angry",
    "atmospheric",
    "bittersweet",
    "brooding",
    "calm",
    "chill",
    "chillout",
    "cinematic",
    "cold",
    "dark",
    "dramatic",
    "dreamy",
    "driving",
    "emotional",
    "energetic",
    "epic",
    "ethereal",
    "euphoric",
    "focus",
    "fun",
    "groovy",
    "happy",
    "hypnotic",
    "intense",
    "introspective",
    "joyful",
    "late night",
    "lonely",
    "melancholic",
    "melancholy",
    "mellow",
    "moody",
    "mysterious",
    "night",
    "nostalgic",
    "party",
    "peaceful",
    "playful",
    "psychedelic",
    "relaxed",
    "relaxing",
    "romantic",
    "sad",
    "sensual",
    "sentimental",
    "somber",
    "soothing",
    "study",
    "summer",
    "triumphant",
    "upbeat",
    "uplifting",
    "warm",
    "workout",
];

const IGNORED_TAGS: &[&str] = &[
    "seen live",
    "favorites",
    "favourite",
    "favourites",
    "favorite",
    "albums i own",
    "my music",
    "spotify",
    "youtube",
    "single",
    "ep",
    "album",
    "official",
    "audio",
    "music",
    "english",
    "japanese",
    "korean",
    "dutch",
    "french",
    "german",
    "spanish",
    "american",
    "british",
    "uk",
    "usa",
    "female vocalists",
    "male vocalists",
];

#[derive(Debug, Default, Clone, Serialize)]
pub struct EnrichedMetadata {
    pub genres: Vec<String>,
    pub moods: Vec<String>,
    pub bpm: Option<u32>,
    pub year: Option<String>,
    pub musicbrainz_track_id: Option<String>,
    pub cover_url: Option<String>,
}

fn title_case(input: &str) -> String {
    input
        .split_whitespace()
        .map(|w| {
            let mut chars = w.chars();
            match chars.next() {
                None => String::new(),
                Some(first) => {
                    let mut out = first.to_uppercase().to_string();
                    out.push_str(&chars.as_str().to_lowercase());
                    out
                }
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn clean_query_title(title: &str) -> String {
    // Strip common YouTube suffixes like "(Official Video)", "[Lyrics]", "(Official Audio)"
    let mut s = title.to_string();
    for marker in [
        "(official",
        "[official",
        "(lyric",
        "[lyric",
        "(audio",
        "[audio",
        "(music video",
        "[music video",
        "(visualizer",
        "[visualizer",
        "(hd)",
        "[hd]",
        "(4k)",
        "[4k]",
    ] {
        if let Some(idx) = s.to_ascii_lowercase().find(marker) {
            s.truncate(idx);
        }
    }
    s.trim().to_string()
}

fn clean_query_artist(artist: &str) -> String {
    artist
        .trim_end_matches(" - Topic")
        .trim_end_matches(" - topic")
        .split([',', '&', '×'])
        .next()
        .unwrap_or(artist)
        .trim()
        .to_string()
}

fn classify_tag(raw: &str, genres: &mut Vec<String>, moods: &mut Vec<String>) {
    let trimmed = raw.trim();
    if trimmed.len() < 2 || trimmed.len() > 36 {
        return;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.chars().all(|c| c.is_ascii_digit() || c == 's') {
        return;
    }
    if IGNORED_TAGS.contains(&lower.as_str()) {
        return;
    }
    let formatted = title_case(trimmed);
    if MOOD_KEYWORDS.contains(&lower.as_str()) {
        if !moods.iter().any(|m| m.eq_ignore_ascii_case(&formatted)) && moods.len() < 5 {
            moods.push(formatted);
        }
    } else if !genres.iter().any(|g| g.eq_ignore_ascii_case(&formatted)) && genres.len() < 5 {
        genres.push(formatted);
    }
}

#[derive(Deserialize)]
struct ItunesResponse {
    #[serde(default)]
    results: Vec<ItunesItem>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ItunesItem {
    #[serde(default)]
    artist_name: Option<String>,
    #[serde(default)]
    track_name: Option<String>,
    #[serde(default)]
    collection_name: Option<String>,
    #[serde(default)]
    artwork_url100: Option<String>,
    #[serde(default)]
    primary_genre_name: Option<String>,
    #[serde(default)]
    release_date: Option<String>,
}

struct AppleMusicResult {
    cover_url: Option<String>,
    genre: Option<String>,
    year: Option<String>,
    album: Option<String>,
}

async fn fetch_apple_music(
    http: &Client,
    artist: &str,
    album: &str,
    title: &str,
) -> Option<AppleMusicResult> {
    let query = if !album.is_empty()
        && !album.eq_ignore_ascii_case("Singles")
        && !album.eq_ignore_ascii_case("Uploads")
        && !album.eq_ignore_ascii_case("Unknown Album")
    {
        format!("{artist} {album}")
    } else {
        format!("{artist} {title}")
    };

    let resp = http
        .get("https://itunes.apple.com/search")
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .query(&[
            ("term", query.as_str()),
            ("media", "music"),
            ("entity", "song"),
            ("limit", "6"),
        ])
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .ok()?;

    if !resp.status().is_success() {
        return None;
    }

    let parsed: ItunesResponse = resp.json().await.ok()?;
    let artist_lc = artist.to_ascii_lowercase();
    let title_lc = title.to_ascii_lowercase();

    let best = parsed
        .results
        .into_iter()
        .max_by_key(|item| {
            let mut score = 0i32;
            if let Some(a) = &item.artist_name {
                let al = a.to_ascii_lowercase();
                if al == artist_lc {
                    score += 50;
                } else if al.contains(&artist_lc) || artist_lc.contains(&al) {
                    score += 25;
                }
            }
            if let Some(t) = &item.track_name {
                let tl = t.to_ascii_lowercase();
                if tl == title_lc {
                    score += 50;
                } else if tl.contains(&title_lc) || title_lc.contains(&tl) {
                    score += 25;
                }
            }
            if let Some(c) = &item.collection_name {
                let cl = c.to_ascii_lowercase();
                if !album.is_empty() && cl.contains(&album.to_ascii_lowercase()) {
                    score += 15;
                }
            }
            score
        })?;

    let cover_url = best.artwork_url100.map(|u| {
        u.replace("100x100bb.jpg", "1200x1200bb.jpg")
            .replace("100x100bb.png", "1200x1200bb.jpg")
    });
    let year = best
        .release_date
        .as_deref()
        .and_then(|d| d.get(..4))
        .filter(|y| y.chars().all(|c| c.is_ascii_digit()))
        .map(ToString::to_string);

    Some(AppleMusicResult {
        cover_url,
        genre: best.primary_genre_name,
        year,
        album: best
            .collection_name
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
    })
}

#[derive(Deserialize)]
struct MbSearchResponse {
    #[serde(default)]
    recordings: Vec<MbRecording>,
}

#[derive(Deserialize)]
struct MbRecording {
    id: String,
    #[serde(default)]
    score: Option<u32>,
    #[serde(default, rename = "first-release-date")]
    first_release_date: Option<String>,
    #[serde(default)]
    tags: Vec<MbTag>,
}

#[derive(Deserialize)]
struct MbTag {
    name: String,
    #[serde(default)]
    count: i32,
}

#[derive(Deserialize)]
struct LbRecordingMeta {
    #[serde(default)]
    tag: Option<LbTagGroup>,
}

#[derive(Deserialize)]
struct LbTagGroup {
    #[serde(default)]
    recording: Vec<LbTagEntry>,
    #[serde(default)]
    release_group: Vec<LbTagEntry>,
    #[serde(default)]
    artist: Vec<LbTagEntry>,
}

#[derive(Deserialize)]
struct LbTagEntry {
    tag: String,
    #[serde(default)]
    count: i32,
}

struct MbLbResult {
    mbid: Option<String>,
    year: Option<String>,
    tags: Vec<String>,
}

async fn fetch_musicbrainz_and_listenbrainz(
    http: &Client,
    artist: &str,
    title: &str,
) -> Option<MbLbResult> {
    let q = format!(
        "recording:\"{}\" AND artist:\"{}\"",
        title.replace('"', ""),
        artist.replace('"', "")
    );
    let resp = http
        .get("https://musicbrainz.org/ws/2/recording/")
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .query(&[("query", q.as_str()), ("fmt", "json"), ("limit", "5")])
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .ok()?;

    if !resp.status().is_success() {
        return None;
    }

    let parsed: MbSearchResponse = resp.json().await.ok()?;
    let best = parsed
        .recordings
        .into_iter()
        .find(|r| r.score.unwrap_or(0) >= 75)?;

    let mbid = best.id;
    let year = best
        .first_release_date
        .as_deref()
        .and_then(|d| d.get(..4))
        .filter(|y| y.chars().all(|c| c.is_ascii_digit()))
        .map(ToString::to_string);

    let mut weighted_tags: Vec<(String, i32)> = best
        .tags
        .into_iter()
        .filter(|t| t.count >= 0)
        .map(|t| (t.name, t.count.max(1)))
        .collect();

    // Enrich with ListenBrainz community recording / release_group / artist tags
    if let Ok(lb_resp) = http
        .get("https://api.listenbrainz.org/1/metadata/recording/")
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .query(&[("recording_mbids", mbid.as_str()), ("inc", "tag")])
        .timeout(Duration::from_secs(5))
        .send()
        .await
    {
        if lb_resp.status().is_success() {
            if let Ok(map) = lb_resp
                .json::<std::collections::HashMap<String, LbRecordingMeta>>()
                .await
            {
                if let Some(meta) = map.get(&mbid) {
                    if let Some(tg) = &meta.tag {
                        for t in &tg.recording {
                            weighted_tags.push((t.tag.clone(), t.count.saturating_mul(3).max(3)));
                        }
                        for t in &tg.release_group {
                            weighted_tags.push((t.tag.clone(), t.count.saturating_mul(2).max(2)));
                        }
                        for t in &tg.artist {
                            weighted_tags.push((t.tag.clone(), t.count.max(1)));
                        }
                    }
                }
            }
        }
    }

    weighted_tags.sort_by(|a, b| b.1.cmp(&a.1));
    let mut seen = HashSet::new();
    let tags = weighted_tags
        .into_iter()
        .filter_map(|(name, _)| {
            let key = name.trim().to_ascii_lowercase();
            if seen.insert(key) {
                Some(name)
            } else {
                None
            }
        })
        .collect();

    Some(MbLbResult {
        mbid: Some(mbid),
        year,
        tags,
    })
}

#[derive(Deserialize)]
struct DeezerSearchResponse {
    #[serde(default)]
    data: Vec<DeezerSearchTrack>,
}

#[derive(Deserialize)]
struct DeezerSearchTrack {
    id: u64,
}

#[derive(Deserialize)]
struct DeezerTrackDetail {
    #[serde(default)]
    bpm: Option<f64>,
    #[serde(default)]
    release_date: Option<String>,
    #[serde(default)]
    album: Option<DeezerAlbum>,
}

#[derive(Deserialize)]
struct DeezerAlbum {
    #[serde(default)]
    id: Option<u64>,
    #[serde(default)]
    cover_xl: Option<String>,
}

#[derive(Deserialize)]
struct DeezerAlbumDetail {
    #[serde(default)]
    genres: Option<DeezerGenreList>,
}

#[derive(Deserialize)]
struct DeezerGenreList {
    #[serde(default)]
    data: Vec<DeezerGenreItem>,
}

#[derive(Deserialize)]
struct DeezerGenreItem {
    #[serde(default)]
    name: String,
}

struct DeezerResult {
    bpm: Option<u32>,
    year: Option<String>,
    cover_url: Option<String>,
    genres: Vec<String>,
}

async fn fetch_deezer(http: &Client, artist: &str, title: &str) -> Option<DeezerResult> {
    let strict_q = format!(
        "artist:\"{}\" track:\"{}\"",
        artist.replace('"', ""),
        title.replace('"', "")
    );
    let mut track_id: Option<u64> = None;
    for q in [strict_q, format!("{artist} {title}")] {
        let Ok(search_resp) = http
            .get("https://api.deezer.com/search")
            .header(reqwest::header::USER_AGENT, USER_AGENT)
            .query(&[("q", q.as_str()), ("limit", "3")])
            .timeout(Duration::from_secs(5))
            .send()
            .await
        else {
            continue;
        };
        if !search_resp.status().is_success() {
            continue;
        }
        if let Ok(search) = search_resp.json::<DeezerSearchResponse>().await {
            if let Some(first) = search.data.first() {
                track_id = Some(first.id);
                break;
            }
        }
    }
    let track_id = track_id?;

    let detail_resp = http
        .get(format!("https://api.deezer.com/track/{track_id}"))
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .ok()?;
    if !detail_resp.status().is_success() {
        return None;
    }
    let detail: DeezerTrackDetail = detail_resp.json().await.ok()?;
    let bpm = detail
        .bpm
        .filter(|&b| b >= 40.0 && b <= 260.0)
        .map(|b| b.round() as u32);
    let year = detail
        .release_date
        .as_deref()
        .and_then(|d| d.get(..4))
        .filter(|y| y.chars().all(|c| c.is_ascii_digit()))
        .map(ToString::to_string);
    let album_id = detail.album.as_ref().and_then(|a| a.id);
    let cover_url = detail.album.and_then(|a| a.cover_xl);

    let mut genres = Vec::new();
    if let Some(aid) = album_id {
        if let Ok(alb_resp) = http
            .get(format!("https://api.deezer.com/album/{aid}"))
            .header(reqwest::header::USER_AGENT, USER_AGENT)
            .timeout(Duration::from_secs(5))
            .send()
            .await
        {
            if alb_resp.status().is_success() {
                if let Ok(alb_detail) = alb_resp.json::<DeezerAlbumDetail>().await {
                    if let Some(gl) = alb_detail.genres {
                        for g in gl.data {
                            let trimmed = g.name.trim();
                            if !trimmed.is_empty() {
                                genres.push(trimmed.to_string());
                            }
                        }
                    }
                }
            }
        }
    }

    Some(DeezerResult {
        bpm,
        year,
        cover_url,
        genres,
    })
}

async fn download_cover_bytes(http: &Client, url: &str) -> Option<Vec<u8>> {
    let resp = http
        .get(url)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let bytes = resp.bytes().await.ok()?;
    if bytes.len() < 512 || bytes.len() > MAX_COVER_BYTES {
        return None;
    }
    // Basic JPEG / PNG magic check
    let is_jpeg = bytes.starts_with(&[0xFF, 0xD8, 0xFF]);
    let is_png = bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]);
    if !is_jpeg && !is_png {
        return None;
    }
    Some(bytes.to_vec())
}

const MUTAGEN_EMBED_SCRIPT: &str = r#"
import base64, json, os, sys
from mutagen import File
from mutagen.flac import FLAC, Picture
from mutagen.oggopus import OggOpus
from mutagen.oggvorbis import OggVorbis
from mutagen.mp3 import MP3
from mutagen.id3 import ID3, TCON, TMOO, TBPM, TDRC, TXXX, APIC
from mutagen.mp4 import MP4, MP4Cover, MP4FreeForm

payload = json.loads(sys.stdin.read())
path = payload["path"]
genres = payload.get("genres") or []
moods = payload.get("moods") or []
bpm = payload.get("bpm")
year = payload.get("year")
mbid = payload.get("mbid")
cover_path = payload.get("coverPath")

cover_bytes = None
cover_mime = "image/jpeg"
if cover_path and os.path.exists(cover_path):
    with open(cover_path, "rb") as f:
        cover_bytes = f.read()
    if cover_bytes.startswith(b"\x89PNG"):
        cover_mime = "image/png"

audio = File(path)
if audio is None:
    sys.exit(0)

if isinstance(audio, (OggOpus, OggVorbis, FLAC)):
    if genres:
        audio["genre"] = genres
    if moods:
        audio["mood"] = moods
    if bpm:
        audio["bpm"] = [str(bpm)]
    if year:
        audio["date"] = [str(year)]
    if mbid:
        audio["musicbrainz_trackid"] = [mbid]
    if cover_bytes:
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
elif isinstance(audio, MP3):
    if audio.tags is None:
        audio.add_tags()
    tags = audio.tags
    if genres:
        tags.delall("TCON")
        tags.add(TCON(encoding=3, text=genres))
    if moods:
        tags.delall("TMOO")
        tags.add(TMOO(encoding=3, text=moods))
    if bpm:
        tags.delall("TBPM")
        tags.add(TBPM(encoding=3, text=[str(bpm)]))
    if year:
        tags.delall("TDRC")
        tags.add(TDRC(encoding=3, text=[str(year)]))
    if mbid:
        tags.add(TXXX(encoding=3, desc="MusicBrainz Track Id", text=[mbid]))
    if cover_bytes:
        tags.delall("APIC")
        tags.add(APIC(encoding=3, mime=cover_mime, type=3, desc="Cover", data=cover_bytes))
    audio.save()
elif isinstance(audio, MP4):
    if genres:
        audio["\xa9gen"] = [", ".join(genres)]
    if moods:
        audio["----:com.apple.iTunes:MOOD"] = [MP4FreeForm(m.encode("utf-8")) for m in moods]
    if bpm:
        audio["tmpo"] = [int(bpm)]
    if year:
        audio["\xa9day"] = [str(year)]
    if mbid:
        audio["----:com.apple.iTunes:MusicBrainz Track Id"] = [MP4FreeForm(mbid.encode("utf-8"))]
    if cover_bytes:
        fmt = MP4Cover.FORMAT_PNG if cover_mime == "image/png" else MP4Cover.FORMAT_JPEG
        audio["covr"] = [MP4Cover(cover_bytes, imageformat=fmt)]
    audio.save()

try:
    os.utime(path, None)
except OSError:
    pass
try:
    parent_dir = os.path.dirname(path)
    if parent_dir:
        os.utime(parent_dir, None)
except OSError:
    pass
"#;

fn is_missing_album_label(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return true;
    }
    let stripped = if trimmed.len() > 7
        && trimmed.as_bytes()[..4].iter().all(|b| b.is_ascii_digit())
        && &trimmed[4..7] == " - "
    {
        trimmed[7..].trim()
    } else {
        trimmed
    };
    stripped.is_empty()
        || stripped.eq_ignore_ascii_case("Singles")
        || stripped.eq_ignore_ascii_case("Uploads")
        || stripped.eq_ignore_ascii_case("Unknown Album")
        || stripped.eq_ignore_ascii_case("[Unknown Album]")
        || stripped.eq_ignore_ascii_case("NA")
}

/// Enrich a newly ingested audio file with:
/// - High-resolution square album art from Apple Music (fallback: Deezer), saved as `cover.jpg`
///   and embedded into the audio file.
/// - Genres, moods, release year, and MusicBrainz Track ID from MusicBrainz + ListenBrainz + Apple Music + Deezer.
/// - Accurate BPM from Deezer with automatic local `ffmpeg` onset-flux waveform fallback.
/// - Missing Album & AlbumArtist tags (prevents `[Unknown Album]` in Navidrome).
pub async fn enrich_track_metadata_and_cover(
    http: &Client,
    audio_path: &Path,
    raw_artist: &str,
    raw_album: &str,
    raw_title: &str,
) -> EnrichedMetadata {
    let artist = clean_query_artist(raw_artist);
    let title = clean_query_title(raw_title);
    if artist.is_empty() || title.is_empty() || artist.eq_ignore_ascii_case("Unknown Artist") {
        // Still try local waveform BPM analysis if artist/title metadata is missing
        if let Some(bpm) = analyze_audio_bpm_ffmpeg(audio_path).await {
            let _ = write_custom_tags(audio_path, Some(bpm), None, None, None, None).await;
            return EnrichedMetadata {
                bpm: Some(bpm),
                ..Default::default()
            };
        }
        return EnrichedMetadata::default();
    }

    let (apple_res, mblb_res, deezer_res) = tokio::join!(
        fetch_apple_music(http, &artist, raw_album, &title),
        fetch_musicbrainz_and_listenbrainz(http, &artist, &title),
        fetch_deezer(http, &artist, &title),
    );

    let mut meta = EnrichedMetadata::default();
    let apple_album = apple_res.as_ref().and_then(|a| a.album.clone());

    if is_missing_album_label(raw_album) {
        let resolved_album = apple_album
            .clone()
            .filter(|a| !is_missing_album_label(a))
            .unwrap_or_else(|| format!("{title} - Single"));
        let _ = write_custom_tags(
            audio_path,
            None,
            Some(&resolved_album),
            Some(&artist),
            None,
            None,
        )
        .await;
    }

    if let Some(mblb) = mblb_res {
        meta.musicbrainz_track_id = mblb.mbid;
        meta.year = mblb.year;
        for tag in mblb.tags {
            classify_tag(&tag, &mut meta.genres, &mut meta.moods);
        }
    }

    if let Some(apple) = apple_res {
        if let Some(g) = apple.genre {
            classify_tag(&g, &mut meta.genres, &mut meta.moods);
        }
        if meta.year.is_none() {
            meta.year = apple.year;
        }
        meta.cover_url = apple.cover_url;
    }

    if let Some(dz) = deezer_res {
        meta.bpm = dz.bpm;
        for g in dz.genres {
            classify_tag(&g, &mut meta.genres, &mut meta.moods);
        }
        if meta.year.is_none() {
            meta.year = dz.year;
        }
        if meta.cover_url.is_none() {
            meta.cover_url = dz.cover_url;
        }
    }

    // Automatic local waveform BPM fallback when Deezer has no BPM (indie, VTuber, remixes, collabs)
    if meta.bpm.is_none() {
        meta.bpm = analyze_audio_bpm_ffmpeg(audio_path).await;
    }

    let mut cover_path_str: Option<String> = None;
    if let Some(cover_url) = &meta.cover_url {
        if let Some(bytes) = download_cover_bytes(http, cover_url).await {
            if let Some(parent) = audio_path.parent() {
                let ext = if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
                    "png"
                } else {
                    "jpg"
                };
                let cover_path = parent.join(format!("cover.{ext}"));
                if tokio::fs::write(&cover_path, &bytes).await.is_ok() {
                    cover_path_str = cover_path.to_str().map(ToString::to_string);
                }
            }
        }
    }

    if meta.genres.is_empty()
        && meta.moods.is_empty()
        && meta.bpm.is_none()
        && meta.year.is_none()
        && meta.musicbrainz_track_id.is_none()
        && cover_path_str.is_none()
    {
        return meta;
    }

    let Some(path_str) = audio_path.to_str() else {
        return meta;
    };

    let payload = serde_json::json!({
        "path": path_str,
        "genres": meta.genres,
        "moods": meta.moods,
        "bpm": meta.bpm,
        "year": meta.year,
        "mbid": meta.musicbrainz_track_id,
        "coverPath": cover_path_str,
    });

    let mut cmd = Command::new("python3");
    cmd.kill_on_drop(true)
        .args(["-c", MUTAGEN_EMBED_SCRIPT])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());

    match cmd.spawn() {
        Ok(mut child) => {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(payload.to_string().as_bytes()).await;
            }
            match tokio::time::timeout(Duration::from_secs(15), child.wait_with_output()).await {
                Ok(Ok(out)) if out.status.success() => {
                    info!(
                        "Enriched metadata for '{}' - '{}' (genres={:?}, moods={:?}, bpm={:?}, cover={})",
                        artist,
                        title,
                        meta.genres,
                        meta.moods,
                        meta.bpm,
                        cover_path_str.is_some()
                    );
                }
                Ok(Ok(out)) => {
                    let err = String::from_utf8_lossy(&out.stderr);
                    warn!("Mutagen tag embedding failed for {}: {}", path_str, err.trim());
                }
                Ok(Err(e)) => warn!("Failed waiting on mutagen embedder: {e}"),
                Err(_) => warn!("Mutagen tag embedder timed out for {path_str}"),
            }
        }
        Err(e) => warn!("Failed to spawn python3 mutagen embedder: {e}"),
    }

    meta
}

/// Fetch accurate track BPM from Deezer's public API.
pub async fn fetch_bpm_from_deezer(http: &Client, raw_artist: &str, raw_title: &str) -> Option<u32> {
    let artist = clean_query_artist(raw_artist);
    let title = clean_query_title(raw_title);
    if artist.is_empty() || title.is_empty() {
        return None;
    }
    fetch_deezer(http, &artist, &title).await.and_then(|d| d.bpm)
}

const FFMPEG_BPM_ANALYZER_SCRIPT: &str = r#"
import sys, subprocess, array, math

path = sys.argv[1]
sr = 11025
cmd = [
    "ffmpeg", "-v", "error",
    "-ss", "15", "-t", "60",
    "-i", path,
    "-ac", "1", "-ar", str(sr),
    "-f", "s16le", "-"
]
proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=15)
raw = proc.stdout
if len(raw) < sr * 2 * 5:
    # Retry from start for short tracks
    cmd[2:4] = ["-ss", "0"]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=15)
    raw = proc.stdout
if len(raw) < sr * 2 * 3:
    sys.exit(1)

samples = array.array("h")
samples.frombytes(raw[: len(raw) - (len(raw) % 2)])

hop = 256
n_frames = len(samples) // hop
energies = [0.0] * n_frames
for i in range(n_frames):
    base = i * hop
    acc = 0.0
    for j in range(base, base + hop):
        v = samples[j]
        acc += v * v
    energies[i] = math.sqrt(acc / hop)

# Half-wave rectified onset flux
flux = [0.0] * n_frames
for i in range(1, n_frames):
    diff = energies[i] - energies[i - 1]
    if diff > 0.0:
        flux[i] = diff

mean_flux = sum(flux) / max(1, len(flux))
if mean_flux <= 1e-6:
    sys.exit(1)
flux = [f - mean_flux for f in flux]

fps = sr / float(hop)
min_lag = int(round(fps * 60.0 / 185.0))
max_lag = int(round(fps * 60.0 / 68.0))
max_lag = min(max_lag, len(flux) // 2)

best_lag = 0
best_score = -1e18
for lag in range(min_lag, max_lag + 1):
    s = 0.0
    limit = len(flux) - lag
    for i in range(limit):
        s += flux[i] * flux[i + lag]
    # Mild perceptual preference toward 95-145 BPM to avoid half/double-tempo bias
    bpm = 60.0 * fps / lag
    weight = 1.0 + 0.12 * math.exp(-((bpm - 120.0) / 38.0) ** 2)
    score = (s / max(1, limit)) * weight
    if score > best_score:
        best_score = score
        best_lag = lag

if best_lag <= 0:
    sys.exit(1)
bpm = int(round(60.0 * fps / best_lag))
print(bpm)
"#;

/// Local audio beat-tempo analyzer fallback using `ffmpeg` + onset-flux autocorrelation.
/// Works for any track on disk (including indie/VTuber/live tracks not indexed on Deezer).
pub async fn analyze_audio_bpm_ffmpeg(audio_path: &Path) -> Option<u32> {
    let path_str = audio_path.to_str()?;
    let mut cmd = Command::new("python3");
    cmd.kill_on_drop(true)
        .args(["-c", FFMPEG_BPM_ANALYZER_SCRIPT, path_str])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    let out = tokio::time::timeout(Duration::from_secs(20), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    text.trim().parse::<u32>().ok().filter(|&b| (45..=240).contains(&b))
}

const MUTAGEN_CUSTOM_TAG_SCRIPT: &str = r#"
import os, sys, json
from mutagen import File
from mutagen.id3 import TBPM, TALB, TPE1, TPE2, TSO2, TSOP, TIT2, TCON, TMOO, TDRC, TCMP
from mutagen.mp4 import MP4FreeForm

data = json.loads(sys.stdin.read())
path = data["path"]
audio = File(path)
if audio is None:
    sys.exit(2)

ext = path.lower().rsplit(".", 1)[-1] if "." in path else ""
title = data.get("title")
artist = data.get("artist")
bpm = data.get("bpm")
album = data.get("album")
album_artist = data.get("albumArtist")
artists_list = [str(a).strip() for a in (data.get("artistsList") or []) if str(a).strip()]
genre = data.get("genre")
mood = data.get("mood")
year = data.get("year")
compilation = data.get("compilation")
clear_album_mbid = bool(data.get("clearAlbumMbid"))
clear_artist_mbid = bool(data.get("clearArtistMbid"))

if ext == "mp3":
    if audio.tags is None:
        audio.add_tags()
    if title:
        audio.tags.delall("TIT2")
        audio.tags.add(TIT2(encoding=3, text=title))
    if artist or artists_list:
        display_artist = artist or "; ".join(artists_list)
        audio.tags.delall("TPE1")
        audio.tags.add(TPE1(encoding=3, text=display_artist))
        audio.tags.delall("TSOP")
        audio.tags.add(TSOP(encoding=3, text=artists_list[0] if artists_list else display_artist))
        for key in list(audio.tags.keys()):
            if key.startswith("TXXX:"):
                frame = audio.tags.get(key)
                desc = getattr(frame, "desc", "") or key[5:]
                if desc.strip().lower() in ("artists", "artist_credit"):
                    del audio.tags[key]
        if artists_list:
            audio.tags.add(TXXX(encoding=3, desc="ARTISTS", text=artists_list))
    if bpm:
        audio.tags.delall("TBPM")
        audio.tags.add(TBPM(encoding=3, text=str(bpm)))
    if album:
        audio.tags.delall("TALB")
        audio.tags.add(TALB(encoding=3, text=album))
    if album_artist:
        audio.tags.delall("TPE2")
        audio.tags.add(TPE2(encoding=3, text=album_artist))
        audio.tags.delall("TSO2")
        audio.tags.add(TSO2(encoding=3, text=album_artist))
        for key in list(audio.tags.keys()):
            if key.startswith("TXXX:"):
                frame = audio.tags.get(key)
                desc = getattr(frame, "desc", "") or key[5:]
                if desc.strip().lower() in (
                    "albumartists",
                    "album artist",
                    "album_artist",
                    "album_artists",
                    "albumartist_credit",
                ):
                    del audio.tags[key]
    if genre:
        audio.tags.delall("TCON")
        audio.tags.add(TCON(encoding=3, text=genre))
    if mood:
        audio.tags.delall("TMOO")
        audio.tags.add(TMOO(encoding=3, text=mood))
    if year:
        audio.tags.delall("TDRC")
        audio.tags.add(TDRC(encoding=3, text=str(year)))
    if compilation is not None:
        audio.tags.delall("TCMP")
        audio.tags.add(TCMP(encoding=3, text="1" if compilation else "0"))
    if clear_album_mbid:
        for key in list(audio.tags.keys()):
            if key.startswith("TXXX:"):
                frame = audio.tags.get(key)
                desc = getattr(frame, "desc", "") or key[5:]
                if desc.strip().lower() in (
                    "musicbrainz album id",
                    "musicbrainz_albumid",
                    "musicbrainz album artist id",
                    "musicbrainz_albumartistid",
                ):
                    del audio.tags[key]
    if clear_artist_mbid:
        for key in list(audio.tags.keys()):
            if key.startswith("TXXX:"):
                frame = audio.tags.get(key)
                desc = getattr(frame, "desc", "") or key[5:]
                if desc.strip().lower() in (
                    "musicbrainz artist id",
                    "musicbrainz_artistid",
                    "musicbrainz album artist id",
                    "musicbrainz_albumartistid",
                ):
                    del audio.tags[key]
    audio.save()
elif ext in ("m4a", "mp4", "aac"):
    if audio.tags is None:
        audio.add_tags()
    if title:
        audio.tags["\xa9nam"] = [title]
    if artist or artists_list:
        display_artist = artist or "; ".join(artists_list)
        audio.tags["\xa9ART"] = [display_artist]
        audio.tags["soar"] = [artists_list[0] if artists_list else display_artist]
        for key in list(audio.tags.keys()):
            if key.lower() in (
                "----:com.apple.itunes:artists",
                "----:com.apple.itunes:artist_credit",
            ):
                del audio.tags[key]
        if artists_list:
            from mutagen.mp4 import MP4FreeForm
            audio.tags["----:com.apple.iTunes:ARTISTS"] = [
                MP4FreeForm(a.encode("utf-8")) for a in artists_list
            ]
    if bpm:
        audio.tags["tmpo"] = [int(bpm)]
    if album:
        audio.tags["\xa9alb"] = [album]
    if album_artist:
        audio.tags["aART"] = [album_artist]
        audio.tags["soaa"] = [album_artist]
        mp4_albumartist_aliases = {
            "----:com.apple.iTunes:ALBUMARTISTS".lower(),
            "----:com.apple.iTunes:ALBUM ARTIST".lower(),
            "----:com.apple.iTunes:ALBUM_ARTIST".lower(),
            "----:com.apple.iTunes:ALBUM_ARTISTS".lower(),
            "----:com.apple.iTunes:ALBUMARTIST_CREDIT".lower(),
        }
        for key in list(audio.tags.keys()):
            if key.lower() in mp4_albumartist_aliases:
                del audio.tags[key]
    if genre:
        audio.tags["\xa9gen"] = [genre]
    if mood:
        audio.tags["----:com.apple.iTunes:MOOD"] = [MP4FreeForm(mood.encode("utf-8"))]
    if year:
        audio.tags["\xa9day"] = [str(year)]
    if compilation is not None:
        audio.tags["cpil"] = bool(compilation)
    if clear_album_mbid:
        mp4_mbid_keys = {
            "----:com.apple.iTunes:MusicBrainz Album Id".lower(),
            "----:com.apple.iTunes:musicbrainz_albumid".lower(),
            "----:com.apple.iTunes:MUSICBRAINZ_ALBUMID".lower(),
            "----:com.apple.iTunes:MusicBrainz Album Artist Id".lower(),
            "----:com.apple.iTunes:musicbrainz_albumartistid".lower(),
            "----:com.apple.iTunes:MUSICBRAINZ_ALBUMARTISTID".lower(),
        }
        for key in list(audio.tags.keys()):
            if key.lower() in mp4_mbid_keys:
                del audio.tags[key]
    if clear_artist_mbid:
        mp4_artist_mbid_keys = {
            "----:com.apple.iTunes:MusicBrainz Artist Id".lower(),
            "----:com.apple.iTunes:musicbrainz_artistid".lower(),
            "----:com.apple.iTunes:MUSICBRAINZ_ARTISTID".lower(),
            "----:com.apple.iTunes:MusicBrainz Album Artist Id".lower(),
            "----:com.apple.iTunes:musicbrainz_albumartistid".lower(),
            "----:com.apple.iTunes:MUSICBRAINZ_ALBUMARTISTID".lower(),
        }
        for key in list(audio.tags.keys()):
            if key.lower() in mp4_artist_mbid_keys:
                del audio.tags[key]
    audio.save()
else:
    if audio.tags is None:
        audio.add_tags()
    if title:
        audio["title"] = [title]
    if artist or artists_list:
        display_artist = artist or "; ".join(artists_list)
        for key in list(audio.keys()):
            if key.strip().lower() in ("artist_credit", "artist_sort"):
                del audio[key]
        audio["artist"] = [display_artist]
        audio["artists"] = artists_list if artists_list else [display_artist]
        audio["artistsort"] = [artists_list[0] if artists_list else display_artist]
    if bpm:
        audio["bpm"] = [str(bpm)]
    if album:
        audio["album"] = [album]
    if album_artist:
        for key in list(audio.keys()):
            if key.strip().lower() in (
                "album artist",
                "album_artist",
                "album_artists",
                "albumartist_credit",
                "album_artist_sort",
            ):
                del audio[key]
        audio["albumartist"] = [album_artist]
        audio["albumartists"] = [album_artist]
        audio["albumartistsort"] = [album_artist]
    if genre:
        audio["genre"] = [genre]
    if mood:
        audio["mood"] = [mood]
    if year:
        audio["date"] = [str(year)]
    if compilation is not None:
        audio["compilation"] = ["1" if compilation else "0"]
    if clear_album_mbid:
        for key in list(audio.keys()):
            if key.strip().lower() in (
                "musicbrainz_albumid",
                "musicbrainz album id",
                "musicbrainz_albumartistid",
                "musicbrainz album artist id",
            ):
                del audio[key]
    if clear_artist_mbid:
        for key in list(audio.keys()):
            if key.strip().lower() in (
                "musicbrainz_artistid",
                "musicbrainz artist id",
                "musicbrainz_albumartistid",
                "musicbrainz album artist id",
            ):
                del audio[key]
    audio.save()

try:
    os.utime(path, None)
except OSError:
    pass
try:
    parent_dir = os.path.dirname(path)
    if parent_dir:
        os.utime(parent_dir, None)
except OSError:
    pass
"#;

#[derive(Debug, Default, Clone)]
pub struct CustomTagPatch<'a> {
    pub title: Option<&'a str>,
    pub artist: Option<&'a str>,
    pub artists_list: Option<&'a [String]>,
    pub bpm: Option<u32>,
    pub album: Option<&'a str>,
    pub album_artist: Option<&'a str>,
    pub genre: Option<&'a str>,
    pub mood: Option<&'a str>,
    pub year: Option<u32>,
    pub compilation: Option<bool>,
    pub clear_album_mbid: bool,
    pub clear_artist_mbid: bool,
}

pub fn split_multi_artists(raw: &str) -> Vec<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    const COMPOUND_BANDS: &[&str] = &[
        "tyler, the creator",
        "earth, wind & fire",
        "earth, wind and fire",
        "ac/dc",
        "simon & garfunkel",
        "simon and garfunkel",
        "florence + the machine",
        "florence and the machine",
        "above & beyond",
        "crosby, stills & nash",
        "peter, bjorn and john",
        "mumford & sons",
        "hall & oates",
        "of monsters and men",
        "tears for fears",
        "panic! at the disco",
        "foster the people",
        "black country, new road",
        "king gizzard & the lizard wizard",
    ];
    let lower = trimmed.to_lowercase();
    if COMPOUND_BANDS.iter().any(|b| *b == lower) {
        return vec![trimmed.to_string()];
    }

    // Normalize common multi-artist separators into a single canonical token
    let normalized = trimmed
        .replace(" | ", "\x1f")
        .replace('|', "\x1f")
        .replace(" / ", "\x1f")
        .replace("; ", "\x1f")
        .replace(';', "\x1f")
        .replace(", ", "\x1f")
        .replace(" feat. ", "\x1f")
        .replace(" Feat. ", "\x1f")
        .replace(" ft. ", "\x1f")
        .replace(" Ft. ", "\x1f")
        .replace(" featuring ", "\x1f")
        .replace(" × ", "\x1f")
        .replace(" vs. ", "\x1f");

    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for part in normalized.split('\x1f') {
        let clean = part.trim().trim_matches(|c| c == ',' || c == ';' || c == '/' || c == '|').trim();
        if clean.is_empty() {
            continue;
        }
        let key = clean.to_lowercase();
        if seen.insert(key) {
            out.push(clean.to_string());
        }
    }
    if out.is_empty() {
        vec![trimmed.to_string()]
    } else {
        out
    }
}

pub fn build_custom_tag_payload(path_str: &str, patch: &CustomTagPatch<'_>) -> serde_json::Value {
    serde_json::json!({
        "path": path_str,
        "title": patch.title,
        "artist": patch.artist,
        "artistsList": patch.artists_list,
        "bpm": patch.bpm,
        "album": patch.album,
        "albumArtist": patch.album_artist,
        "genre": patch.genre,
        "mood": patch.mood,
        "year": patch.year,
        "compilation": patch.compilation,
        "clearAlbumMbid": patch.clear_album_mbid,
        "clearArtistMbid": patch.clear_artist_mbid,
    })
}

/// Write a full patch of custom tags into an audio file via mutagen.
pub async fn write_custom_tag_patch(
    audio_path: &Path,
    patch: &CustomTagPatch<'_>,
) -> Result<(), String> {
    let Some(path_str) = audio_path.to_str() else {
        return Err("Non-UTF8 audio path".into());
    };
    let payload = build_custom_tag_payload(path_str, patch);
    let mut cmd = Command::new("python3");
    cmd.kill_on_drop(true)
        .args(["-c", MUTAGEN_CUSTOM_TAG_SCRIPT])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn python3 mutagen tagger: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(payload.to_string().as_bytes()).await;
    }
    let out = tokio::time::timeout(Duration::from_secs(15), child.wait_with_output())
        .await
        .map_err(|_| "Mutagen tagger timed out".to_string())?
        .map_err(|e| format!("Mutagen tagger wait failed: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!("Mutagen failed: {}", err.trim()));
    }
    Ok(())
}

/// Write specific tags (BPM, album, albumArtist, genre, year) into an audio file via mutagen.
pub async fn write_custom_tags(
    audio_path: &Path,
    bpm: Option<u32>,
    album: Option<&str>,
    album_artist: Option<&str>,
    genre: Option<&str>,
    year: Option<u32>,
) -> Result<(), String> {
    write_custom_tag_patch(
        audio_path,
        &CustomTagPatch {
            bpm,
            album,
            album_artist,
            genre,
            year,
            ..Default::default()
        },
    )
    .await
}

// ---------------------------------------------------------------------------
// Audio Forensics & Library Health (Picard v2)
// ---------------------------------------------------------------------------

const MAX_FORENSICS_TRACKS: usize = 50;
const MAX_FORENSICS_OUTPUT_BYTES: usize = 256 * 1024;
const FORENSICS_PROBE_TIMEOUT: Duration = Duration::from_secs(12);
const SUSPECT_UPSAMPLE_CUTOFF_HZ: u32 = 16_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LosslessPurity {
    TrueLossless,
    SuspectUpsample,
    LossyTranscode,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForensicsProbeInput {
    #[serde(default)]
    pub track_id: Option<String>,
    pub path: String,
    #[serde(default)]
    pub codec_ext: Option<String>,
    #[serde(default)]
    pub sample_rate_hz: Option<u32>,
    #[serde(default)]
    pub bitrate_kbps: Option<u32>,
    #[serde(default)]
    pub high_freq_rolloff_hz: Option<u32>,
    #[serde(default)]
    pub max_volume_db: Option<f32>,
    #[serde(default)]
    pub mean_volume_db: Option<f32>,
    #[serde(default)]
    pub clipped_samples: Option<u64>,
    #[serde(default)]
    pub incomplete_album: Option<bool>,
    #[serde(default)]
    pub duplicate_signature: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackForensicsReport {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_id: Option<String>,
    pub path: String,
    pub codec_ext: String,
    pub purity: LosslessPurity,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub high_freq_rolloff_hz: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_volume_db: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mean_volume_db: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clipped_samples: Option<u64>,
    pub clipping_alert: bool,
    pub dynamic_range_alert: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dynamic_range_db: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub incomplete_album: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duplicate_signature: Option<String>,
    pub warnings: Vec<String>,
    pub probe_backend: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForensicsSummary {
    pub total: usize,
    pub true_lossless: usize,
    pub suspect_upsample: usize,
    pub lossy_transcode: usize,
    pub unknown: usize,
    pub clipping_alerts: usize,
    pub incomplete_albums: usize,
    pub duplicates: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForensicsRequest {
    #[serde(default)]
    pub tracks: Vec<ForensicsTrackItem>,
    #[serde(default)]
    pub album_path: Option<String>,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ForensicsTrackItem {
    #[serde(default)]
    pub id: Option<String>,
    pub path: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub artist: Option<String>,
    #[serde(default)]
    pub expected_track_count: Option<usize>,
    #[serde(default)]
    pub actual_track_count: Option<usize>,
    #[serde(default)]
    pub sample_rate_hz: Option<u32>,
    #[serde(default)]
    pub bitrate_kbps: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForensicsResponse {
    pub reports: Vec<TrackForensicsReport>,
    pub summary: ForensicsSummary,
    pub ffmpeg_available: bool,
}

fn is_lossless_ext(ext: &str) -> bool {
    matches!(
        ext,
        "flac" | "alac" | "wav" | "aiff" | "aif" | "wv" | "ape" | "dsf" | "dff"
    )
}

fn is_lossy_ext(ext: &str) -> bool {
    matches!(
        ext,
        "mp3" | "opus" | "ogg" | "m4a" | "aac" | "wma" | "webm"
    )
}

fn is_supported_audio_ext(ext: &str) -> bool {
    is_lossless_ext(ext) || is_lossy_ext(ext)
}

fn extract_ext(path: &str, explicit: Option<&str>) -> String {
    if let Some(e) = explicit {
        let norm = e.trim().trim_start_matches('.').to_ascii_lowercase();
        if !norm.is_empty() {
            return norm;
        }
    }
    Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default()
}

/// Pure, deterministic classifier for audio forensics reports.
pub fn classify_forensics_report(
    input: &ForensicsProbeInput,
    probe_backend: &str,
) -> TrackForensicsReport {
    let codec_ext = extract_ext(&input.path, input.codec_ext.as_deref());
    let mut warnings = Vec::new();

    let purity = if is_lossless_ext(&codec_ext) {
        match input.high_freq_rolloff_hz {
            Some(hz) if hz < SUSPECT_UPSAMPLE_CUTOFF_HZ => {
                warnings.push(format!(
                    "High-frequency roll-off at {} Hz (< 16 kHz shelf) suggests an upsampled lossy source",
                    hz
                ));
                LosslessPurity::SuspectUpsample
            }
            Some(_) => LosslessPurity::TrueLossless,
            None => {
                warnings.push(
                    "Spectral cutoff could not be verified (ffmpeg unavailable or insufficient audio)"
                        .to_string(),
                );
                LosslessPurity::Unknown
            }
        }
    } else if is_lossy_ext(&codec_ext) {
        LosslessPurity::LossyTranscode
    } else {
        LosslessPurity::Unknown
    };

    let peak_clipping = input
        .max_volume_db
        .map(|v| v.is_finite() && v >= 0.0)
        .unwrap_or(false);
    let sample_clipping = input.clipped_samples.map(|c| c > 0).unwrap_or(false);
    let clipping_alert = peak_clipping || sample_clipping;
    if peak_clipping {
        if let Some(peak) = input.max_volume_db {
            warnings.push(format!(
                "True/sample peak reached {:.1} dBFS (>= 0.0 dBFS clipping risk)",
                peak
            ));
        }
    }
    if sample_clipping {
        if let Some(count) = input.clipped_samples {
            warnings.push(format!("Detected {count} clipped sample(s)"));
        }
    }

    let dynamic_range_db = match (input.max_volume_db, input.mean_volume_db) {
        (Some(mx), Some(mn)) if mx.is_finite() && mn.is_finite() => {
            let crest = (mx - mn).max(0.0);
            Some((crest * 10.0).round() / 10.0)
        }
        _ => None,
    };
    let dynamic_range_alert = dynamic_range_db.map(|dr| dr < 5.0).unwrap_or(false);
    if dynamic_range_alert {
        if let Some(dr) = dynamic_range_db {
            warnings.push(format!(
                "Compressed dynamic range crest factor ({dr:.1} dB < 5.0 dB)"
            ));
        }
    }

    if input.incomplete_album == Some(true) {
        warnings.push("Album track count appears incomplete".to_string());
    }
    if input.duplicate_signature.is_some() {
        warnings.push("Potential duplicate track detected".to_string());
    }

    TrackForensicsReport {
        track_id: input.track_id.clone(),
        path: input.path.clone(),
        codec_ext,
        purity,
        high_freq_rolloff_hz: input.high_freq_rolloff_hz,
        max_volume_db: input.max_volume_db,
        mean_volume_db: input.mean_volume_db,
        clipped_samples: input.clipped_samples,
        clipping_alert,
        dynamic_range_alert,
        dynamic_range_db,
        incomplete_album: input.incomplete_album,
        duplicate_signature: input.duplicate_signature.clone(),
        warnings,
        probe_backend: probe_backend.to_string(),
    }
}

/// Strictly resolves a track or album path jailed inside `music_dir`.
/// Rejects null bytes, `..` traversal components, Windows prefixes, `.gamify_trash`,
/// and symlinks escaping `music_dir`.
pub fn resolve_safe_forensics_path(
    music_dir: &Path,
    raw_rel: &str,
    allow_dir: bool,
) -> Result<PathBuf, (StatusCode, String)> {
    let trimmed = raw_rel.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err((
            StatusCode::BAD_REQUEST,
            "Empty or invalid path for forensics".into(),
        ));
    }

    // Reject explicit parent-dir traversal or prefix components before touching disk.
    let raw_path = Path::new(trimmed);
    if raw_path
        .components()
        .any(|c| matches!(c, Component::ParentDir | Component::Prefix(_)))
    {
        return Err((
            StatusCode::BAD_REQUEST,
            "Path traversal is not permitted".into(),
        ));
    }

    let root = std::fs::canonicalize(music_dir).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Could not resolve music directory: {e}"),
        )
    })?;

    // If caller supplied an absolute path, only allow it when it literally lives inside `root`
    // or carries the conventional Navidrome `/music/...` container prefix.
    let mut candidates: Vec<String> = Vec::new();
    if raw_path.is_absolute() {
        if let Ok(rel_inside_root) = raw_path.strip_prefix(&root) {
            if let Some(s) = rel_inside_root.to_str() {
                candidates.push(s.to_string());
            }
        } else if let Some(rest) = trimmed.strip_prefix("/music/") {
            candidates.push(rest.to_string());
        } else if let Some(root_name) = root.file_name().and_then(|n| n.to_str()) {
            let mid = format!("/{root_name}/");
            if let Some(idx) = trimmed.find(&mid) {
                candidates.push(trimmed[idx + mid.len()..].to_string());
            } else {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "Absolute path outside music directory is not permitted".into(),
                ));
            }
        } else {
            return Err((
                StatusCode::BAD_REQUEST,
                "Absolute path outside music directory is not permitted".into(),
            ));
        }
    } else {
        candidates.push(trimmed.to_string());
        if let Some(rest) = trimmed.strip_prefix("music/") {
            candidates.push(rest.to_string());
        }
        if let Some(root_name) = root.file_name().and_then(|n| n.to_str()) {
            let prefix = format!("{root_name}/");
            if let Some(rest) = trimmed.strip_prefix(&prefix) {
                candidates.push(rest.to_string());
            }
        }
    }

    for cand in candidates {
        let rel = Path::new(&cand);
        if rel.components().any(|comp| {
            matches!(
                comp,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        }) {
            return Err((
                StatusCode::BAD_REQUEST,
                "Path traversal is not permitted".into(),
            ));
        }
        let full = root.join(rel);
        let Ok(canon) = std::fs::canonicalize(&full) else {
            continue;
        };
        if !canon.starts_with(&root) {
            return Err((
                StatusCode::BAD_REQUEST,
                "Resolved path escaped music directory".into(),
            ));
        }
        if canon
            .strip_prefix(&root)
            .ok()
            .and_then(|r| r.components().next())
            .map(|c| c.as_os_str() == ".gamify_trash")
            .unwrap_or(false)
        {
            return Err((
                StatusCode::BAD_REQUEST,
                "Cannot inspect files inside .gamify_trash".into(),
            ));
        }
        if !allow_dir && !canon.is_file() {
            return Err((
                StatusCode::BAD_REQUEST,
                "Target path must be a regular audio file".into(),
            ));
        }
        if allow_dir && !(canon.is_file() || canon.is_dir()) {
            return Err((
                StatusCode::BAD_REQUEST,
                "Target path must be a regular file or directory".into(),
            ));
        }
        return Ok(canon);
    }

    Err((
        StatusCode::NOT_FOUND,
        format!("Audio path not found inside music_dir: '{trimmed}'"),
    ))
}

fn parse_volumedetect_db(stderr: &str, key: &str) -> Option<f32> {
    for line in stderr.lines() {
        if let Some(idx) = line.find(key) {
            let tail = line[idx + key.len()..].trim();
            let token = tail.split_whitespace().next()?;
            if let Ok(val) = token.parse::<f32>() {
                if val.is_finite() {
                    return Some(val);
                }
            }
        }
    }
    None
}

fn parse_volumedetect_output(stderr: &str) -> (Option<f32>, Option<f32>) {
    (
        parse_volumedetect_db(stderr, "max_volume:"),
        parse_volumedetect_db(stderr, "mean_volume:"),
    )
}

async fn run_ffmpeg_volumedetect(path: &Path, filter: &str) -> Option<(Option<f32>, Option<f32>)> {
    let mut cmd = Command::new("ffmpeg");
    cmd.kill_on_drop(true)
        .args(["-v", "info", "-nostdin", "-t", "45", "-i"])
        .arg(path)
        .args(["-vn", "-af", filter, "-f", "null", "-"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());

    let out = tokio::time::timeout(FORENSICS_PROBE_TIMEOUT, cmd.output())
        .await
        .ok()?
        .ok()?;
    let slice_len = out.stderr.len().min(MAX_FORENSICS_OUTPUT_BYTES);
    let stderr = String::from_utf8_lossy(&out.stderr[..slice_len]);
    let parsed = parse_volumedetect_output(&stderr);
    if parsed.0.is_none() && parsed.1.is_none() {
        return None;
    }
    Some(parsed)
}

async fn probe_audio_forensics_ffmpeg(
    canon_path: &Path,
    codec_ext: &str,
) -> (Option<f32>, Option<f32>, Option<u32>, &'static str) {
    let Some((max_db, mean_db)) = run_ffmpeg_volumedetect(canon_path, "volumedetect").await else {
        return (None, None, None, "unavailable");
    };

    // Only run spectral shelf probes on lossless containers to keep batch probes fast.
    let rolloff_hz = if is_lossless_ext(codec_ext) {
        let is_audible = mean_db.map(|m| m > -60.0).unwrap_or(false);
        if !is_audible {
            None
        } else if let Some((hp16_max, _)) =
            run_ffmpeg_volumedetect(canon_path, "highpass=f=16000,volumedetect").await
        {
            let full_max = max_db.unwrap_or(-20.0);
            let shelf_below_16k = hp16_max
                .map(|m| m <= -65.0 || (full_max - m) >= 42.0)
                .unwrap_or(true);
            if shelf_below_16k {
                Some(15_000)
            } else if let Some((hp19_max, _)) =
                run_ffmpeg_volumedetect(canon_path, "highpass=f=19000,volumedetect").await
            {
                let has_above_19k = hp19_max
                    .map(|m| m > -65.0 && (full_max - m) < 42.0)
                    .unwrap_or(false);
                Some(if has_above_19k { 20_500 } else { 18_000 })
            } else {
                Some(18_000)
            }
        } else {
            None
        }
    } else {
        None
    };

    (max_db, mean_db, rolloff_hz, "ffmpeg_volumedetect")
}

/// `POST /api/v1/library/forensics`
/// Runs bounded, read-only spectral purity and clipping/DR forensics for files jailed inside `music_dir`.
pub async fn analyze_library_forensics(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ForensicsRequest>,
) -> Result<Json<ForensicsResponse>, (StatusCode, String)> {
    state.auth.verify_navidrome_user(&headers).await?;

    let mut targets: Vec<(ForensicsTrackItem, PathBuf)> = Vec::new();

    if let Some(ref album_path) = req.album_path {
        let canon = resolve_safe_forensics_path(&state.music_dir, album_path, true)?;
        let root = std::fs::canonicalize(&state.music_dir).map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Could not resolve music directory: {e}"),
            )
        })?;
        if canon.is_dir() {
            let mut entries = tokio::fs::read_dir(&canon).await.map_err(|e| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("Failed to read album directory: {e}"),
                )
            })?;
            while let Ok(Some(entry)) = entries.next_entry().await {
                if targets.len() >= MAX_FORENSICS_TRACKS {
                    break;
                }
                let p = entry.path();
                if let Ok(file_canon) = std::fs::canonicalize(&p) {
                    if !file_canon.starts_with(&root) || !file_canon.is_file() {
                        continue;
                    }
                    let ext = file_canon
                        .extension()
                        .and_then(|e| e.to_str())
                        .map(|s| s.to_ascii_lowercase())
                        .unwrap_or_default();
                    if is_supported_audio_ext(&ext) {
                        let rel = file_canon
                            .strip_prefix(&root)
                            .ok()
                            .and_then(|r| r.to_str())
                            .unwrap_or("")
                            .to_string();
                        targets.push((
                            ForensicsTrackItem {
                                id: None,
                                path: rel,
                                title: None,
                                artist: None,
                                expected_track_count: None,
                                actual_track_count: None,
                                sample_rate_hz: None,
                                bitrate_kbps: None,
                            },
                            file_canon,
                        ));
                    }
                }
            }
        } else {
            targets.push((
                ForensicsTrackItem {
                    id: None,
                    path: album_path.clone(),
                    title: None,
                    artist: None,
                    expected_track_count: None,
                    actual_track_count: None,
                    sample_rate_hz: None,
                    bitrate_kbps: None,
                },
                canon,
            ));
        }
    }

    for item in req.tracks.into_iter().take(MAX_FORENSICS_TRACKS) {
        if targets.len() >= MAX_FORENSICS_TRACKS {
            break;
        }
        let canon = resolve_safe_forensics_path(&state.music_dir, &item.path, false)?;
        targets.push((item, canon));
    }

    // Build duplicate signature hints from file size+ext or normalized artist|title
    let mut sig_counts: HashMap<String, usize> = HashMap::new();
    let mut target_sigs: Vec<Option<String>> = Vec::with_capacity(targets.len());
    for (item, canon) in &targets {
        let sig = if let (Some(a), Some(t)) = (&item.artist, &item.title) {
            let norm = format!(
                "{}|{}",
                a.trim().to_ascii_lowercase(),
                t.trim().to_ascii_lowercase()
            );
            if norm != "|" {
                Some(norm)
            } else {
                None
            }
        } else {
            let ext = extract_ext(&item.path, None);
            std::fs::metadata(canon)
                .ok()
                .map(|m| format!("{ext}:{}", m.len()))
        };
        if let Some(ref s) = sig {
            *sig_counts.entry(s.clone()).or_insert(0) += 1;
        }
        target_sigs.push(sig);
    }

    let mut reports = Vec::with_capacity(targets.len());
    let mut summary = ForensicsSummary::default();
    let mut ffmpeg_available = false;

    for ((item, canon), sig_opt) in targets.into_iter().zip(target_sigs.into_iter()) {
        let ext = extract_ext(canon.to_str().unwrap_or(&item.path), None);
        let (max_volume_db, mean_volume_db, high_freq_rolloff_hz, backend) =
            probe_audio_forensics_ffmpeg(&canon, &ext).await;
        if backend != "unavailable" {
            ffmpeg_available = true;
        }

        let incomplete_album = match (item.expected_track_count, item.actual_track_count) {
            (Some(exp), Some(act)) if exp > 0 => Some(act < exp),
            _ => None,
        };
        let duplicate_signature =
            sig_opt.filter(|s| sig_counts.get(s).copied().unwrap_or(0) > 1);

        let report = classify_forensics_report(
            &ForensicsProbeInput {
                track_id: item.id,
                path: item.path,
                codec_ext: Some(ext),
                sample_rate_hz: item.sample_rate_hz,
                bitrate_kbps: item.bitrate_kbps,
                high_freq_rolloff_hz,
                max_volume_db,
                mean_volume_db,
                clipped_samples: None,
                incomplete_album,
                duplicate_signature,
            },
            backend,
        );

        summary.total += 1;
        match report.purity {
            LosslessPurity::TrueLossless => summary.true_lossless += 1,
            LosslessPurity::SuspectUpsample => summary.suspect_upsample += 1,
            LosslessPurity::LossyTranscode => summary.lossy_transcode += 1,
            LosslessPurity::Unknown => summary.unknown += 1,
        }
        if report.clipping_alert {
            summary.clipping_alerts += 1;
        }
        if report.incomplete_album == Some(true) {
            summary.incomplete_albums += 1;
        }
        if report.duplicate_signature.is_some() {
            summary.duplicates += 1;
        }
        reports.push(report);
    }

    Ok(Json(ForensicsResponse {
        reports,
        summary,
        ffmpeg_available,
    }))
}

// ---------------------------------------------------------------------------
// Long-Listen Track Break Detection (Embedded Chapters + FFmpeg SilenceDetect)
// ---------------------------------------------------------------------------

const TRACK_BREAKS_FFPROBE_TIMEOUT: Duration = Duration::from_secs(10);
const TRACK_BREAKS_FFMPEG_TIMEOUT: Duration = Duration::from_secs(25);
const MAX_TRACK_BREAKS_OUTPUT_BYTES: usize = 512 * 1024;
const MAX_TRACK_BREAKS_CACHE_ENTRIES: usize = 256;
const CHAPTER_MIN_START_SEC: f64 = 5.0;
const SILENCE_MIN_BREAK_SEC: f64 = 10.0;
const SILENCE_MIN_SPACING_SEC: f64 = 20.0;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackBreaksRequest {
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrackBreaksResponse {
    pub path: String,
    pub source: String,
    pub breaks_sec: Vec<f64>,
    pub cached: bool,
}

#[derive(Debug, Clone)]
struct CachedTrackBreaks {
    source: String,
    breaks_sec: Vec<f64>,
}

#[derive(Debug, Default)]
struct TrackBreaksCache {
    entries: HashMap<(PathBuf, u64), CachedTrackBreaks>,
    order: VecDeque<(PathBuf, u64)>,
}

impl TrackBreaksCache {
    fn get(&self, key: &(PathBuf, u64)) -> Option<CachedTrackBreaks> {
        self.entries.get(key).cloned()
    }

    fn insert(&mut self, key: (PathBuf, u64), value: CachedTrackBreaks) {
        if self.entries.contains_key(&key) {
            self.entries.insert(key, value);
            return;
        }
        while self.entries.len() >= MAX_TRACK_BREAKS_CACHE_ENTRIES {
            if let Some(oldest) = self.order.pop_front() {
                self.entries.remove(&oldest);
            } else {
                break;
            }
        }
        self.order.push_back(key.clone());
        self.entries.insert(key, value);
    }
}

fn track_breaks_cache() -> &'static StdMutex<TrackBreaksCache> {
    static CACHE: OnceLock<StdMutex<TrackBreaksCache>> = OnceLock::new();
    CACHE.get_or_init(|| StdMutex::new(TrackBreaksCache::default()))
}

fn file_mtime_secs(path: &Path) -> u64 {
    std::fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

async fn read_bounded_stream<R: AsyncRead + Unpin>(mut reader: R, max_bytes: usize) -> Vec<u8> {
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if out.len() < max_bytes {
                    let remaining = max_bytes - out.len();
                    out.extend_from_slice(&buf[..n.min(remaining)]);
                }
            }
        }
    }
    out
}

/// Parses `ffprobe -v quiet -print_format json -show_chapters` JSON output into
/// sorted, deduplicated chapter start timestamps (`> 5.0s`).
pub fn parse_ffprobe_chapters_json(raw_json: &str) -> Vec<f64> {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(raw_json) else {
        return Vec::new();
    };
    let Some(chapters) = val.get("chapters").and_then(|c| c.as_array()) else {
        return Vec::new();
    };

    let mut raw_starts: Vec<f64> = Vec::new();
    for ch in chapters {
        let parsed = ch.get("start_time").and_then(|v| {
            v.as_f64()
                .or_else(|| v.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
        });
        if let Some(sec) = parsed {
            if sec.is_finite() && sec > CHAPTER_MIN_START_SEC {
                raw_starts.push((sec * 100.0).round() / 100.0);
            }
        }
    }

    raw_starts.sort_by(|a, b| a.total_cmp(b));
    let mut breaks: Vec<f64> = Vec::with_capacity(raw_starts.len());
    for sec in raw_starts {
        if let Some(&last) = breaks.last() {
            if (sec - last).abs() < 0.5 {
                continue;
            }
        }
        breaks.push(sec);
    }
    breaks
}

/// Parses `ffmpeg -af silencedetect=noise=-35dB:d=0.8` stderr output into
/// sorted, deduplicated `silence_end` break timestamps (`>= 10.0s`, spaced `>= 20.0s` apart).
pub fn parse_ffmpeg_silence_breaks(stderr: &str) -> Vec<f64> {
    let mut raw_breaks: Vec<f64> = Vec::new();
    for line in stderr.lines() {
        if let Some(idx) = line.find("silence_end:") {
            let tail = line[idx + "silence_end:".len()..].trim_start();
            let token = tail
                .split(|c: char| c.is_whitespace() || c == '|' || c == ',')
                .next()
                .unwrap_or("");
            if let Ok(sec) = token.parse::<f64>() {
                if sec.is_finite() && sec >= SILENCE_MIN_BREAK_SEC {
                    raw_breaks.push((sec * 100.0).round() / 100.0);
                }
            }
        }
    }

    raw_breaks.sort_by(|a, b| a.total_cmp(b));
    let mut breaks: Vec<f64> = Vec::new();
    for sec in raw_breaks {
        if let Some(&last) = breaks.last() {
            if sec - last < SILENCE_MIN_SPACING_SEC {
                continue;
            }
        }
        breaks.push(sec);
    }
    breaks
}

async fn probe_embedded_chapters(path: &Path) -> Option<Vec<f64>> {
    let mut cmd = Command::new("ffprobe");
    cmd.kill_on_drop(true)
        .args(["-v", "quiet", "-print_format", "json", "-show_chapters"])
        .arg(path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());

    let mut child = cmd.spawn().ok()?;
    let stdout = child.stdout.take()?;

    let res = tokio::time::timeout(TRACK_BREAKS_FFPROBE_TIMEOUT, async {
        let bytes = read_bounded_stream(stdout, MAX_TRACK_BREAKS_OUTPUT_BYTES).await;
        let status = child.wait().await;
        (bytes, status)
    })
    .await
    .ok()?;

    let (bytes, status) = res;
    if !status.ok().map(|s| s.success()).unwrap_or(false) {
        return None;
    }
    let text = String::from_utf8_lossy(&bytes);
    Some(parse_ffprobe_chapters_json(&text))
}

async fn probe_silence_breaks(path: &Path) -> Option<Vec<f64>> {
    let mut cmd = Command::new("ffmpeg");
    cmd.kill_on_drop(true)
        .args(["-nostdin", "-hide_banner", "-nostats", "-i"])
        .arg(path)
        .args([
            "-vn",
            "-af",
            "silencedetect=noise=-35dB:d=0.8",
            "-f",
            "null",
            "-",
        ])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());

    let mut child = cmd.spawn().ok()?;
    let stderr = child.stderr.take()?;

    let res = tokio::time::timeout(TRACK_BREAKS_FFMPEG_TIMEOUT, async {
        let bytes = read_bounded_stream(stderr, MAX_TRACK_BREAKS_OUTPUT_BYTES).await;
        let status = child.wait().await;
        (bytes, status)
    })
    .await
    .ok()?;

    let (bytes, status) = res;
    let _ = status.ok()?;
    let text = String::from_utf8_lossy(&bytes);
    Some(parse_ffmpeg_silence_breaks(&text))
}

/// `POST /api/v1/library/track-breaks`
/// Detects chapter or silence-gap break timestamps for long-listen tracks jailed inside `music_dir`.
pub async fn detect_track_breaks(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<TrackBreaksRequest>,
) -> Result<Json<TrackBreaksResponse>, (StatusCode, String)> {
    state.auth.verify_navidrome_user(&headers).await?;

    let canon = resolve_safe_forensics_path(&state.music_dir, &req.path, false)?;
    let mtime_secs = file_mtime_secs(&canon);
    let cache_key = (canon.clone(), mtime_secs);

    if let Ok(cache) = track_breaks_cache().lock() {
        if let Some(hit) = cache.get(&cache_key) {
            return Ok(Json(TrackBreaksResponse {
                path: req.path,
                source: hit.source,
                breaks_sec: hit.breaks_sec,
                cached: true,
            }));
        }
    }

    // Step 1: Fast embedded chapter probe via ffprobe (10s timeout)
    if let Some(chapters) = probe_embedded_chapters(&canon).await {
        if !chapters.is_empty() {
            if let Ok(mut cache) = track_breaks_cache().lock() {
                cache.insert(
                    cache_key,
                    CachedTrackBreaks {
                        source: "chapters".to_string(),
                        breaks_sec: chapters.clone(),
                    },
                );
            }
            return Ok(Json(TrackBreaksResponse {
                path: req.path,
                source: "chapters".to_string(),
                breaks_sec: chapters,
                cached: false,
            }));
        }
    }

    // Step 2: Fallback silence detection via ffmpeg silencedetect (25s timeout)
    let (source, breaks_sec, should_cache) = match probe_silence_breaks(&canon).await {
        Some(breaks) if !breaks.is_empty() => ("silence".to_string(), breaks, true),
        Some(_) => ("none".to_string(), Vec::new(), true),
        None => ("none".to_string(), Vec::new(), false),
    };

    if should_cache {
        if let Ok(mut cache) = track_breaks_cache().lock() {
            cache.insert(
                cache_key,
                CachedTrackBreaks {
                    source: source.clone(),
                    breaks_sec: breaks_sec.clone(),
                },
            );
        }
    }

    Ok(Json(TrackBreaksResponse {
        path: req.path,
        source,
        breaks_sec,
        cached: false,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_tag_splits_genres_and_moods_and_ignores_noise() {
        let mut genres = Vec::new();
        let mut moods = Vec::new();
        for tag in [
            "synthwave",
            "dreamy",
            "seen live",
            "2024",
            "Melancholic",
            "indie pop",
            "energetic",
        ] {
            classify_tag(tag, &mut genres, &mut moods);
        }
        assert_eq!(genres, vec!["Synthwave", "Indie Pop"]);
        assert_eq!(moods, vec!["Dreamy", "Melancholic", "Energetic"]);
    }

    #[test]
    fn clean_query_helpers_strip_youtube_suffixes() {
        assert_eq!(
            clean_query_title("Midnight City (Official Music Video)"),
            "Midnight City"
        );
        assert_eq!(clean_query_artist("M83 - Topic"), "M83");
    }

    #[test]
    fn forensics_rejects_path_traversal_and_escapes() {
        let tmp = tempfile::TempDir::new().unwrap();
        let music_dir = tmp.path().join("music");
        let outside = tmp.path().join("secret.flac");
        std::fs::create_dir_all(&music_dir).unwrap();
        std::fs::write(&outside, b"secret").unwrap();
        let good = music_dir.join("artist").join("album").join("track.flac");
        std::fs::create_dir_all(good.parent().unwrap()).unwrap();
        std::fs::write(&good, b"flac").unwrap();

        assert!(resolve_safe_forensics_path(&music_dir, "../secret.flac", false).is_err());
        assert!(resolve_safe_forensics_path(&music_dir, "artist/../../secret.flac", false).is_err());
        assert!(
            resolve_safe_forensics_path(&music_dir, outside.to_str().unwrap(), false).is_err()
        );
        assert!(resolve_safe_forensics_path(&music_dir, ".gamify_trash/old.flac", false).is_err());
        assert!(resolve_safe_forensics_path(&music_dir, "bad\0path.flac", false).is_err());

        #[cfg(unix)]
        {
            let link = music_dir.join("escape.flac");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            assert!(resolve_safe_forensics_path(&music_dir, "escape.flac", false).is_err());
        }

        let ok = resolve_safe_forensics_path(&music_dir, "artist/album/track.flac", false).unwrap();
        assert_eq!(ok, std::fs::canonicalize(&good).unwrap());
    }

    #[test]
    fn forensics_classifies_fake_flac_upsample() {
        let report = classify_forensics_report(
            &ForensicsProbeInput {
                track_id: Some("t1".into()),
                path: "artist/song.flac".into(),
                codec_ext: Some("flac".into()),
                sample_rate_hz: Some(44_100),
                bitrate_kbps: Some(900),
                high_freq_rolloff_hz: Some(15_200),
                max_volume_db: Some(-1.2),
                mean_volume_db: Some(-12.4),
                clipped_samples: Some(0),
                incomplete_album: Some(false),
                duplicate_signature: None,
            },
            "ffmpeg_volumedetect",
        );
        assert_eq!(report.purity, LosslessPurity::SuspectUpsample);
        assert!(!report.clipping_alert);
        assert!(!report.dynamic_range_alert);
        assert!(report
            .warnings
            .iter()
            .any(|w| w.contains("upsampled") || w.contains("16 kHz")));
    }

    #[test]
    fn forensics_classifies_true_lossless_and_lossy() {
        let lossless = classify_forensics_report(
            &ForensicsProbeInput {
                track_id: Some("t2".into()),
                path: "artist/pure.flac".into(),
                codec_ext: Some("flac".into()),
                sample_rate_hz: Some(96_000),
                bitrate_kbps: Some(2400),
                high_freq_rolloff_hz: Some(20_500),
                max_volume_db: Some(-0.8),
                mean_volume_db: Some(-14.0),
                clipped_samples: Some(0),
                incomplete_album: None,
                duplicate_signature: None,
            },
            "ffmpeg_volumedetect",
        );
        assert_eq!(lossless.purity, LosslessPurity::TrueLossless);
        assert!(!lossless.clipping_alert);
        assert_eq!(lossless.dynamic_range_db, Some(13.2));

        let lossy = classify_forensics_report(
            &ForensicsProbeInput {
                track_id: Some("t3".into()),
                path: "artist/track.mp3".into(),
                codec_ext: Some("mp3".into()),
                sample_rate_hz: Some(44_100),
                bitrate_kbps: Some(320),
                high_freq_rolloff_hz: None,
                max_volume_db: Some(-2.0),
                mean_volume_db: Some(-12.0),
                clipped_samples: None,
                incomplete_album: None,
                duplicate_signature: None,
            },
            "ffmpeg_volumedetect",
        );
        assert_eq!(lossy.purity, LosslessPurity::LossyTranscode);
    }

    #[test]
    fn forensics_flags_clipping_and_low_dynamic_range() {
        let report = classify_forensics_report(
            &ForensicsProbeInput {
                track_id: Some("t4".into()),
                path: "artist/loud.wav".into(),
                codec_ext: Some("wav".into()),
                sample_rate_hz: Some(44_100),
                bitrate_kbps: Some(1411),
                high_freq_rolloff_hz: Some(20_500),
                max_volume_db: Some(0.0),
                mean_volume_db: Some(-4.1),
                clipped_samples: Some(42),
                incomplete_album: Some(true),
                duplicate_signature: Some("wav:12345".into()),
            },
            "ffmpeg_volumedetect",
        );
        assert_eq!(report.purity, LosslessPurity::TrueLossless);
        assert!(report.clipping_alert);
        assert!(report.dynamic_range_alert);
        assert_eq!(report.incomplete_album, Some(true));
        assert_eq!(report.duplicate_signature.as_deref(), Some("wav:12345"));
    }

    #[test]
    fn parses_ffmpeg_volumedetect_output() {
        let sample = "\
[Parsed_volumedetect_0 @ 0x55] n_samples: 88200
[Parsed_volumedetect_0 @ 0x55] mean_volume: -14.3 dB
[Parsed_volumedetect_0 @ 0x55] max_volume: -0.2 dB
";
        let (max_db, mean_db) = parse_volumedetect_output(sample);
        assert_eq!(max_db, Some(-0.2));
        assert_eq!(mean_db, Some(-14.3));
    }

    #[test]
    fn mutagen_custom_tag_script_overwrites_albumartists_and_cleans_aliases() {
        // Verify Vorbis / FLAC / Opus handling
        assert!(MUTAGEN_CUSTOM_TAG_SCRIPT.contains(r#"audio["albumartist"] = [album_artist]"#));
        assert!(MUTAGEN_CUSTOM_TAG_SCRIPT.contains(r#"audio["albumartists"] = [album_artist]"#));
        assert!(MUTAGEN_CUSTOM_TAG_SCRIPT.contains(r#"audio["albumartistsort"] = [album_artist]"#));
        for alias in [
            "album artist",
            "album_artist",
            "album_artists",
            "albumartist_credit",
            "album_artist_sort",
            "musicbrainz_albumartistid",
        ] {
            assert!(
                MUTAGEN_CUSTOM_TAG_SCRIPT.contains(alias),
                "missing Vorbis alias/mbid key in MUTAGEN_CUSTOM_TAG_SCRIPT: {alias}"
            );
        }

        // Verify ID3 / MP3 handling
        assert!(MUTAGEN_CUSTOM_TAG_SCRIPT.contains(r#""albumartists""#));
        assert!(MUTAGEN_CUSTOM_TAG_SCRIPT.contains(r#""musicbrainz album artist id""#));

        // Verify MP4 / M4A handling
        assert!(MUTAGEN_CUSTOM_TAG_SCRIPT.contains("----:com.apple.iTunes:ALBUMARTISTS"));
        assert!(MUTAGEN_CUSTOM_TAG_SCRIPT.contains("----:com.apple.iTunes:ALBUM ARTIST"));
        assert!(MUTAGEN_CUSTOM_TAG_SCRIPT.contains("----:com.apple.iTunes:MusicBrainz Album Artist Id"));

        // If python3 is available, syntax-check and execute the script against mocked Vorbis, MP3, and MP4 tags
        let py_check = std::process::Command::new("python3")
            .args(["-c", "import ast, sys; ast.parse(sys.stdin.read())"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .spawn();
        if let Ok(mut child) = py_check {
            use std::io::Write;
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(MUTAGEN_CUSTOM_TAG_SCRIPT.as_bytes());
            }
            let out = child.wait_with_output().unwrap();
            assert!(
                out.status.success(),
                "MUTAGEN_CUSTOM_TAG_SCRIPT has invalid Python syntax: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        }

        // End-to-end execution test with in-memory mock mutagen module (works even without system mutagen installed)
        let harness = r#"
import io, json, sys, types

script = sys.stdin.read()

class DummyFrame:
    def __init__(self, encoding=3, text=None, desc=""):
        self.encoding = encoding
        self.text = text
        self.desc = desc

class FakeID3(dict):
    def delall(self, key):
        for k in list(self.keys()):
            if k == key or k.startswith(key + ":"):
                del self[k]
    def add(self, frame):
        self[frame.__class__.__name__] = frame

class FakeTags(dict):
    pass

class FakeAudio(dict):
    def __init__(self, tags=None):
        super().__init__()
        self.tags = tags if tags is not None else FakeTags()
        self.saved = False
    def add_tags(self):
        self.tags = FakeTags()
    def save(self):
        self.saved = True

mutagen_mod = types.ModuleType("mutagen")
id3_mod = types.ModuleType("mutagen.id3")
mp4_mod = types.ModuleType("mutagen.mp4")

for cls_name in ("TBPM", "TALB", "TPE1", "TPE2", "TSO2", "TSOP", "TIT2", "TCON", "TMOO", "TDRC", "TCMP"):
    setattr(id3_mod, cls_name, type(cls_name, (DummyFrame,), {}))
mp4_mod.MP4FreeForm = lambda b: b

sys.modules["mutagen"] = mutagen_mod
sys.modules["mutagen.id3"] = id3_mod
sys.modules["mutagen.mp4"] = mp4_mod

def run_case(path, fake_audio, payload):
    mutagen_mod.File = lambda p: fake_audio
    old_stdin = sys.stdin
    try:
        sys.stdin = io.StringIO(json.dumps(payload))
        exec(compile(script, "<MUTAGEN_CUSTOM_TAG_SCRIPT>", "exec"), {})
    finally:
        sys.stdin = old_stdin
    assert fake_audio.saved

# 1. Vorbis / FLAC / Opus case
vorbis = FakeAudio()
vorbis["ALBUM ARTIST"] = ["Stale A"]
vorbis["album_artist"] = ["Stale B"]
vorbis["ALBUM_ARTISTS"] = ["Stale C"]
vorbis["albumartist_credit"] = ["Stale D"]
vorbis["Album_Artist_Sort"] = ["Stale E"]
vorbis["albumartists"] = ["Stale Multi 1", "Stale Multi 2"]
vorbis["musicbrainz_albumid"] = ["mb-alb-1"]
vorbis["musicbrainz_albumartistid"] = ["mb-aa-1"]
run_case("track.opus", vorbis, {
    "path": "track.opus",
    "albumArtist": "Unified Artist",
    "clearAlbumMbid": True,
})
assert vorbis["albumartist"] == ["Unified Artist"]
assert vorbis["albumartists"] == ["Unified Artist"]
assert vorbis["albumartistsort"] == ["Unified Artist"]
for stale in ("ALBUM ARTIST", "album_artist", "ALBUM_ARTISTS", "albumartist_credit", "Album_Artist_Sort", "musicbrainz_albumid", "musicbrainz_albumartistid"):
    assert stale not in vorbis, f"stale vorbis key remained: {stale}"

# 2. MP3 / ID3 case
mp3 = FakeAudio(tags=FakeID3())
mp3.tags["TXXX:ALBUMARTISTS"] = DummyFrame(desc="ALBUMARTISTS", text=["Stale 1", "Stale 2"])
mp3.tags["TXXX:Album Artist"] = DummyFrame(desc="Album Artist", text=["Stale"])
mp3.tags["TXXX:album_artist"] = DummyFrame(desc="album_artist", text=["Stale"])
mp3.tags["TXXX:album_artists"] = DummyFrame(desc="album_artists", text=["Stale"])
mp3.tags["TXXX:albumartist_credit"] = DummyFrame(desc="albumartist_credit", text=["Stale"])
mp3.tags["TXXX:MusicBrainz Album Id"] = DummyFrame(desc="MusicBrainz Album Id", text=["mb-alb-2"])
mp3.tags["TXXX:MusicBrainz Album Artist Id"] = DummyFrame(desc="MusicBrainz Album Artist Id", text=["mb-aa-2"])
mp3.tags["TXXX:KEEP_ME"] = DummyFrame(desc="KEEP_ME", text=["ok"])
run_case("track.mp3", mp3, {
    "path": "track.mp3",
    "albumArtist": "Unified Artist",
    "clearAlbumMbid": True,
})
assert mp3.tags["TPE2"].text == "Unified Artist"
assert mp3.tags["TSO2"].text == "Unified Artist"
assert "TXXX:KEEP_ME" in mp3.tags
for stale in (
    "TXXX:ALBUMARTISTS",
    "TXXX:Album Artist",
    "TXXX:album_artist",
    "TXXX:album_artists",
    "TXXX:albumartist_credit",
    "TXXX:MusicBrainz Album Id",
    "TXXX:MusicBrainz Album Artist Id",
):
    assert stale not in mp3.tags, f"stale ID3 key remained: {stale}"

# 3. MP4 / M4A case
mp4 = FakeAudio()
mp4.tags["----:com.apple.iTunes:ALBUMARTISTS"] = [b"Stale 1"]
mp4.tags["----:com.apple.iTunes:ALBUM ARTIST"] = [b"Stale 2"]
mp4.tags["----:com.apple.iTunes:MusicBrainz Album Id"] = [b"mb-alb-3"]
mp4.tags["----:com.apple.iTunes:MusicBrainz Album Artist Id"] = [b"mb-aa-3"]
mp4.tags["----:com.apple.iTunes:KEEP_ME"] = [b"ok"]
run_case("track.m4a", mp4, {
    "path": "track.m4a",
    "albumArtist": "Unified Artist",
    "clearAlbumMbid": True,
})
assert mp4.tags["aART"] == ["Unified Artist"]
assert mp4.tags["soaa"] == ["Unified Artist"]
assert "----:com.apple.iTunes:KEEP_ME" in mp4.tags
for stale in (
    "----:com.apple.iTunes:ALBUMARTISTS",
    "----:com.apple.iTunes:ALBUM ARTIST",
    "----:com.apple.iTunes:MusicBrainz Album Id",
    "----:com.apple.iTunes:MusicBrainz Album Artist Id",
):
    assert stale not in mp4.tags, f"stale MP4 key remained: {stale}"
"#;

        let py_exec = std::process::Command::new("python3")
            .args(["-c", harness])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn();
        if let Ok(mut child) = py_exec {
            use std::io::Write;
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(MUTAGEN_CUSTOM_TAG_SCRIPT.as_bytes());
            }
            let out = child.wait_with_output().unwrap();
            assert!(
                out.status.success(),
                "MUTAGEN_CUSTOM_TAG_SCRIPT behavioral test failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        }
    }

    #[test]
    fn parses_ffprobe_chapters_json_filters_and_sorts() {
        let sample = r#"{
            "chapters": [
                { "id": 0, "start_time": "0.000000", "end_time": "180.000000" },
                { "id": 1, "start_time": "4.950000", "end_time": "180.000000" },
                { "id": 2, "start_time": "420.500000", "end_time": "900.000000" },
                { "id": 3, "start_time": "180.250000", "end_time": "420.500000" },
                { "id": 4, "start_time": 180.3, "end_time": 420.5 },
                { "id": 5, "start_time": 905.75, "end_time": 1500.0 },
                { "id": 6, "start_time": "not-a-number" }
            ]
        }"#;
        let breaks = parse_ffprobe_chapters_json(sample);
        assert_eq!(breaks, vec![180.25, 420.5, 905.75]);

        assert!(parse_ffprobe_chapters_json("{}").is_empty());
        assert!(parse_ffprobe_chapters_json("invalid json").is_empty());
    }

    #[test]
    fn parses_ffmpeg_silence_breaks_enforces_min_start_and_spacing() {
        let stderr = "\
[silencedetect @ 0x55] silence_start: 1.000
[silencedetect @ 0x55] silence_end: 3.500 | silence_duration: 2.500
[silencedetect @ 0x55] silence_start: 8.500
[silencedetect @ 0x55] silence_end: 9.990 | silence_duration: 1.490
[silencedetect @ 0x55] silence_start: 410.000
[silencedetect @ 0x55] silence_end: 412.400 | silence_duration: 2.400
[silencedetect @ 0x55] silence_start: 184.200
[silencedetect @ 0x55] silence_end: 185.750 | silence_duration: 1.550
[silencedetect @ 0x55] silence_start: 195.000
[silencedetect @ 0x55] silence_end: 196.200 | silence_duration: 1.200
[silencedetect @ 0x55] silence_start: 204.500
[silencedetect @ 0x55] silence_end: 205.740 | silence_duration: 1.240
[silencedetect @ 0x55] silence_start: 205.800
[silencedetect @ 0x55] silence_end: 206.000 | silence_duration: 0.200
[silencedetect @ 0x55] silence_end: NaN | silence_duration: 0.0
";
        let breaks = parse_ffmpeg_silence_breaks(stderr);
        assert_eq!(breaks, vec![185.75, 206.0, 412.4]);
    }

    #[test]
    fn track_breaks_path_jail_rejects_traversal_trash_and_dirs() {
        let tmp = tempfile::TempDir::new().unwrap();
        let music_dir = tmp.path().join("music");
        let outside = tmp.path().join("outside.opus");
        std::fs::create_dir_all(&music_dir).unwrap();
        std::fs::write(&outside, b"outside").unwrap();

        let album_dir = music_dir.join("DJ").join("LongSet");
        std::fs::create_dir_all(&album_dir).unwrap();
        let track = album_dir.join("set.opus");
        std::fs::write(&track, b"audio").unwrap();

        let trash_dir = music_dir.join(".gamify_trash");
        std::fs::create_dir_all(&trash_dir).unwrap();
        std::fs::write(trash_dir.join("deleted.opus"), b"deleted").unwrap();

        assert!(resolve_safe_forensics_path(&music_dir, "../outside.opus", false).is_err());
        assert!(resolve_safe_forensics_path(&music_dir, "DJ/../../outside.opus", false).is_err());
        assert!(
            resolve_safe_forensics_path(&music_dir, outside.to_str().unwrap(), false).is_err()
        );
        assert!(
            resolve_safe_forensics_path(&music_dir, ".gamify_trash/deleted.opus", false).is_err()
        );
        assert!(resolve_safe_forensics_path(&music_dir, "DJ/LongSet\0/set.opus", false).is_err());
        assert!(resolve_safe_forensics_path(&music_dir, "DJ/LongSet", false).is_err());

        #[cfg(unix)]
        {
            let link = music_dir.join("escape.opus");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            assert!(resolve_safe_forensics_path(&music_dir, "escape.opus", false).is_err());
        }

        let ok = resolve_safe_forensics_path(&music_dir, "DJ/LongSet/set.opus", false).unwrap();
        assert_eq!(ok, std::fs::canonicalize(&track).unwrap());
    }

    #[test]
    fn track_breaks_cache_is_bounded_and_keyed_by_mtime() {
        let mut cache = TrackBreaksCache::default();
        for i in 0..(MAX_TRACK_BREAKS_CACHE_ENTRIES + 5) {
            cache.insert(
                (PathBuf::from(format!("/music/t{i}.opus")), 100),
                CachedTrackBreaks {
                    source: "silence".to_string(),
                    breaks_sec: vec![i as f64],
                },
            );
        }
        assert_eq!(cache.entries.len(), MAX_TRACK_BREAKS_CACHE_ENTRIES);
        assert!(cache.get(&(PathBuf::from("/music/t0.opus"), 100)).is_none());
        assert!(cache
            .get(&(
                PathBuf::from(format!("/music/t{}.opus", MAX_TRACK_BREAKS_CACHE_ENTRIES + 4)),
                100
            ))
            .is_some());
        // Different mtime misses cache
        assert!(cache
            .get(&(
                PathBuf::from(format!("/music/t{}.opus", MAX_TRACK_BREAKS_CACHE_ENTRIES + 4)),
                101
            ))
            .is_none());
    }

    #[test]
    fn track_breaks_response_serializes_camel_case() {
        let resp = TrackBreaksResponse {
            path: "Mix/set.opus".to_string(),
            source: "chapters".to_string(),
            breaks_sec: vec![120.5, 360.0],
            cached: true,
        };
        let json = serde_json::to_value(&resp).unwrap();
        assert_eq!(json["path"], "Mix/set.opus");
        assert_eq!(json["source"], "chapters");
        assert_eq!(json["breaksSec"], serde_json::json!([120.5, 360.0]));
        assert_eq!(json["cached"], true);
    }

    #[test]
    fn split_multi_artists_handles_delimiters_and_compound_bands() {
        assert_eq!(
            split_multi_artists("NAOKI, Arc System Works"),
            vec!["NAOKI", "Arc System Works"]
        );
        assert_eq!(
            split_multi_artists("Daft Punk / Pharrell Williams | Nile Rodgers"),
            vec!["Daft Punk", "Pharrell Williams", "Nile Rodgers"]
        );
        assert_eq!(
            split_multi_artists("Skrillex feat. Fred again.. ; Flowdan"),
            vec!["Skrillex", "Fred again..", "Flowdan"]
        );
        // Compound band allowlist must never be split
        assert_eq!(
            split_multi_artists("Tyler, The Creator"),
            vec!["Tyler, The Creator"]
        );
        assert_eq!(split_multi_artists("AC/DC"), vec!["AC/DC"]);
        assert_eq!(
            split_multi_artists("Earth, Wind & Fire"),
            vec!["Earth, Wind & Fire"]
        );
        // Deduplicates case-insensitively
        assert_eq!(
            split_multi_artists("NAOKI; naoki; Arc System Works"),
            vec!["NAOKI", "Arc System Works"]
        );
    }
}
