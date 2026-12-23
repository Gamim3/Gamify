#![allow(dead_code)]

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::{
    body::Body,
    extract::{Query, State},
    http::{header, HeaderMap, StatusCode},
    response::Response,
    routing::get,
    Json, Router,
};
use emify_companion::{build_router, init_state, jam::JamConfig, AppState, CompanionConfig};
use emify_protocol::RealtimeMessage;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio_tungstenite::{connect_async, tungstenite::Message as WsMessage, MaybeTlsStream, WebSocketStream};

pub type WsStream = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
pub type WsSink = futures_util::stream::SplitSink<WsStream, WsMessage>;
pub type WsSource = futures_util::stream::SplitStream<WsStream>;

pub struct MockNavidromeServer {
    pub url: String,
    pub ping_count: Arc<AtomicUsize>,
    pub payload: Arc<Vec<u8>>,
}

#[derive(Clone)]
struct MockNavState {
    users: Arc<HashMap<String, String>>,
    ping_count: Arc<AtomicUsize>,
    payload: Arc<Vec<u8>>,
}

pub fn deterministic_audio_payload() -> Vec<u8> {
    let mut data = Vec::with_capacity(16_384);
    data.extend_from_slice(b"RIFF\x00\x40\x00\x00WAVEfmt ");
    for i in data.len()..16_384 {
        data.push(((i * 31 + 7) & 0xff) as u8);
    }
    data
}

pub fn deterministic_png_payload() -> Vec<u8> {
    vec![
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
        0x52,
    ]
}

impl MockNavidromeServer {
    pub async fn start() -> Self {
        let mut users = HashMap::new();
        users.insert("alice".to_string(), "secret".to_string());
        users.insert("bob".to_string(), "bobpass".to_string());

        let ping_count = Arc::new(AtomicUsize::new(0));
        let payload = Arc::new(deterministic_audio_payload());

        let state = MockNavState {
            users: Arc::new(users),
            ping_count: Arc::clone(&ping_count),
            payload: Arc::clone(&payload),
        };

        let app = Router::new()
            .route("/rest/ping.view", get(mock_ping))
            .route("/rest/startScan.view", get(mock_start_scan))
            .route("/rest/search3.view", get(mock_search3))
            .route("/rest/getSong.view", get(mock_get_song))
            .route("/rest/stream.view", get(mock_stream))
            .route("/rest/getCoverArt.view", get(mock_cover_art))
            .with_state(state);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        Self {
            url: format!("http://{addr}"),
            ping_count,
            payload,
        }
    }
}

fn check_subsonic_auth(state: &MockNavState, params: &HashMap<String, String>) -> bool {
    let Some(u) = params.get("u") else {
        return false;
    };
    let Some(t) = params.get("t") else {
        return false;
    };
    let Some(s) = params.get("s") else {
        return false;
    };
    let Some(pass) = state.users.get(u) else {
        return false;
    };
    let expected = format!("{:x}", md5::compute(format!("{pass}{s}")));
    &expected == t
}

fn auth_err_json() -> Json<Value> {
    Json(json!({
        "subsonic-response": {
            "status": "failed",
            "version": "1.16.1",
            "error": { "code": 40, "message": "Wrong username or password" }
        }
    }))
}

async fn mock_ping(
    State(state): State<MockNavState>,
    Query(params): Query<HashMap<String, String>>,
) -> Json<Value> {
    state.ping_count.fetch_add(1, Ordering::Relaxed);
    if !check_subsonic_auth(&state, &params) {
        return auth_err_json();
    }
    Json(json!({
        "subsonic-response": { "status": "ok", "version": "1.16.1" }
    }))
}

async fn mock_start_scan(
    State(state): State<MockNavState>,
    Query(params): Query<HashMap<String, String>>,
) -> Json<Value> {
    if !check_subsonic_auth(&state, &params) {
        return auth_err_json();
    }
    Json(json!({
        "subsonic-response": { "status": "ok", "version": "1.16.1" }
    }))
}

fn mock_songs() -> Vec<Value> {
    vec![
        json!({
            "id": "trk-1",
            "title": "Neon Horizon",
            "artist": "M83",
            "album": "Midnight",
            "duration": 210,
            "suffix": "flac",
            "coverArt": "cov-1"
        }),
        json!({
            "id": "trk-2",
            "title": "Violet Pulse",
            "artist": "Kavinsky",
            "album": "OutRun",
            "duration": 195,
            "suffix": "mp3",
            "coverArt": "cov-2"
        }),
        json!({
            "id": "trk-3",
            "title": "Midnight Drift",
            "artist": "Chromatics",
            "album": "Night Drive",
            "duration": 240,
            "suffix": "flac",
            "coverArt": "cov-3"
        }),
    ]
}

async fn mock_search3(
    State(state): State<MockNavState>,
    Query(params): Query<HashMap<String, String>>,
) -> Json<Value> {
    if !check_subsonic_auth(&state, &params) {
        return auth_err_json();
    }
    let q = params
        .get("query")
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    let songs: Vec<Value> = mock_songs()
        .into_iter()
        .filter(|s| {
            q.is_empty()
                || s["title"].as_str().unwrap_or("").to_lowercase().contains(&q)
                || s["artist"].as_str().unwrap_or("").to_lowercase().contains(&q)
        })
        .collect();

    Json(json!({
        "subsonic-response": {
            "status": "ok",
            "version": "1.16.1",
            "searchResult3": {
                "song": songs,
                "album": [],
                "artist": []
            }
        }
    }))
}

async fn mock_get_song(
    State(state): State<MockNavState>,
    Query(params): Query<HashMap<String, String>>,
) -> Json<Value> {
    if !check_subsonic_auth(&state, &params) {
        return auth_err_json();
    }
    let id = params.get("id").map(String::as_str).unwrap_or("");
    let song = mock_songs()
        .into_iter()
        .find(|s| s["id"].as_str() == Some(id));
    match song {
        Some(s) => Json(json!({
            "subsonic-response": { "status": "ok", "version": "1.16.1", "song": s }
        })),
        None => Json(json!({
            "subsonic-response": {
                "status": "failed",
                "version": "1.16.1",
                "error": { "code": 70, "message": "Song not found" }
            }
        })),
    }
}

async fn mock_stream(
    State(state): State<MockNavState>,
    Query(params): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if !check_subsonic_auth(&state, &params) {
        return Response::builder()
            .status(StatusCode::UNAUTHORIZED)
            .body(Body::empty())
            .unwrap();
    }
    let total = state.payload.len();
    if let Some(range_hdr) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        if let Some(spec) = range_hdr.strip_prefix("bytes=") {
            if let Some((start_s, end_s)) = spec.split_once('-') {
                let start: usize = start_s.parse().unwrap_or(0);
                let end: usize = if end_s.is_empty() {
                    total - 1
                } else {
                    end_s.parse::<usize>().unwrap_or(total - 1).min(total - 1)
                };
                if start <= end && end < total {
                    let slice = state.payload[start..=end].to_vec();
                    return Response::builder()
                        .status(StatusCode::PARTIAL_CONTENT)
                        .header(header::CONTENT_TYPE, "audio/flac")
                        .header(header::ACCEPT_RANGES, "bytes")
                        .header(header::CONTENT_LENGTH, slice.len().to_string())
                        .header(
                            header::CONTENT_RANGE,
                            format!("bytes {start}-{end}/{total}"),
                        )
                        .body(Body::from(slice))
                        .unwrap();
                }
            }
        }
    }

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "audio/flac")
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, total.to_string())
        .body(Body::from((*state.payload).clone()))
        .unwrap()
}

async fn mock_cover_art(
    State(state): State<MockNavState>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    if !check_subsonic_auth(&state, &params) {
        return Response::builder()
            .status(StatusCode::UNAUTHORIZED)
            .body(Body::empty())
            .unwrap();
    }
    let png = deterministic_png_payload();
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "image/png")
        .header(header::CONTENT_LENGTH, png.len().to_string())
        .body(Body::from(png))
        .unwrap()
}

pub struct TestCompanion {
    pub base_url: String,
    pub ws_url: String,
    pub state: AppState,
    pub data_dir: std::path::PathBuf,
    pub music_dir: std::path::PathBuf,
    _dir: TempDir,
}

pub async fn spawn_companion(navidrome_url: String, jam_cfg: Option<JamConfig>) -> TestCompanion {
    let dir = TempDir::new().unwrap();
    let data_dir = dir.path().join("data");
    let music_dir = dir.path().join("music");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&music_dir).unwrap();

    let cfg = CompanionConfig {
        bind_addr: "127.0.0.1:0".to_string(),
        navidrome_url,
        audiomuse_url: "http://127.0.0.1:9".to_string(),
        music_dir: music_dir.clone(),
        data_dir: data_dir.clone(),
        allowed_users: None,
        public_url: None,
        max_concurrent_ingests: 2,
        jam: jam_cfg.unwrap_or_default(),
    };

    let state = init_state(cfg).await.unwrap();
    let router = build_router(state.clone());

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });

    TestCompanion {
        base_url: format!("http://{addr}"),
        ws_url: format!("ws://{addr}/ws/realtime"),
        state,
        data_dir,
        music_dir,
        _dir: dir,
    }
}

pub async fn send_rt(sink: &mut WsSink, msg: &RealtimeMessage) {
    let text = serde_json::to_string(msg).unwrap();
    sink.send(WsMessage::Text(text.into())).await.unwrap();
}

pub async fn recv_rt(source: &mut WsSource) -> RealtimeMessage {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        let next = tokio::time::timeout(rem, source.next())
            .await
            .expect("WS recv timed out")
            .expect("WS stream closed")
            .expect("WS frame error");
        match next {
            WsMessage::Text(t) => return serde_json::from_str(&t).unwrap(),
            WsMessage::Ping(_) | WsMessage::Pong(_) => continue,
            other => panic!("unexpected WS frame: {other:?}"),
        }
    }
}

pub async fn recv_until<F>(source: &mut WsSource, mut pred: F) -> RealtimeMessage
where
    F: FnMut(&RealtimeMessage) -> bool,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        let next = tokio::time::timeout(rem, source.next())
            .await
            .expect("WS recv_until timed out")
            .expect("WS stream closed")
            .expect("WS frame error");
        if let WsMessage::Text(t) = next {
            let msg: RealtimeMessage = serde_json::from_str(&t).unwrap();
            if pred(&msg) {
                return msg;
            }
        }
    }
}

pub async fn connect_ws_auth(ws_url: &str, hello: RealtimeMessage) -> (WsSink, WsSource) {
    let (ws, _) = connect_async(ws_url).await.expect("WS connect failed");
    let (mut sink, mut source) = ws.split();
    send_rt(&mut sink, &hello).await;
    let ack = recv_rt(&mut source).await;
    match ack {
        RealtimeMessage::AuthAck { ok: true, .. } => (sink, source),
        other => panic!("expected AuthAck ok=true, got {other:?}"),
    }
}

#[allow(dead_code)]
pub async fn connect_ws_auth_with_ip(
    ws_url: &str,
    client_ip: &str,
    hello: RealtimeMessage,
) -> (WsSink, WsSource) {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let mut req = ws_url.into_client_request().expect("valid ws url");
    req.headers_mut()
        .insert("x-real-ip", client_ip.parse().expect("valid ip header"));
    let (ws, _) = connect_async(req).await.expect("WS connect failed");
    let (mut sink, mut source) = ws.split();
    send_rt(&mut sink, &hello).await;
    let ack = recv_rt(&mut source).await;
    match ack {
        RealtimeMessage::AuthAck { ok: true, .. } => (sink, source),
        other => panic!("expected AuthAck ok=true, got {other:?}"),
    }
}
