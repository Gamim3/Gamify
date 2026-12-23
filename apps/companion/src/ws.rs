use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::{
    body::Bytes,
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        ConnectInfo, State,
    },
    http::StatusCode,
    response::IntoResponse,
};
use chrono::Utc;
use emify_core::NavidromeCredentials;
use emify_protocol::{ConnectDevice, RealtimeMessage, RealtimeRole};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, Mutex};
use uuid::Uuid;

use crate::connect::{OutboundFrame, OutboundTx};
use crate::updates::{LocalUpdateArtifact, LocalUpdateManifest};
use crate::AppState;

/// Server-initiated broadcast notifications pushed to authenticated WebSocket clients.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMessage {
    #[serde(rename_all = "camelCase")]
    UpdateAvailable {
        version: String,
        notes: String,
        published_at: Option<String>,
        artifacts: Vec<LocalUpdateArtifact>,
    },
}

/// Broadcast hub for server-pushed WebSocket notifications (e.g. `update_available`).
#[derive(Clone)]
pub struct WsEventHub {
    tx: broadcast::Sender<ServerMessage>,
}

impl Default for WsEventHub {
    fn default() -> Self {
        Self::new()
    }
}

impl WsEventHub {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(64);
        Self { tx }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<ServerMessage> {
        self.tx.subscribe()
    }

    pub fn broadcast(&self, msg: ServerMessage) -> usize {
        self.tx.send(msg).unwrap_or(0)
    }

    pub fn broadcast_update_available(&self, manifest: &LocalUpdateManifest) -> usize {
        self.broadcast(ServerMessage::UpdateAvailable {
            version: manifest.version.clone(),
            notes: manifest.notes.clone(),
            published_at: manifest.published_at.clone(),
            artifacts: manifest.artifacts.clone(),
        })
    }
}

const WS_MAX_MESSAGE_BYTES: usize = 64 * 1024;
const WS_OUTBOUND_CAPACITY: usize = 64;
const WS_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(20);
const WS_IDLE_READ_TIMEOUT: Duration = Duration::from_secs(65);
const WS_AUTH_TIMEOUT: Duration = Duration::from_secs(10);
const WS_WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const WS_SHUTDOWN_CLOSE_TIMEOUT: Duration = Duration::from_millis(250);

#[derive(Clone)]
struct TokenBucket {
    tokens: f64,
    capacity: f64,
    refill_per_sec: f64,
    last_refill: Instant,
}

impl TokenBucket {
    fn new(capacity: f64, refill_per_sec: f64) -> Self {
        Self {
            tokens: capacity,
            capacity,
            refill_per_sec,
            last_refill: Instant::now(),
        }
    }

    fn try_consume(&mut self, cost: f64) -> bool {
        let now = Instant::now();
        let elapsed = now.duration_since(self.last_refill).as_secs_f64();
        self.tokens = (self.tokens + elapsed * self.refill_per_sec).min(self.capacity);
        self.last_refill = now;
        if self.tokens >= cost {
            self.tokens -= cost;
            true
        } else {
            false
        }
    }
}

#[derive(Clone)]
pub struct WsUpgradeRateLimiter {
    buckets: Arc<Mutex<HashMap<IpAddr, TokenBucket>>>,
}

impl Default for WsUpgradeRateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl WsUpgradeRateLimiter {
    pub fn new() -> Self {
        Self {
            buckets: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub async fn check_upgrade(&self, ip: IpAddr) -> bool {
        let mut guard = self.buckets.lock().await;
        if guard.len() > 2048 {
            guard.retain(|_, b| b.last_refill.elapsed() < Duration::from_secs(300));
        }
        let bucket = guard
            .entry(ip)
            .or_insert_with(|| TokenBucket::new(100.0, 5.0));
        bucket.try_consume(1.0)
    }
}

enum SessionIdentity {
    User {
        username: String,
        creds: NavidromeCredentials,
        device_id: String,
        jam_room: Option<(String, String, bool)>, // (room_code, participant_id, is_host)
    },
    Guest {
        room_code: String,
        participant_id: String,
    },
}

fn extract_client_ip(peer: IpAddr, headers: &axum::http::HeaderMap) -> IpAddr {
    crate::extract_client_ip_from_parts(Some(peer), headers)
}

static WS_PREAUTH_SEM: std::sync::OnceLock<Arc<tokio::sync::Semaphore>> =
    std::sync::OnceLock::new();
static WS_PREAUTH_PER_IP: std::sync::OnceLock<Arc<std::sync::Mutex<HashMap<IpAddr, usize>>>> =
    std::sync::OnceLock::new();
const MAX_WS_PREAUTH_CONNS: usize = 64;
const MAX_WS_PREAUTH_CONNS_PER_IP: usize = 4;

struct WsPreauthPermit {
    _global: tokio::sync::OwnedSemaphorePermit,
    ip: IpAddr,
    per_ip: Arc<std::sync::Mutex<HashMap<IpAddr, usize>>>,
}

impl Drop for WsPreauthPermit {
    fn drop(&mut self) {
        if let Ok(mut map) = self.per_ip.lock() {
            if let Some(count) = map.get_mut(&self.ip) {
                if *count <= 1 {
                    map.remove(&self.ip);
                } else {
                    *count -= 1;
                }
            }
        }
    }
}

fn try_acquire_ws_preauth_permit(ip: IpAddr) -> Option<WsPreauthPermit> {
    let per_ip = WS_PREAUTH_PER_IP
        .get_or_init(|| Arc::new(std::sync::Mutex::new(HashMap::new())))
        .clone();
    {
        let mut map = per_ip.lock().ok()?;
        let current = map.get(&ip).copied().unwrap_or(0);
        if current >= MAX_WS_PREAUTH_CONNS_PER_IP {
            return None;
        }
        map.insert(ip, current + 1);
    }

    let preauth_sem = WS_PREAUTH_SEM
        .get_or_init(|| Arc::new(tokio::sync::Semaphore::new(MAX_WS_PREAUTH_CONNS)))
        .clone();
    match preauth_sem.try_acquire_owned() {
        Ok(global) => Some(WsPreauthPermit {
            _global: global,
            ip,
            per_ip,
        }),
        Err(_) => {
            if let Ok(mut map) = per_ip.lock() {
                if let Some(count) = map.get_mut(&ip) {
                    if *count <= 1 {
                        map.remove(&ip);
                    } else {
                        *count -= 1;
                    }
                }
            }
            None
        }
    }
}

fn is_ws_origin_allowed_with_env(
    origin_raw: &str,
    public_url: Option<&str>,
    allowed_origins_env: Option<&str>,
    allow_insecure_cors_env: Option<&str>,
) -> bool {
    let origin = origin_raw.trim().trim_end_matches('/');
    if origin.is_empty() {
        return true;
    }
    // Always allow built-in Electron/Flatpak (including ephemeral 127.0.0.1:<port>) & Tauri native WebView origins
    if crate::is_loopback_desktop_origin(origin) {
        return true;
    }
    if let Some(raw) = allowed_origins_env {
        let mut requested_wildcard = false;
        let mut explicit_entries = Vec::new();
        for item in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            if item == "*" {
                requested_wildcard = true;
            } else {
                explicit_entries.push(item.trim_end_matches('/'));
            }
        }
        if crate::should_allow_wildcard_cors(
            requested_wildcard,
            public_url,
            allow_insecure_cors_env,
        ) {
            return true;
        }
        if explicit_entries
            .iter()
            .any(|item| item.eq_ignore_ascii_case(origin))
        {
            return true;
        }
        if !explicit_entries.is_empty() {
            return false;
        }
    }

    for default_origin in [
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:4173",
        "http://localhost:8080",
        "http://127.0.0.1:8080",
        "http://127.0.0.1:45399",
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
    ] {
        if default_origin.eq_ignore_ascii_case(origin) {
            return true;
        }
    }
    if let Some(pub_url) = public_url.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(parsed) = url::Url::parse(pub_url) {
            let pub_origin = parsed.origin().ascii_serialization();
            if pub_origin.trim_end_matches('/').eq_ignore_ascii_case(origin) {
                return true;
            }
        }
    }
    false
}

fn is_ws_origin_allowed(origin_raw: &str, public_url: Option<&str>) -> bool {
    let allowed_origins = std::env::var("EMIFY_ALLOWED_ORIGINS").ok();
    let allow_insecure = std::env::var("EMIFY_ALLOW_INSECURE_CORS").ok();
    is_ws_origin_allowed_with_env(
        origin_raw,
        public_url,
        allowed_origins.as_deref(),
        allow_insecure.as_deref(),
    )
}

pub async fn ws_handler(
    ws: WebSocketUpgrade,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: axum::http::HeaderMap,
    State(state): State<AppState>,
) -> impl IntoResponse {
    if let Some(origin) = headers.get(axum::http::header::ORIGIN).and_then(|v| v.to_str().ok()) {
        if !is_ws_origin_allowed(origin, state.public_url.as_deref()) {
            return (StatusCode::FORBIDDEN, "WebSocket origin not allowed").into_response();
        }
    }

    let client_ip = extract_client_ip(addr.ip(), &headers);
    if !state.ws_limiter.check_upgrade(client_ip).await {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            "WebSocket upgrade rate limit exceeded",
        )
            .into_response();
    }

    let Some(preauth_permit) = try_acquire_ws_preauth_permit(client_ip) else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            "Too many pending WebSocket handshakes",
        )
            .into_response();
    };

    ws.max_message_size(WS_MAX_MESSAGE_BYTES)
        .max_frame_size(WS_MAX_MESSAGE_BYTES)
        .on_upgrade(move |socket| async move {
            handle_socket(socket, state, preauth_permit).await;
        })
        .into_response()
}

async fn wait_shutdown(rx: &mut tokio::sync::watch::Receiver<bool>) -> bool {
    rx.wait_for(|v| *v).await.is_ok()
}

async fn handle_socket(
    socket: WebSocket,
    state: AppState,
    preauth_permit: WsPreauthPermit,
) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (outbound, mut rx, mut writer_shutdown_rx) = OutboundTx::new(WS_OUTBOUND_CAPACITY);
    let mut writer_send_shutdown_rx = writer_shutdown_rx.clone();
    let mut reader_shutdown_rx = outbound.subscribe_shutdown();
    let writer_shutdown_tx = outbound.shutdown_sender();
    let conn_id = Uuid::new_v4();
    let last_seen = Arc::new(AtomicI64::new(Utc::now().timestamp_millis()));
    let authed = Arc::new(AtomicBool::new(false));
    let writer_authed = authed.clone();
    let mut event_rx = state.ws_events.subscribe();

    let writer_handle = tokio::spawn(async move {
        let mut heartbeat = tokio::time::interval(WS_HEARTBEAT_INTERVAL);
        heartbeat.tick().await;
        loop {
            tokio::select! {
                biased;
                should_close = wait_shutdown(&mut writer_shutdown_rx) => {
                    if should_close {
                        let _ = tokio::time::timeout(
                            WS_SHUTDOWN_CLOSE_TIMEOUT,
                            ws_tx.send(Message::Close(None)),
                        )
                        .await;
                    }
                    break;
                }
                maybe_frame = rx.recv() => {
                    match maybe_frame {
                        Some(OutboundFrame::Text(text)) => {
                            let send_ok = tokio::select! {
                                biased;
                                _ = wait_shutdown(&mut writer_send_shutdown_rx) => false,
                                res = tokio::time::timeout(
                                    WS_WRITE_TIMEOUT,
                                    ws_tx.send(Message::Text(text.into())),
                                ) => matches!(res, Ok(Ok(()))),
                            };
                            if !send_ok {
                                break;
                            }
                        }
                        Some(OutboundFrame::Close) | None => {
                            let _ = tokio::time::timeout(
                                WS_WRITE_TIMEOUT,
                                ws_tx.send(Message::Close(None)),
                            )
                            .await;
                            break;
                        }
                    }
                }
                event_res = event_rx.recv() => {
                    match event_res {
                        Ok(msg) if writer_authed.load(Ordering::Acquire) => {
                            if let Ok(text) = serde_json::to_string(&msg) {
                                let send_ok = tokio::select! {
                                    biased;
                                    _ = wait_shutdown(&mut writer_send_shutdown_rx) => false,
                                    res = tokio::time::timeout(
                                        WS_WRITE_TIMEOUT,
                                        ws_tx.send(Message::Text(text.into())),
                                    ) => matches!(res, Ok(Ok(()))),
                                };
                                if !send_ok {
                                    break;
                                }
                            }
                        }
                        Ok(_) => {}
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
                _ = heartbeat.tick() => {
                    let ping_ok = tokio::select! {
                        biased;
                        _ = wait_shutdown(&mut writer_send_shutdown_rx) => false,
                        res = tokio::time::timeout(
                            WS_WRITE_TIMEOUT,
                            ws_tx.send(Message::Ping(Bytes::new())),
                        ) => matches!(res, Ok(Ok(()))),
                    };
                    if !ping_ok {
                        break;
                    }
                }
            }
        }
        // Wake handle_socket immediately if writer exited on TCP write error/timeout
        let _ = writer_shutdown_tx.send(true);
    });

    // Step 1: Authenticate within 10 seconds via `auth_hello`
    let identity = match authenticate_ws(&mut ws_rx, &outbound, conn_id, &state).await {
        Some(id) => id,
        None => {
            drop(preauth_permit);
            outbound.close();
            drop(outbound);
            let _ = writer_handle.await;
            return;
        }
    };
    // Release the pre-auth handshake slot once authentication succeeds
    drop(preauth_permit);
    authed.store(true, Ordering::Release);

    // Step 2: Main inbound message loop with rate limiting, malformed JSON handling & idle timeout
    let mut msg_bucket = TokenBucket::new(40.0, 20.0);
    let mut rate_violations: u32 = 0;
    let mut malformed_count: u32 = 0;

    loop {
        let next_res = tokio::select! {
            biased;
            _ = reader_shutdown_rx.wait_for(|v| *v) => break,
            res = tokio::time::timeout(WS_IDLE_READ_TIMEOUT, ws_rx.next()) => res,
        };
        let frame = match next_res {
            Ok(Some(Ok(msg))) => msg,
            Ok(Some(Err(_))) | Ok(None) | Err(_) => break,
        };

        last_seen.store(Utc::now().timestamp_millis(), Ordering::Relaxed);
        if let SessionIdentity::User {
            ref username,
            ref device_id,
            ..
        } = identity
        {
            state
                .connect
                .touch_heartbeat(username, device_id, conn_id)
                .await;
        }

        match frame {
            Message::Text(text) => {
                if !msg_bucket.try_consume(1.0) {
                    rate_violations += 1;
                    outbound.send_msg(&RealtimeMessage::Error {
                        code: "rate_limited".to_string(),
                        message: "Too many WebSocket messages".to_string(),
                    });
                    if rate_violations > 3 {
                        break;
                    }
                    continue;
                }

                let parsed: RealtimeMessage = match serde_json::from_str(&text) {
                    Ok(m) => m,
                    Err(e) => {
                        malformed_count += 1;
                        outbound.send_msg(&RealtimeMessage::Error {
                            code: "invalid_message".to_string(),
                            message: format!("Malformed JSON payload: {e}"),
                        });
                        if malformed_count > 10 {
                            break;
                        }
                        continue;
                    }
                };

                match parsed {
                    RealtimeMessage::Ping { client_ts_ms } => {
                        outbound.send_msg(&RealtimeMessage::Pong {
                            client_ts_ms,
                            server_ts_ms: Some(Utc::now().timestamp_millis()),
                        });
                    }
                    RealtimeMessage::Pong { .. } => {}
                    RealtimeMessage::AuthHello { .. } => {
                        outbound.send_msg(&RealtimeMessage::Error {
                            code: "already_authenticated".to_string(),
                            message: "WebSocket session is already authenticated".to_string(),
                        });
                    }
                    RealtimeMessage::DeviceAnnounce { device } => match &identity {
                        SessionIdentity::User {
                            username,
                            device_id,
                            ..
                        } => {
                            state
                                .connect
                                .update_device_announce(username, device_id, device)
                                .await;
                        }
                        SessionIdentity::Guest { .. } => {
                            send_forbidden(&outbound);
                        }
                    },
                    msg @ RealtimeMessage::PlaybackState { .. } => match &identity {
                        SessionIdentity::User {
                            username,
                            device_id,
                            ..
                        } => {
                            state
                                .connect
                                .handle_playback_state(username, device_id, msg)
                                .await;
                        }
                        SessionIdentity::Guest { .. } => {
                            send_forbidden(&outbound);
                        }
                    },
                    msg @ RealtimeMessage::RemoteCommand { .. } => match &identity {
                        SessionIdentity::User {
                            username,
                            creds,
                            device_id,
                            ..
                        } => {
                            state
                                .connect
                                .handle_remote_command(
                                    username,
                                    device_id,
                                    msg,
                                    creds,
                                    &state.cast,
                                )
                                .await;
                        }
                        SessionIdentity::Guest { .. } => {
                            send_forbidden(&outbound);
                        }
                    },
                    msg @ RealtimeMessage::PlaybackTransfer { .. } => match &identity {
                        SessionIdentity::User {
                            username,
                            creds,
                            device_id,
                            ..
                        } => {
                            state
                                .connect
                                .handle_playback_transfer(
                                    username,
                                    device_id,
                                    msg,
                                    creds,
                                    &state.cast,
                                )
                                .await;
                        }
                        SessionIdentity::Guest { .. } => {
                            send_forbidden(&outbound);
                        }
                    },
                    RealtimeMessage::CastCommand {
                        target_id,
                        action,
                        track_id,
                        position_ms,
                        volume,
                    } => match &identity {
                        SessionIdentity::User { creds, .. } => {
                            match state
                                .cast
                                .control(
                                    &target_id,
                                    action,
                                    track_id,
                                    position_ms,
                                    volume,
                                    creds,
                                    None,
                                )
                                .await
                            {
                                Ok(_) => {
                                    let snap = state.cast.list_snapshot().await;
                                    outbound.send_msg(&RealtimeMessage::CastTargets {
                                        targets: snap.targets,
                                        diagnostics: Some(snap.diagnostics),
                                    });
                                }
                                Err(e) => {
                                    outbound.send_msg(&RealtimeMessage::Error {
                                        code: "cast_error".to_string(),
                                        message: e,
                                    });
                                }
                            }
                        }
                        SessionIdentity::Guest { .. } => {
                            send_forbidden(&outbound);
                        }
                    },
                    msg @ RealtimeMessage::JamCommand { .. } => match &identity {
                        SessionIdentity::User {
                            jam_room: Some((code, pid, is_host)),
                            ..
                        } => {
                            state
                                .jam
                                .handle_ws_command(code, pid, *is_host, &outbound, msg)
                                .await;
                        }
                        SessionIdentity::User { jam_room: None, .. } => {
                            outbound.send_msg(&RealtimeMessage::Error {
                                code: "not_in_jam".to_string(),
                                message: "Connect WS with roomCode to send Jam commands"
                                    .to_string(),
                            });
                        }
                        SessionIdentity::Guest {
                            room_code,
                            participant_id,
                            ..
                        } => {
                            state
                                .jam
                                .handle_ws_command(room_code, participant_id, false, &outbound, msg)
                                .await;
                        }
                    },
                    RealtimeMessage::JamReaction { emoji, .. } => match &identity {
                        SessionIdentity::User {
                            jam_room: Some((code, pid, _)),
                            ..
                        } => {
                            state
                                .jam
                                .handle_ws_reaction(code, pid, &outbound, &emoji)
                                .await;
                        }
                        SessionIdentity::Guest {
                            room_code,
                            participant_id,
                            ..
                        } => {
                            state
                                .jam
                                .handle_ws_reaction(room_code, participant_id, &outbound, &emoji)
                                .await;
                        }
                        SessionIdentity::User { jam_room: None, .. } => {}
                    },
                    _ => {}
                }
            }
            Message::Ping(_) | Message::Pong(_) => {}
            Message::Close(_) => break,
            Message::Binary(_) => {
                outbound.send_msg(&RealtimeMessage::Error {
                    code: "unsupported_frame".to_string(),
                    message: "Binary WebSocket frames are not supported".to_string(),
                });
            }
        }
    }

    // Step 3: Cleanup on disconnect
    match identity {
        SessionIdentity::User {
            username,
            device_id,
            jam_room,
            ..
        } => {
            state
                .connect
                .unregister_device(&username, &device_id, conn_id)
                .await;
            if let Some((code, _, _)) = jam_room {
                state.jam.handle_disconnect(&code, conn_id).await;
            }
        }
        SessionIdentity::Guest { room_code, .. } => {
            state.jam.handle_disconnect(&room_code, conn_id).await;
        }
    }

    outbound.close();
    drop(outbound);
    let _ = writer_handle.await;
}

fn send_forbidden(outbound: &OutboundTx) {
    outbound.send_msg(&RealtimeMessage::Error {
        code: "forbidden".to_string(),
        message: "Guests cannot control Connect or Cast devices".to_string(),
    });
}

async fn authenticate_ws(
    ws_rx: &mut futures_util::stream::SplitStream<WebSocket>,
    outbound: &OutboundTx,
    conn_id: Uuid,
    state: &AppState,
) -> Option<SessionIdentity> {
    let deadline = Instant::now() + WS_AUTH_TIMEOUT;
    let hello = loop {
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            outbound.send_msg(&RealtimeMessage::Error {
                code: "auth_timeout".to_string(),
                message: "Timed out waiting for auth_hello".to_string(),
            });
            return None;
        }
        let next = tokio::time::timeout(rem, ws_rx.next()).await;
        let frame = match next {
            Ok(Some(Ok(m))) => m,
            _ => return None,
        };
        match frame {
            Message::Ping(_) | Message::Pong(_) => continue,
            Message::Text(raw) => match serde_json::from_str::<RealtimeMessage>(&raw) {
                Ok(RealtimeMessage::AuthHello {
                    device_id,
                    device_name,
                    platform,
                    user,
                    password,
                    session_token,
                    guest_token,
                    room_code,
                }) => {
                    break (
                        device_id,
                        device_name,
                        platform,
                        user,
                        password,
                        session_token,
                        guest_token,
                        room_code,
                    )
                }
                Ok(_) => {
                    outbound.send_msg(&RealtimeMessage::Error {
                        code: "auth_required".to_string(),
                        message: "First message must be auth_hello".to_string(),
                    });
                    return None;
                }
                Err(e) => {
                    outbound.send_msg(&RealtimeMessage::Error {
                        code: "invalid_message".to_string(),
                        message: format!("Malformed JSON in auth_hello: {e}"),
                    });
                    return None;
                }
            },
            _ => return None,
        }
    };

    let (device_id, device_name, platform, user, password, session_token, guest_token, room_code) =
        hello;
    if device_id.trim().is_empty() || device_id.len() > 128 || device_name.len() > 128 {
        outbound.send_msg(&RealtimeMessage::AuthAck {
            ok: false,
            device_id,
            role: RealtimeRole::None,
            server_ts_ms: Utc::now().timestamp_millis(),
            error: Some("Invalid deviceId or deviceName".to_string()),
        });
        return None;
    }

    // Case 1: Authenticated Navidrome user via sessionToken, user/password, or local GCI loopback
    let trimmed_session_token = session_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let has_user_creds = user.is_some() && password.is_some();
    let use_local_gci = state.auth.is_local_gci_mode() && guest_token.is_none();
    if trimmed_session_token.is_some() || has_user_creds || use_local_gci {
        let auth_result = if let Some(tok) = trimmed_session_token {
            state.auth.verify_session_token(tok).await
        } else {
            let u = user.as_deref().unwrap_or("");
            let p = password.as_deref().unwrap_or("");
            state.auth.verify_user(u, p).await
        };
        match auth_result {
            Ok(creds) => {
                let server_ts_ms = Utc::now().timestamp_millis();
                let ack_msg = RealtimeMessage::AuthAck {
                    ok: true,
                    device_id: device_id.clone(),
                    role: RealtimeRole::User,
                    server_ts_ms,
                    error: None,
                };

                let jam_code = room_code
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());

                let (jam_room, jam_session_opt) = if let Some(code) = jam_code {
                    match state
                        .jam
                        .join_ws_user(
                            code,
                            &creds.username,
                            &device_id,
                            &device_name,
                            conn_id,
                            outbound.clone(),
                            Some(&ack_msg),
                        )
                        .await
                    {
                        Ok((pid, is_host, session)) => {
                            (Some((code.to_ascii_uppercase(), pid, is_host)), Some(session))
                        }
                        Err(err) => {
                            outbound.send_msg(&RealtimeMessage::AuthAck {
                                ok: false,
                                device_id,
                                role: RealtimeRole::None,
                                server_ts_ms: Utc::now().timestamp_millis(),
                                error: Some(err),
                            });
                            return None;
                        }
                    }
                } else {
                    outbound.send_msg(&ack_msg);
                    (None, None)
                };

                let device = ConnectDevice {
                    device_id: device_id.clone(),
                    name: if device_name.trim().is_empty() {
                        "Emify Device".to_string()
                    } else {
                        device_name.clone()
                    },
                    platform,
                    is_active: false,
                    volume: 100,
                    last_seen: server_ts_ms,
                    capabilities: vec![
                        "play".into(),
                        "pause".into(),
                        "seek".into(),
                        "volume".into(),
                    ],
                    owner_user: Some(creds.username.clone()),
                };

                state
                    .connect
                    .register_device(&creds.username, device, conn_id, outbound.clone())
                    .await;

                let cast_snap = state.cast.list_snapshot().await;
                outbound.send_msg(&RealtimeMessage::CastTargets {
                    targets: cast_snap.targets,
                    diagnostics: Some(cast_snap.diagnostics),
                });

                if let Some(session) = jam_session_opt {
                    outbound.send_msg(&RealtimeMessage::JamStateSync {
                        session,
                        server_ts_ms: Utc::now().timestamp_millis(),
                    });
                }

                return Some(SessionIdentity::User {
                    username: creds.username.clone(),
                    creds,
                    device_id,
                    jam_room,
                });
            }
            Err((_, err_msg)) => {
                outbound.send_msg(&RealtimeMessage::AuthAck {
                    ok: false,
                    device_id,
                    role: RealtimeRole::None,
                    server_ts_ms: Utc::now().timestamp_millis(),
                    error: Some(err_msg),
                });
                return None;
            }
        }
    }

    // Case 2: Jam Guest
    if let (Some(tok), Some(code)) = (guest_token.as_deref(), room_code.as_deref()) {
        match state
            .jam
            .verify_ws_guest(code, tok, &device_name, conn_id, outbound.clone())
            .await
        {
            Ok((participant_id, session)) => {
                let now_ms = Utc::now().timestamp_millis();
                outbound.send_msg(&RealtimeMessage::AuthAck {
                    ok: true,
                    device_id: device_id.clone(),
                    role: RealtimeRole::Guest,
                    server_ts_ms: now_ms,
                    error: None,
                });
                outbound.send_msg(&RealtimeMessage::JamStateSync {
                    session,
                    server_ts_ms: now_ms,
                });
                return Some(SessionIdentity::Guest {
                    room_code: code.trim().to_ascii_uppercase(),
                    participant_id,
                });
            }
            Err(err_msg) => {
                outbound.send_msg(&RealtimeMessage::AuthAck {
                    ok: false,
                    device_id,
                    role: RealtimeRole::None,
                    server_ts_ms: Utc::now().timestamp_millis(),
                    error: Some(err_msg),
                });
                return None;
            }
        }
    }

    // Case 3: Neither
    outbound.send_msg(&RealtimeMessage::AuthAck {
        ok: false,
        device_id,
        role: RealtimeRole::None,
        server_ts_ms: Utc::now().timestamp_millis(),
        error: Some("Missing Navidrome credentials or Jam guest token".to_string()),
    });
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ws_origin_wildcard_respects_public_url_guardrail_m4() {
        // When EMIFY_PUBLIC_URL is set, `*` must NOT allow arbitrary origins unless explicitly overridden
        assert!(!is_ws_origin_allowed_with_env(
            "https://evil.example.com",
            Some("https://music.example.com"),
            Some("*"),
            None,
        ));
        // Public URL itself is still allowed when `*` is rejected
        assert!(is_ws_origin_allowed_with_env(
            "https://music.example.com",
            Some("https://music.example.com"),
            Some("*"),
            None,
        ));
        // Explicit override allows wildcard
        assert!(is_ws_origin_allowed_with_env(
            "https://evil.example.com",
            Some("https://music.example.com"),
            Some("*"),
            Some("1"),
        ));
        // Without public_url, wildcard is allowed (matching lib.rs)
        assert!(is_ws_origin_allowed_with_env(
            "https://any.example.com",
            None,
            Some("*"),
            None,
        ));
    }

    #[test]
    fn ws_preauth_per_ip_cap_enforces_limit_and_releases_on_drop() {
        let ip: IpAddr = "198.51.100.77".parse().unwrap();
        let mut permits = Vec::new();
        for _ in 0..MAX_WS_PREAUTH_CONNS_PER_IP {
            permits.push(
                try_acquire_ws_preauth_permit(ip)
                    .expect("permit within per-IP cap should succeed"),
            );
        }
        assert!(try_acquire_ws_preauth_permit(ip).is_none());

        // Dropping one permit frees a slot for the same IP
        permits.pop();
        let reused = try_acquire_ws_preauth_permit(ip);
        assert!(reused.is_some());
    }
}
