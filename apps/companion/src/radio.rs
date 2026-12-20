use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
use emify_core::audiomuse::{AudioMuseClient, SonicTrackMatch};
use serde::{Deserialize, Serialize};

use crate::AppState;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RadioGenerateRequest {
    pub seed_track_id: String,
    #[serde(default = "default_tuning")]
    pub tuning: String,
    #[serde(default = "default_count")]
    pub count: usize,
}

fn default_tuning() -> String {
    "blend".to_string()
}

fn default_count() -> usize {
    20
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RadioGenerateResponse {
    pub seed_track_id: String,
    pub tuning: String,
    pub source: &'static str,
    pub tracks: Vec<SonicTrackMatch>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SongPathRequest {
    pub start_track_id: String,
    pub end_track_id: String,
    #[serde(default = "default_steps")]
    pub steps: usize,
}

fn default_steps() -> usize {
    5
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SongPathResponse {
    pub start_track_id: String,
    pub end_track_id: String,
    pub source: &'static str,
    pub path: Vec<SonicTrackMatch>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartPlaylistDescriptor {
    pub id: &'static str,
    pub title: &'static str,
    pub subtitle: &'static str,
    pub badge: &'static str,
    pub mood: &'static str,
    pub audiomuse_connected: bool,
}

pub async fn generate_radio(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<RadioGenerateRequest>,
) -> Result<Json<RadioGenerateResponse>, (StatusCode, String)> {
    let _user = state.auth.verify_navidrome_user(&headers).await?;
    let client = AudioMuseClient::with_client(state.http.clone(), state.audiomuse_url.clone());
    let matches = client
        .similar_tracks(&req.seed_track_id, req.count.clamp(5, 50))
        .await
        .unwrap_or_default();

    let source = if matches.is_empty() {
        "navidrome_fallback"
    } else {
        "audiomuse_ai"
    };

    Ok(Json(RadioGenerateResponse {
        seed_track_id: req.seed_track_id,
        tuning: req.tuning,
        source,
        tracks: matches,
    }))
}

pub async fn compute_song_path(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<SongPathRequest>,
) -> Result<Json<SongPathResponse>, (StatusCode, String)> {
    let _user = state.auth.verify_navidrome_user(&headers).await?;
    let client = AudioMuseClient::with_client(state.http.clone(), state.audiomuse_url.clone());
    let path = client
        .song_path(&req.start_track_id, &req.end_track_id, req.steps.clamp(3, 50))
        .await
        .unwrap_or_default();

    let source = if path.is_empty() {
        "bpm_interpolation_fallback"
    } else {
        "audiomuse_ai"
    };

    Ok(Json(SongPathResponse {
        start_track_id: req.start_track_id,
        end_track_id: req.end_track_id,
        source,
        path,
    }))
}

pub async fn list_smart_playlists(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<SmartPlaylistDescriptor>>, (StatusCode, String)> {
    let _user = state.auth.verify_navidrome_user(&headers).await?;
    let client = AudioMuseClient::with_client(state.http.clone(), state.audiomuse_url.clone());
    let audiomuse_connected = client.health().await;

    Ok(Json(vec![
        SmartPlaylistDescriptor {
            id: "weekly-discovery",
            title: "Discover Weekly",
            subtitle: "Unplayed & low-play sonic neighbors matched by AudioMuse-AI",
            badge: "WEEKLY MIX",
            mood: "All",
            audiomuse_connected,
        },
        SmartPlaylistDescriptor {
            id: "weekly-replay",
            title: "Weekly Replay Mix",
            subtitle: "Your most-played tracks blended with high-affinity sonic matches",
            badge: "REPLAY MIX",
            mood: "Energize",
            audiomuse_connected,
        },
        SmartPlaylistDescriptor {
            id: "forgotten-gems",
            title: "Forgotten Gems",
            subtitle: "High-rated favorites & deep cuts you haven't spun lately",
            badge: "DEEP CUTS",
            mood: "Relax",
            audiomuse_connected,
        },
        SmartPlaylistDescriptor {
            id: "automix-late-night",
            title: "Late Night AutoMix",
            subtitle: "Tempo-aligned 112–124 BPM seamless electronic & synth flow",
            badge: "AUTOMIX",
            mood: "Late Night",
            audiomuse_connected,
        },
    ]))
}

#[cfg(test)]
mod tests {
    use crate::{build_router, init_state, CompanionConfig};
    use reqwest::Client;
    use tempfile::TempDir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_mock_audiomuse(healthy: bool) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                if let Ok((mut stream, _)) = listener.accept().await {
                    tokio::spawn(async move {
                        let mut buf = [0u8; 4096];
                        let n = stream.read(&mut buf).await.unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let (status, body) = if !healthy {
                            ("503 Service Unavailable", "{}".to_string())
                        } else if req.starts_with("GET /health ") {
                            ("200 OK", r#"{"status":"ok"}"#.to_string())
                        } else if req.starts_with("GET /api/similar/") {
                            (
                                "200 OK",
                                r#"[{"id":"trk-10","title":"Glow","artist":"Kiasmos","similarity":0.91,"bpm":120.0}]"#.to_string(),
                            )
                        } else if req.starts_with("GET /api/song-path") {
                            (
                                "200 OK",
                                r#"[{"id":"trk-1","title":"Start","artist":"A","similarity":1.0,"bpm":110.0},{"id":"trk-2","title":"Mid","artist":"B","similarity":0.8,"bpm":115.0}]"#.to_string(),
                            )
                        } else {
                            ("404 Not Found", "[]".to_string())
                        };
                        let resp = format!(
                            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                    });
                }
            }
        });
        format!("http://{addr}")
    }

    async fn spawn_mock_navidrome() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                if let Ok((mut stream, _)) = listener.accept().await {
                    tokio::spawn(async move {
                        let mut buf = [0u8; 4096];
                        let _ = stream.read(&mut buf).await;
                        let body = r#"{"subsonic-response":{"status":"ok","version":"1.16.1"}}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                    });
                }
            }
        });
        format!("http://{addr}")
    }

    async fn spawn_radio_router(audiomuse_url: String, dir: &std::path::Path) -> String {
        let nav_url = spawn_mock_navidrome().await;
        let cfg = CompanionConfig {
            bind_addr: "127.0.0.1:0".into(),
            navidrome_url: nav_url,
            audiomuse_url,
            music_dir: dir.join("music"),
            data_dir: dir.join("data"),
            allowed_users: None,
            public_url: None,
            max_concurrent_ingests: 1,
            jam: Default::default(),
        };
        std::fs::create_dir_all(&cfg.music_dir).unwrap();
        std::fs::create_dir_all(&cfg.data_dir).unwrap();
        let app = build_router(init_state(cfg).await.unwrap());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn compute_song_path_and_generate_radio_filtering() {
        let dir = TempDir::new().unwrap();
        let http = Client::new();
        let am_url = spawn_mock_audiomuse(true).await;
        let base = spawn_radio_router(am_url, &dir.path().join("up")).await;

        // Unauthenticated requests must be rejected with 401
        let unauth = http
            .post(format!("{base}/api/v1/radio/generate"))
            .json(&serde_json::json!({ "seedTrackId": "trk-1", "count": 2 }))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

        // Radio generate with AudioMuse online + special seed ID
        let radio_json: serde_json::Value = http
            .post(format!("{base}/api/v1/radio/generate"))
            .header("x-emify-user", "alice")
            .header("x-emify-pass", "secret")
            .json(&serde_json::json!({ "seedTrackId": "trk/1?a=b", "count": 2 }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(radio_json["source"], "audiomuse_ai");
        assert_eq!(radio_json["tracks"].as_array().unwrap().len(), 1);

        // Song path with AudioMuse online
        let path_json: serde_json::Value = http
            .post(format!("{base}/api/v1/radio/song-path"))
            .header("x-emify-user", "alice")
            .header("x-emify-pass", "secret")
            .json(&serde_json::json!({ "startTrackId": "trk-1", "endTrackId": "trk-9", "steps": 1 }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(path_json["source"], "audiomuse_ai");
        assert_eq!(path_json["path"].as_array().unwrap().len(), 2);

        // Fallback when AudioMuse is unhealthy/empty
        let down_url = spawn_mock_audiomuse(false).await;
        let down_base = spawn_radio_router(down_url, &dir.path().join("down")).await;

        let fb_json: serde_json::Value = http
            .post(format!("{down_base}/api/v1/radio/generate"))
            .header("x-emify-user", "alice")
            .header("x-emify-pass", "secret")
            .json(&serde_json::json!({ "seedTrackId": "trk-1" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(fb_json["source"], "navidrome_fallback");
        assert!(fb_json["tracks"].as_array().unwrap().is_empty());

        let smart_json: serde_json::Value = http
            .get(format!("{down_base}/api/v1/playlists/smart"))
            .header("x-emify-user", "alice")
            .header("x-emify-pass", "secret")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(smart_json.as_array().unwrap().len(), 4);
        assert_eq!(smart_json[0]["audiomuseConnected"], false);
    }
}
