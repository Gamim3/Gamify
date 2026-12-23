use std::path::Path as StdPath;

use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{Html, Response},
    Json,
};
use chrono::{Duration as ChronoDuration, Utc};
use emify_core::{NavidromeClient, NavidromeCredentials};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::db::{StoredShare, StoredShareTrack};
use crate::AppState;

const MAX_SHARE_TRACKS: usize = 500;
const MAX_MIXTAPE_CURVE_POINTS: usize = 4;
const MIXTAPE_SIDECAR_DIR: &str = "share_mixtapes";

/// Optional live-mixed "Gamify Mixtape" metadata attached to a public share.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ShareMixtapeMetadata {
    #[serde(default)]
    pub track_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transition_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crossfade_secs: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eq_preset: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub energy_curve: Option<Vec<u8>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateShareRequest {
    pub kind: String,
    pub title: String,
    #[serde(default)]
    pub subtitle: String,
    pub tracks: Vec<StoredShareTrack>,
    #[serde(default)]
    pub allow_download: bool,
    #[serde(default)]
    pub start_time_sec: u32,
    #[serde(default)]
    pub expires_in_hours: Option<u32>,
    #[serde(default)]
    pub expires_in_days: Option<u32>,
    #[serde(default)]
    pub mixtape: Option<ShareMixtapeMetadata>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicShareTrack {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_sec: u32,
    pub suffix: Option<String>,
    pub stream_url: String,
    pub cover_url: Option<String>,
    pub download_url: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicShareResponse {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub subtitle: String,
    pub allow_download: bool,
    pub start_time_sec: u32,
    pub created_at: String,
    pub expires_at: Option<String>,
    pub tracks: Vec<PublicShareTrack>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mixtape: Option<ShareMixtapeMetadata>,
}

#[derive(Debug, Deserialize)]
pub struct ShareMediaQuery {
    #[serde(default)]
    pub kind: Option<String>,
}

fn generate_share_id() -> String {
    let raw = Uuid::new_v4().simple().to_string();
    raw[..20].to_string()
}

fn sanitize_filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\r' | '\n' => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "track".to_string()
    } else {
        trimmed.chars().take(120).collect()
    }
}

fn encode_segment(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

fn is_valid_share_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn mixtape_sidecar_path(data_dir: &StdPath, share_id: &str) -> Option<std::path::PathBuf> {
    if !is_valid_share_id(share_id) {
        return None;
    }
    Some(
        data_dir
            .join(MIXTAPE_SIDECAR_DIR)
            .join(format!("{share_id}.json")),
    )
}

fn normalize_mixtape(
    raw: ShareMixtapeMetadata,
    tracks: &[StoredShareTrack],
) -> ShareMixtapeMetadata {
    let mut track_ids: Vec<String> = raw
        .track_ids
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .take(MAX_SHARE_TRACKS)
        .collect();
    if track_ids.is_empty() {
        track_ids = tracks.iter().map(|t| t.id.clone()).collect();
    }

    let transition_mode = raw
        .transition_mode
        .map(|m| m.trim().to_ascii_lowercase())
        .filter(|m| {
            !m.is_empty()
                && m.len() <= 32
                && m.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        });

    let crossfade_secs = raw
        .crossfade_secs
        .filter(|v| v.is_finite())
        .map(|v| v.clamp(0.0, 15.0));

    let eq_preset = raw
        .eq_preset
        .map(|s| s.trim().chars().take(64).collect::<String>())
        .filter(|s| !s.is_empty());

    let energy_curve = raw
        .energy_curve
        .filter(|pts| !pts.is_empty())
        .map(|pts| {
            pts.into_iter()
                .take(MAX_MIXTAPE_CURVE_POINTS)
                .map(|v| v.min(100))
                .collect()
        });

    ShareMixtapeMetadata {
        track_ids,
        transition_mode,
        crossfade_secs,
        eq_preset,
        energy_curve,
    }
}

async fn save_mixtape_metadata(
    data_dir: &StdPath,
    share_id: &str,
    mixtape: &ShareMixtapeMetadata,
) -> Result<(), String> {
    let Some(path) = mixtape_sidecar_path(data_dir, share_id) else {
        return Err("Invalid share ID for mixtape metadata".to_string());
    };
    let dir = path
        .parent()
        .ok_or_else(|| "Missing mixtape metadata directory".to_string())?;
    tokio::fs::create_dir_all(dir)
        .await
        .map_err(|e| format!("Failed to create mixtape metadata dir: {e}"))?;
    let payload = serde_json::to_vec(mixtape)
        .map_err(|e| format!("Failed to serialize mixtape metadata: {e}"))?;
    let tmp_path = dir.join(format!(".tmp-{}.json", Uuid::new_v4().simple()));
    tokio::fs::write(&tmp_path, payload)
        .await
        .map_err(|e| format!("Failed to write temp mixtape metadata: {e}"))?;
    if let Err(e) = tokio::fs::rename(&tmp_path, &path).await {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(format!("Failed to persist mixtape metadata: {e}"));
    }
    Ok(())
}

async fn load_mixtape_metadata(data_dir: &StdPath, share_id: &str) -> Option<ShareMixtapeMetadata> {
    let path = mixtape_sidecar_path(data_dir, share_id)?;
    let raw = tokio::fs::read(&path).await.ok()?;
    serde_json::from_slice(&raw).ok()
}

async fn delete_mixtape_metadata(data_dir: &StdPath, share_id: &str) {
    if let Some(path) = mixtape_sidecar_path(data_dir, share_id) {
        let _ = tokio::fs::remove_file(path).await;
    }
}

fn to_public_response(
    share: &StoredShare,
    mixtape: Option<ShareMixtapeMetadata>,
) -> PublicShareResponse {
    let tracks = share
        .tracks
        .iter()
        .map(|t| {
            let enc_share = encode_segment(&share.id);
            let enc_track = encode_segment(&t.id);
            let base = format!("/api/v1/shares/{enc_share}/media/{enc_track}");
            PublicShareTrack {
                id: t.id.clone(),
                title: t.title.clone(),
                artist: t.artist.clone(),
                album: t.album.clone(),
                duration_sec: t.duration_sec,
                suffix: t.suffix.clone(),
                stream_url: format!("{base}?kind=stream"),
                cover_url: t
                    .cover_art_id
                    .as_deref()
                    .filter(|c| !c.is_empty())
                    .map(|_| format!("{base}?kind=cover")),
                download_url: if share.allow_download {
                    Some(format!("{base}?kind=download"))
                } else {
                    None
                },
            }
        })
        .collect();

    PublicShareResponse {
        id: share.id.clone(),
        kind: share.kind.clone(),
        title: share.title.clone(),
        subtitle: share.subtitle.clone(),
        allow_download: share.allow_download,
        start_time_sec: share.start_time_sec,
        created_at: share.created_at.to_rfc3339(),
        expires_at: share.expires_at.map(|dt| dt.to_rfc3339()),
        tracks,
        mixtape,
    }
}

pub async fn create_share(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<CreateShareRequest>,
) -> Result<(StatusCode, Json<PublicShareResponse>), (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;

    let kind = match payload.kind.trim().to_ascii_lowercase().as_str() {
        "track" | "song" => "track".to_string(),
        "album" => "album".to_string(),
        "playlist" => "playlist".to_string(),
        "mixtape" => "mixtape".to_string(),
        other => {
            return Err((
                StatusCode::BAD_REQUEST,
                format!(
                    "Unsupported share kind '{other}' (expected track, album, playlist, or mixtape)"
                ),
            ));
        }
    };

    if payload.tracks.is_empty() || payload.tracks.len() > MAX_SHARE_TRACKS {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("Share must include between 1 and {MAX_SHARE_TRACKS} tracks"),
        ));
    }

    let normalized_mixtape = payload
        .mixtape
        .map(|m| normalize_mixtape(m, &payload.tracks));

    let now = Utc::now();
    // Always enforce an expiration (default 7 days, capped at 365 days) so links are never shared forever.
    let expires_at = if let Some(hours) = payload.expires_in_hours.filter(|&h| h > 0) {
        Some(now + ChronoDuration::hours(i64::from(hours.min(24 * 365))))
    } else if let Some(days) = payload.expires_in_days.filter(|&d| d > 0) {
        Some(now + ChronoDuration::days(i64::from(days.min(365))))
    } else {
        Some(now + ChronoDuration::days(7))
    };

    let share = StoredShare {
        id: generate_share_id(),
        kind,
        title: payload.title.trim().chars().take(160).collect(),
        subtitle: payload.subtitle.trim().chars().take(160).collect(),
        tracks: payload.tracks,
        allow_download: payload.allow_download,
        start_time_sec: payload.start_time_sec,
        owner_user: creds.username,
        owner_pass: creds.password,
        created_at: now,
        expires_at,
    };

    if let Some(ref mixtape) = normalized_mixtape {
        save_mixtape_metadata(&state.data_dir, &share.id, mixtape)
            .await
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
    }

    if let Err(e) = state.db.insert_share(&share).await {
        if normalized_mixtape.is_some() {
            delete_mixtape_metadata(&state.data_dir, &share.id).await;
        }
        return Err((StatusCode::INTERNAL_SERVER_ERROR, e.to_string()));
    }

    Ok((
        StatusCode::CREATED,
        Json(to_public_response(&share, normalized_mixtape)),
    ))
}

pub async fn list_my_shares(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<PublicShareResponse>>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let rows = state
        .db
        .list_shares_by_owner(creds.username)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let mut out = Vec::with_capacity(rows.len());
    for row in &rows {
        let mixtape = load_mixtape_metadata(&state.data_dir, &row.id).await;
        out.push(to_public_response(row, mixtape));
    }
    Ok(Json(out))
}

pub async fn delete_share(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let deleted = state
        .db
        .delete_share_by_owner(id.clone(), creds.username)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if deleted {
        delete_mixtape_metadata(&state.data_dir, &id).await;
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err((StatusCode::NOT_FOUND, "Share not found".to_string()))
    }
}

fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for c in input.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

pub async fn render_share_og_html(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Html<String>, (StatusCode, String)> {
    let Some(share) = state
        .db
        .get_share(id.clone())
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    else {
        return Err((StatusCode::NOT_FOUND, "Share link not found".to_string()));
    };

    if let Some(exp) = share.expires_at {
        if exp < Utc::now() {
            return Err((StatusCode::GONE, "This share link has expired".to_string()));
        }
    }

    let origin = if let Some(pub_url) = state
        .public_url
        .as_deref()
        .map(str::trim)
        .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
    {
        pub_url.trim_end_matches('/').to_string()
    } else {
        let proto = headers
            .get("x-forwarded-proto")
            .and_then(|v| v.to_str().ok())
            .and_then(|raw| raw.split(',').next())
            .map(str::trim)
            .filter(|p| *p == "https" || *p == "http")
            .unwrap_or("https");
        let host = headers
            .get(header::HOST)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|h| {
                if h.is_empty()
                    || h.len() > 253
                    || !h
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']'))
                {
                    return false;
                }
                reqwest::Url::parse(&format!("{proto}://{h}"))
                    .ok()
                    .is_some_and(|u| {
                        u.username().is_empty()
                            && u.password().is_none()
                            && u.path() == "/"
                            && u.query().is_none()
                            && u.fragment().is_none()
                            && u.host_str().is_some()
                    })
            })
            .unwrap_or("localhost");
        format!("{proto}://{host}")
    };

    let enc_id = encode_segment(&share.id);
    let page_url = format!("{origin}/share/{enc_id}");

    let mixtape = load_mixtape_metadata(&state.data_dir, &share.id).await;
    let og_type = match share.kind.as_str() {
        "album" => "music.album",
        "playlist" | "mixtape" => "music.playlist",
        _ => "music.song",
    };
    let kind_badge = if mixtape.is_some() || share.kind == "mixtape" {
        "Live-Mixed Gamify Mixtape"
    } else {
        match share.kind.as_str() {
            "album" => "Shared Album",
            "playlist" => "Shared Playlist",
            _ => "Shared Song",
        }
    };

    let mut desc_parts: Vec<String> = Vec::new();
    if !share.subtitle.is_empty() {
        desc_parts.push(share.subtitle.clone());
    }
    if share.tracks.len() > 1 {
        desc_parts.push(format!("{} tracks", share.tracks.len()));
    }
    if let Some(ref mt) = mixtape {
        if let Some(secs) = mt.crossfade_secs {
            desc_parts.push(format!("{secs:.1}s crossfade"));
        }
    }
    if share.start_time_sec > 0 {
        let m = share.start_time_sec / 60;
        let s = share.start_time_sec % 60;
        desc_parts.push(format!("Starts at {m}:{s:02}"));
    }
    desc_parts.push("Listen on Gamify".to_string());
    let description = desc_parts.join(" · ");

    let cover_meta = share
        .tracks
        .first()
        .map(|t| {
            let enc_track = encode_segment(&t.id);
            let img_url = format!("{origin}/api/v1/shares/{enc_id}/media/{enc_track}?kind=cover");
            let esc_img = escape_html(&img_url);
            format!(
                "<meta property=\"og:image\" content=\"{esc_img}\" />\n    <meta name=\"twitter:image\" content=\"{esc_img}\" />"
            )
        })
        .unwrap_or_default();

    let esc_title = escape_html(&share.title);
    let esc_desc = escape_html(&description);
    let esc_url = escape_html(&page_url);
    let esc_badge = escape_html(kind_badge);

    let html = format!(
        r##"<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>{esc_title} — Gamify</title>
    <meta name="robots" content="noindex, nofollow, noai, noimageai" />
    <meta name="theme-color" content="#7c3aed" />
    <meta property="og:site_name" content="Gamify · {esc_badge}" />
    <meta property="og:type" content="{og_type}" />
    <meta property="og:title" content="{esc_title}" />
    <meta property="og:description" content="{esc_desc}" />
    <meta property="og:url" content="{esc_url}" />
    {cover_meta}
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="{esc_title}" />
    <meta name="twitter:description" content="{esc_desc}" />
  </head>
  <body>
    <p><a href="{esc_url}">{esc_title} — {esc_desc}</a></p>
  </body>
</html>"##
    );

    Ok(Html(html))
}

pub async fn get_public_share(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<PublicShareResponse>, (StatusCode, String)> {
    let Some(share) = state
        .db
        .get_share(id)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    else {
        return Err((StatusCode::NOT_FOUND, "Share link not found".to_string()));
    };

    if let Some(exp) = share.expires_at {
        if exp < Utc::now() {
            return Err((StatusCode::GONE, "This share link has expired".to_string()));
        }
    }

    let mixtape = load_mixtape_metadata(&state.data_dir, &share.id).await;
    Ok(Json(to_public_response(&share, mixtape)))
}

pub async fn proxy_share_media(
    State(state): State<AppState>,
    Path((id, track_id)): Path<(String, String)>,
    Query(query): Query<ShareMediaQuery>,
    headers: HeaderMap,
) -> Result<Response, (StatusCode, String)> {
    let Some(share) = state
        .db
        .get_share(id)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    else {
        return Err((StatusCode::NOT_FOUND, "Share link not found".to_string()));
    };

    if let Some(exp) = share.expires_at {
        if exp < Utc::now() {
            return Err((StatusCode::GONE, "This share link has expired".to_string()));
        }
    }

    let Some(track) = share.tracks.iter().find(|t| t.id == track_id) else {
        return Err((
            StatusCode::FORBIDDEN,
            "Track is not part of this share".to_string(),
        ));
    };

    let media_kind = query.kind.as_deref().unwrap_or("stream");
    if media_kind == "download" && !share.allow_download {
        return Err((
            StatusCode::FORBIDDEN,
            "Downloads are disabled for this share".to_string(),
        ));
    }

    let nav = NavidromeClient::with_client(
        state.stream_http.clone(),
        NavidromeCredentials {
            server_url: state.navidrome_url.clone(),
            username: share.owner_user,
            password: share.owner_pass,
        },
    );

    let upstream = if media_kind == "cover" {
        let cov_id = track.cover_art_id.as_deref().unwrap_or(&track.id);
        nav.cover_art_response(cov_id, Some(800))
            .await
            .map_err(|e| {
                match e {
                    emify_core::CoreError::Http(http_err) => {
                        tracing::warn!("Share cover fetch failed: {}", http_err.without_url());
                    }
                    other => {
                        tracing::warn!("Share cover fetch failed: {other}");
                    }
                }
                (
                    StatusCode::BAD_GATEWAY,
                    "Upstream media unavailable".to_string(),
                )
            })?
    } else {
        let range = headers
            .get(header::RANGE)
            .and_then(|v| v.to_str().ok());
        nav.stream_response(&track.id, range)
            .await
            .map_err(|e| {
                match e {
                    emify_core::CoreError::Http(http_err) => {
                        tracing::warn!("Share stream fetch failed: {}", http_err.without_url());
                    }
                    other => {
                        tracing::warn!("Share stream fetch failed: {other}");
                    }
                }
                (
                    StatusCode::BAD_GATEWAY,
                    "Upstream media unavailable".to_string(),
                )
            })?
    };

    let status = StatusCode::from_u16(upstream.status().as_u16())
        .unwrap_or(StatusCode::OK);
    let mut resp_builder = Response::builder().status(status);

    for h in [
        header::CONTENT_TYPE,
        header::CONTENT_LENGTH,
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
        header::CACHE_CONTROL,
    ] {
        if let Some(val) = upstream.headers().get(&h) {
            resp_builder = resp_builder.header(&h, val);
        }
    }

    if media_kind == "download" {
        let ext = track
            .suffix
            .as_deref()
            .filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric()))
            .unwrap_or("audio");
        let filename = format!(
            "{} - {}.{}",
            sanitize_filename(&track.artist),
            sanitize_filename(&track.title),
            ext
        );
        resp_builder = resp_builder.header(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{filename}\""),
        );
    }

    let body = Body::from_stream(upstream.bytes_stream());
    resp_builder
        .body(body)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}
