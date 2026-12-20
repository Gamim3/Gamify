use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::time::Duration;
use tracing::warn;

use crate::AppState;

pub fn is_valid_scrobble_input(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 256
        && !trimmed.chars().any(|c| c.is_control())
}

pub fn is_valid_lb_playlist_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrobbleAccountStatus {
    pub provider: String,
    pub username: String,
    pub enabled: bool,
    pub sync_loved: bool,
    pub updated_at_ms: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectListenBrainzRequest {
    pub username: String,
    pub token: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub sync_loved: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectLastFmRequest {
    pub username: String,
    pub session_key: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub sync_loved: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrobbleTrackPayload {
    pub title: String,
    pub artist: String,
    #[serde(default)]
    pub album: Option<String>,
    #[serde(default)]
    pub duration_secs: Option<u32>,
    #[serde(default)]
    pub timestamp: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListenBrainzWeeklyPlaylist {
    pub id: String,
    pub title: String,
    pub annotation: Option<String>,
    pub tracks: Vec<ListenBrainzTrackStub>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListenBrainzTrackStub {
    pub title: String,
    pub artist: String,
    pub album: Option<String>,
}

fn default_true() -> bool {
    true
}

/// Computes a standard Last.fm API MD5 signature (`api_sig`) from sorted key/value pairs + shared secret.
pub fn compute_lastfm_api_sig(params: &BTreeMap<String, String>, api_secret: &str) -> String {
    let mut base = String::new();
    for (k, v) in params {
        if k == "format" || k == "callback" {
            continue;
        }
        base.push_str(k);
        base.push_str(v);
    }
    base.push_str(api_secret);
    format!("{:x}", md5::compute(base.as_bytes()))
}

pub fn build_listenbrainz_payload(
    track: &ScrobbleTrackPayload,
    now_playing: bool,
) -> serde_json::Value {
    let mut track_meta = serde_json::json!({
        "artist_name": track.artist,
        "track_name": track.title,
    });
    if let Some(alb) = track.album.as_deref().filter(|s| !s.trim().is_empty()) {
        track_meta["release_name"] = serde_json::Value::String(alb.to_string());
    }
    if let Some(dur) = track.duration_secs.filter(|d| *d > 0) {
        track_meta["additional_info"] = serde_json::json!({
            "duration": dur,
            "media_player": "Gamify",
        });
    }
    if now_playing {
        serde_json::json!({
            "listen_type": "playing_now",
            "payload": [{ "track_metadata": track_meta }]
        })
    } else {
        let listened_at = track
            .timestamp
            .unwrap_or_else(|| chrono::Utc::now().timestamp());
        serde_json::json!({
            "listen_type": "single",
            "payload": [{
                "listened_at": listened_at,
                "track_metadata": track_meta
            }]
        })
    }
}

pub async fn get_scrobble_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<ScrobbleAccountStatus>>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let rows = state
        .db
        .list_scrobble_accounts(&creds.username)
        .await
        .map_err(|e| {
            warn!("list_scrobble_accounts DB error: {e}");
            (StatusCode::INTERNAL_SERVER_ERROR, "Database error".to_string())
        })?;
    Ok(Json(
        rows.into_iter()
            .map(
                |(provider, username, enabled, sync_loved, updated_at_ms)| ScrobbleAccountStatus {
                    provider,
                    username,
                    enabled,
                    sync_loved,
                    updated_at_ms,
                },
            )
            .collect(),
    ))
}

pub async fn connect_listenbrainz(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ConnectListenBrainzRequest>,
) -> Result<StatusCode, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    if !is_valid_scrobble_input(&req.username) || !is_valid_scrobble_input(&req.token) {
        return Err((
            StatusCode::BAD_REQUEST,
            "Valid ListenBrainz username and user token are required".to_string(),
        ));
    }
    state
        .db
        .upsert_scrobble_account(
            &creds.username,
            "listenbrainz",
            req.username.trim(),
            req.token.trim(),
            req.enabled,
            req.sync_loved,
        )
        .await
        .map_err(|e| {
            warn!("connect_listenbrainz DB error: {e}");
            (StatusCode::INTERNAL_SERVER_ERROR, "Database error".to_string())
        })?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn connect_lastfm(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ConnectLastFmRequest>,
) -> Result<StatusCode, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    if !is_valid_scrobble_input(&req.username) || !is_valid_scrobble_input(&req.session_key) {
        return Err((
            StatusCode::BAD_REQUEST,
            "Valid Last.fm username and session key are required".to_string(),
        ));
    }
    state
        .db
        .upsert_scrobble_account(
            &creds.username,
            "lastfm",
            req.username.trim(),
            req.session_key.trim(),
            req.enabled,
            req.sync_loved,
        )
        .await
        .map_err(|e| {
            warn!("connect_lastfm DB error: {e}");
            (StatusCode::INTERNAL_SERVER_ERROR, "Database error".to_string())
        })?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn disconnect_scrobble_provider(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(provider): Path<String>,
) -> Result<StatusCode, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let p = provider.trim().to_ascii_lowercase();
    if p != "lastfm" && p != "listenbrainz" {
        return Err((StatusCode::BAD_REQUEST, "Unsupported provider".to_string()));
    }
    state
        .db
        .delete_scrobble_account(&creds.username, &p)
        .await
        .map_err(|e| {
            warn!("disconnect_scrobble_provider DB error: {e}");
            (StatusCode::INTERNAL_SERVER_ERROR, "Database error".to_string())
        })?;
    Ok(StatusCode::NO_CONTENT)
}

async fn send_listenbrainz(
    client: &reqwest::Client,
    token: &str,
    payload: &serde_json::Value,
) -> Result<(), String> {
    let res = client
        .post("https://api.listenbrainz.org/1/submit-listens")
        .header("Authorization", format!("Token {token}"))
        .json(payload)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if res.status().is_success() {
        Ok(())
    } else {
        Err(format!("ListenBrainz HTTP {}", res.status()))
    }
}

async fn send_lastfm_signed(
    client: &reqwest::Client,
    session_key: &str,
    track: &ScrobbleTrackPayload,
    now_playing: bool,
) -> Result<(), String> {
    let api_key = std::env::var("LASTFM_API_KEY").unwrap_or_default();
    let api_secret = std::env::var("LASTFM_API_SECRET").unwrap_or_default();
    if api_key.trim().is_empty() || api_secret.trim().is_empty() {
        return Err("LASTFM_API_KEY / LASTFM_API_SECRET not configured on Companion".to_string());
    }
    let mut params = BTreeMap::new();
    params.insert("api_key".to_string(), api_key);
    params.insert("sk".to_string(), session_key.to_string());
    params.insert(
        "method".to_string(),
        if now_playing {
            "track.updateNowPlaying".to_string()
        } else {
            "track.scrobble".to_string()
        },
    );
    params.insert("artist".to_string(), track.artist.clone());
    params.insert("track".to_string(), track.title.clone());
    if let Some(alb) = track.album.as_deref().filter(|s| !s.trim().is_empty()) {
        params.insert("album".to_string(), alb.to_string());
    }
    if !now_playing {
        let ts = track
            .timestamp
            .unwrap_or_else(|| chrono::Utc::now().timestamp());
        params.insert("timestamp".to_string(), ts.to_string());
    }
    let sig = compute_lastfm_api_sig(&params, &api_secret);
    params.insert("api_sig".to_string(), sig);
    params.insert("format".to_string(), "json".to_string());

    let res = client
        .post("https://ws.audioscrobbler.com/2.0/")
        .form(&params)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if res.status().is_success() {
        Ok(())
    } else {
        Err(format!("Last.fm HTTP {}", res.status()))
    }
}

pub async fn submit_now_playing(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(track): Json<ScrobbleTrackPayload>,
) -> Result<StatusCode, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let client = &state.http;

    if let Ok(Some((_, token, enabled, _))) = state
        .db
        .get_scrobble_account_secret(&creds.username, "listenbrainz")
        .await
    {
        if enabled && !token.is_empty() {
            let body = build_listenbrainz_payload(&track, true);
            let _ = send_listenbrainz(client, &token, &body).await;
        }
    }
    if let Ok(Some((_, sk, enabled, _))) = state
        .db
        .get_scrobble_account_secret(&creds.username, "lastfm")
        .await
    {
        if enabled && !sk.is_empty() {
            let _ = send_lastfm_signed(client, &sk, &track, true).await;
        }
    }
    Ok(StatusCode::NO_CONTENT)
}

pub async fn submit_scrobble(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(track): Json<ScrobbleTrackPayload>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let client = &state.http;

    let mut delivered = Vec::new();
    let mut queued = Vec::new();

    if let Ok(Some((_, token, enabled, _))) = state
        .db
        .get_scrobble_account_secret(&creds.username, "listenbrainz")
        .await
    {
        if enabled && !token.is_empty() {
            let body = build_listenbrainz_payload(&track, false);
            match send_listenbrainz(client, &token, &body).await {
                Ok(()) => delivered.push("listenbrainz"),
                Err(_) => {
                    let _ = state
                        .db
                        .enqueue_scrobble(
                            &creds.username,
                            "listenbrainz",
                            &serde_json::to_string(&track).unwrap_or_default(),
                        )
                        .await;
                    queued.push("listenbrainz");
                }
            }
        }
    }

    if let Ok(Some((_, sk, enabled, _))) = state
        .db
        .get_scrobble_account_secret(&creds.username, "lastfm")
        .await
    {
        if enabled && !sk.is_empty() {
            match send_lastfm_signed(client, &sk, &track, false).await {
                Ok(()) => delivered.push("lastfm"),
                Err(_) => {
                    let _ = state
                        .db
                        .enqueue_scrobble(
                            &creds.username,
                            "lastfm",
                            &serde_json::to_string(&track).unwrap_or_default(),
                        )
                        .await;
                    queued.push("lastfm");
                }
            }
        }
    }

    Ok(Json(serde_json::json!({
        "delivered": delivered,
        "queuedForRetry": queued
    })))
}

pub async fn get_listenbrainz_weekly_playlists(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<ListenBrainzWeeklyPlaylist>>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let Some((lb_user, token, _, _)) = state
        .db
        .get_scrobble_account_secret(&creds.username, "listenbrainz")
        .await
        .map_err(|e| {
            warn!("get_listenbrainz_weekly_playlists DB error: {e}");
            (StatusCode::INTERNAL_SERVER_ERROR, "Database error".to_string())
        })?
    else {
        return Ok(Json(Vec::new()));
    };

    let client = &state.http;

    let mut list_url = url::Url::parse("https://api.listenbrainz.org/1/user/")
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "Invalid URL".to_string()))?;
    list_url
        .path_segments_mut()
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "Invalid URL".to_string()))?
        .push(&lb_user)
        .push("playlists")
        .push("createdfor");
    list_url.set_query(Some("count=6"));
    let list_resp = client
        .get(list_url)
        .timeout(Duration::from_secs(10))
        .header("Authorization", format!("Token {token}"))
        .send()
        .await
        .map_err(|e| {
            warn!("ListenBrainz fetch error: {e}");
            (StatusCode::BAD_GATEWAY, "ListenBrainz unavailable".to_string())
        })?;
    if !list_resp.status().is_success() {
        return Ok(Json(Vec::new()));
    }
    let body: serde_json::Value = list_resp.json().await.unwrap_or_default();
    let mut out = Vec::new();
    if let Some(playlists) = body.get("playlists").and_then(|v| v.as_array()) {
        for item in playlists.iter().take(4) {
            let Some(pl) = item.get("playlist") else {
                continue;
            };
            let title = pl
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("ListenBrainz Weekly")
                .to_string();
            let identifier = pl
                .get("identifier")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .rsplit('/')
                .next()
                .unwrap_or("")
                .to_string();
            // SEC-03: Strictly validate playlist ID before constructing detail URL
            if !is_valid_lb_playlist_id(&identifier) {
                continue;
            }
            let Ok(mut detail_url) = url::Url::parse("https://api.listenbrainz.org/1/playlist/") else {
                continue;
            };
            if let Ok(mut segs) = detail_url.path_segments_mut() {
                segs.push(&identifier);
            } else {
                continue;
            }
            let tracks = if let Ok(d_res) = client
                .get(detail_url)
                .timeout(Duration::from_secs(10))
                .header("Authorization", format!("Token {token}"))
                .send()
                .await
            {
                let d_json: serde_json::Value = d_res.json().await.unwrap_or_default();
                d_json
                    .pointer("/playlist/track")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|t| {
                                let title = t.get("title")?.as_str()?.to_string();
                                let artist = t.get("creator")?.as_str()?.to_string();
                                let album = t
                                    .get("album")
                                    .and_then(|v| v.as_str())
                                    .map(str::to_string);
                                Some(ListenBrainzTrackStub {
                                    title,
                                    artist,
                                    album,
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            out.push(ListenBrainzWeeklyPlaylist {
                id: identifier,
                title,
                annotation: pl
                    .get("annotation")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                tracks,
            });
        }
    }
    Ok(Json(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lastfm_md5_signature_is_deterministic_and_excludes_format() {
        let mut params = BTreeMap::new();
        params.insert("api_key".into(), "key123".into());
        params.insert("method".into(), "track.scrobble".into());
        params.insert("artist".into(), "Daft Punk".into());
        params.insert("track".into(), "Aerodynamic".into());
        params.insert("format".into(), "json".into());

        let sig1 = compute_lastfm_api_sig(&params, "supersecret");
        params.remove("format");
        let sig2 = compute_lastfm_api_sig(&params, "supersecret");
        assert_eq!(sig1, sig2);
        assert_eq!(sig1.len(), 32);
    }

    #[test]
    fn listenbrainz_payload_formats_now_playing_and_single() {
        let track = ScrobbleTrackPayload {
            title: "Time".into(),
            artist: "Pink Floyd".into(),
            album: Some("DSOTM".into()),
            duration_secs: Some(413),
            timestamp: Some(1_700_000_000),
        };
        let np = build_listenbrainz_payload(&track, true);
        assert_eq!(np["listen_type"], "playing_now");
        assert_eq!(np["payload"][0]["track_metadata"]["artist_name"], "Pink Floyd");

        let single = build_listenbrainz_payload(&track, false);
        assert_eq!(single["listen_type"], "single");
        assert_eq!(single["payload"][0]["listened_at"], 1_700_000_000);
    }

    #[test]
    fn scrobble_validators_reject_control_chars_and_path_traversal() {
        assert!(is_valid_scrobble_input("valid_token-123"));
        assert!(!is_valid_scrobble_input("bad\r\nX-Injected: 1"));
        assert!(!is_valid_scrobble_input("   "));
        assert!(is_valid_lb_playlist_id("123e4567-e89b-12d3-a456-426614174000"));
        assert!(!is_valid_lb_playlist_id("../admin?foo=bar"));
        assert!(!is_valid_lb_playlist_id("id#fragment"));
    }
}
