use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::Response,
    Json,
};
use chrono::Utc;
use emify_core::{NavidromeClient, NavidromeCredentials, SubsonicSong};
use emify_protocol::{
    JamCommandAction, JamParticipant, JamPermissions, JamQueueItem, JamSession, JamTrackRef,
    RealtimeMessage,
};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::RwLock;
use uuid::Uuid;

use crate::connect::OutboundTx;
use crate::AppState;

const CODE_ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

#[derive(Debug, Clone)]
pub struct JamConfig {
    pub host_disconnect_grace: Duration,
    pub room_idle_ttl: Duration,
    pub room_max_ttl: Duration,
    pub reaper_interval: Duration,
    pub max_rooms: usize,
    pub max_rooms_per_user: usize,
    pub max_participants_per_room: usize,
    pub max_queue_items: usize,
    pub max_search_context_tracks: usize,
}

impl Default for JamConfig {
    fn default() -> Self {
        Self {
            host_disconnect_grace: Duration::from_secs(120),
            room_idle_ttl: Duration::from_secs(4 * 3600),
            room_max_ttl: Duration::from_secs(24 * 3600),
            reaper_interval: Duration::from_secs(15),
            max_rooms: 100,
            max_rooms_per_user: 5,
            max_participants_per_room: 50,
            max_queue_items: 200,
            max_search_context_tracks: 2000,
        }
    }
}

#[derive(Debug, Clone)]
struct CachedTrackMeta {
    track_ref: JamTrackRef,
    cover_art_id: Option<String>,
}

#[derive(Debug, Clone)]
struct SlidingWindowCounter {
    window_start: Instant,
    count: u32,
}

impl SlidingWindowCounter {
    fn new() -> Self {
        Self {
            window_start: Instant::now(),
            count: 0,
        }
    }

    fn allow(&mut self, max_count: u32, window: Duration) -> bool {
        let now = Instant::now();
        if now.duration_since(self.window_start) >= window {
            self.window_start = now;
            self.count = 0;
        }
        if self.count >= max_count {
            false
        } else {
            self.count += 1;
            true
        }
    }
}

struct JamSubscriber {
    participant_id: String,
    is_host: bool,
    outbound: OutboundTx,
}

struct JamRoomRuntime {
    session: JamSession,
    host_creds: NavidromeCredentials,
    host_token: String,
    guest_invite_token: String,
    participant_tokens: HashMap<String, String>,
    participant_display_names: HashMap<String, String>,
    user_participant_ids: HashMap<String, String>,
    revoked_participant_ids: HashSet<String>,
    revoked_usernames: HashSet<String>,
    allowed_order: VecDeque<String>,
    allowed_tracks: HashMap<String, CachedTrackMeta>,
    cmd_rate_limits: HashMap<String, SlidingWindowCounter>,
    search_rate_limits: HashMap<String, SlidingWindowCounter>,
    reaction_rate_limits: HashMap<String, SlidingWindowCounter>,
    reaction_count: u32,
    started_at_ms: i64,
    created_at: Instant,
    last_activity_at: Instant,
    host_disconnected_at: Option<Instant>,
    subscribers: HashMap<Uuid, JamSubscriber>,
    vote_skip_enabled: bool,
    cached_lyrics_track_id: Option<String>,
    cached_lyrics_synced: bool,
    cached_lyrics_lines: Vec<JamLyricLine>,
    cached_lyrics_source: String,
}

impl JamRoomRuntime {
    fn record_allowed_track(
        &mut self,
        track_ref: JamTrackRef,
        cover_art_id: Option<String>,
        cap: usize,
    ) {
        let tid = track_ref.track_id.clone();
        if !self.allowed_tracks.contains_key(&tid) {
            if self.allowed_order.len() >= cap {
                if let Some(oldest) = self.allowed_order.pop_front() {
                    self.allowed_tracks.remove(&oldest);
                }
            }
            self.allowed_order.push_back(tid.clone());
        }
        let preserved_cover = cover_art_id.or_else(|| {
            self.allowed_tracks
                .get(&tid)
                .and_then(|existing| existing.cover_art_id.clone())
        });
        self.allowed_tracks.insert(
            tid,
            CachedTrackMeta {
                track_ref,
                cover_art_id: preserved_cover,
            },
        );
    }

    fn is_track_allowed(&self, track_id: &str) -> bool {
        self.session
            .current_track
            .as_ref()
            .is_some_and(|t| t.track_id == track_id)
            || self.session.queue.iter().any(|q| q.track_id == track_id)
            || self.allowed_tracks.contains_key(track_id)
    }

    fn sync_message(&self) -> RealtimeMessage {
        RealtimeMessage::JamStateSync {
            session: self.session.clone(),
            server_ts_ms: Utc::now().timestamp_millis(),
        }
    }

    fn subscriber_targets(&self) -> Vec<OutboundTx> {
        self.subscribers
            .values()
            .map(|s| s.outbound.clone())
            .collect()
    }
}

#[derive(Clone)]
pub struct JamManager {
    rooms: Arc<RwLock<HashMap<String, JamRoomRuntime>>>,
    config: JamConfig,
    http: Client,
    stream_http: Client,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateJamRequest {
    pub host_device_id: String,
    pub host_display_name: Option<String>,
    #[serde(default)]
    pub party_remote_only: bool,
    pub permissions: Option<JamPermissions>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateJamResponse {
    pub session: JamSession,
    pub host_token: String,
    pub guest_token: String,
    pub invite_path: String,
    pub qr_payload: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct JamLyricLine {
    pub time_ms: u64,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JamLyricsPayload {
    pub room_code: String,
    pub track_id: Option<String>,
    pub synced: bool,
    pub lines: Vec<JamLyricLine>,
    pub source: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishJamLyricsRequest {
    pub track_id: String,
    #[serde(default)]
    pub synced: bool,
    pub lines: Vec<JamLyricLine>,
    #[serde(default)]
    pub source: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetVoteSkipConfigRequest {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub participant_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoteSkipConfigResponse {
    pub room_code: String,
    pub vote_skip_enabled: bool,
    pub active_voters: usize,
    pub threshold: usize,
    #[serde(default)]
    pub voted: bool,
    #[serde(default)]
    pub skipped: bool,
    #[serde(default)]
    pub skip_voter_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_track_id: Option<String>,
}

/// Computes the 50% Vote-to-Skip threshold: `skip_voter_ids.len() * 2 >= active_member_count.max(2)`.
pub fn vote_skip_threshold(active_member_count: usize) -> usize {
    active_member_count.max(2).div_ceil(2)
}

/// Parses standard `[mm:ss.xx]` or `[mm:ss.xxx]` LRC lines into sorted `JamLyricLine` entries.
pub fn parse_lrc_lines(raw_lrc: &str) -> Vec<JamLyricLine> {
    let mut lines = Vec::new();
    for raw_line in raw_lrc.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut rest = trimmed;
        let mut timestamps: Vec<u64> = Vec::new();
        while rest.starts_with('[') {
            let Some(end) = rest.find(']') else {
                break;
            };
            let tag = &rest[1..end];
            if let Some((min_s, sec_s)) = tag.split_once(':') {
                if let (Ok(mins), Ok(secs)) = (min_s.parse::<u64>(), sec_s.parse::<f64>()) {
                    if secs.is_finite() && secs >= 0.0 {
                        timestamps.push(mins * 60_000 + (secs * 1000.0).round() as u64);
                    }
                }
            }
            rest = &rest[end + 1..];
        }
        let text = rest.trim();
        if text.is_empty() || timestamps.is_empty() {
            continue;
        }
        for ts in timestamps {
            lines.push(JamLyricLine {
                time_ms: ts,
                text: text.to_string(),
            });
        }
    }
    lines.sort_by_key(|l| l.time_ms);
    lines
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicJamSummary {
    pub room_code: String,
    pub host_user: String,
    pub party_remote_only: bool,
    pub queue_locked: bool,
    pub participant_count: usize,
    pub is_playing: bool,
    pub current_track: Option<JamTrackRef>,
    pub permissions: JamPermissions,
    pub vote_skip_enabled: bool,
    pub expires_in_secs: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinJamRequest {
    pub guest_token: Option<String>,
    pub display_name: Option<String>,
    pub device_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinJamResponse {
    pub session: JamSession,
    pub participant_id: String,
    pub participant_token: String,
    pub is_guest: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RotateInviteResponse {
    pub room_code: String,
    pub guest_token: String,
    pub invite_path: String,
    pub qr_payload: String,
}

#[derive(Debug, Deserialize)]
pub struct JamSearchQuery {
    pub q: String,
    pub limit: Option<usize>,
    pub token: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JamSearchResponse {
    pub room_code: String,
    pub tracks: Vec<JamTrackRef>,
}

#[derive(Debug, Deserialize)]
pub struct JamMediaQuery {
    pub kind: Option<String>,
    pub token: Option<String>,
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let ha = Sha256::digest(a.as_bytes());
    let hb = Sha256::digest(b.as_bytes());
    let mut diff = 0u8;
    for (x, y) in ha.iter().zip(hb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn generate_room_code() -> String {
    let bytes = Uuid::new_v4().into_bytes();
    let suffix: String = bytes[..8]
        .iter()
        .map(|b| CODE_ALPHABET[(*b as usize) % CODE_ALPHABET.len()] as char)
        .collect();
    format!("EMIFY-{suffix}")
}

fn generate_secret_token() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

fn sanitize_display_name(raw: Option<&str>, fallback: &str) -> String {
    let cleaned: String = raw
        .unwrap_or("")
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(40)
        .collect();
    if cleaned.is_empty() {
        fallback.to_string()
    } else {
        cleaned
    }
}

fn extract_jam_token(headers: &HeaderMap, query_token: Option<&str>) -> Option<String> {
    if let Some(t) = query_token.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(t.to_string());
    }
    if let Some(t) = headers
        .get("x-jam-token")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(t.to_string());
    }
    if let Some(t) = headers
        .get("x-jam-host-token")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(t.to_string());
    }
    headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

impl JamManager {
    pub fn new(config: JamConfig, http: Client, stream_http: Client) -> Self {
        Self {
            rooms: Arc::new(RwLock::new(HashMap::new())),
            config,
            http,
            stream_http,
        }
    }

    pub fn config(&self) -> &JamConfig {
        &self.config
    }

    pub async fn create_session(
        &self,
        creds: NavidromeCredentials,
        req: CreateJamRequest,
    ) -> Result<CreateJamResponse, (StatusCode, String)> {
        let host_device_id = req.host_device_id.trim();
        if host_device_id.is_empty() || host_device_id.len() > 128 {
            return Err((
                StatusCode::BAD_REQUEST,
                "hostDeviceId must be between 1 and 128 characters".to_string(),
            ));
        }

        let mut guard = self.rooms.write().await;
        if guard.len() >= self.config.max_rooms {
            return Err((
                StatusCode::TOO_MANY_REQUESTS,
                "Maximum number of active Jam rooms reached".to_string(),
            ));
        }
        let user_room_count = guard
            .values()
            .filter(|r| r.session.host_user.eq_ignore_ascii_case(&creds.username))
            .count();
        if user_room_count >= self.config.max_rooms_per_user {
            return Err((
                StatusCode::TOO_MANY_REQUESTS,
                "Maximum number of active Jam rooms per user reached".to_string(),
            ));
        }

        let mut code = generate_room_code();
        while guard.contains_key(&code) {
            code = generate_room_code();
        }

        let now_ms = Utc::now().timestamp_millis();
        let host_participant_id = format!("host-{}", &Uuid::new_v4().simple().to_string()[..12]);
        let host_name = sanitize_display_name(
            req.host_display_name.as_deref(),
            &creds.username,
        );

        let mut participant_display_names = HashMap::new();
        participant_display_names.insert(host_participant_id.clone(), host_name.clone());
        let mut user_participant_ids = HashMap::new();
        user_participant_ids.insert(
            creds.username.trim().to_ascii_lowercase(),
            host_participant_id.clone(),
        );

        let host_token = generate_secret_token();
        let guest_token = generate_secret_token();

        let session = JamSession {
            room_code: code.clone(),
            host_device_id: host_device_id.to_string(),
            host_user: creds.username.clone(),
            party_remote_only: req.party_remote_only,
            queue_locked: false,
            permissions: req.permissions.unwrap_or_default(),
            participants: vec![JamParticipant {
                participant_id: host_participant_id,
                display_name: host_name,
                is_guest: false,
                is_host: true,
                joined_at: now_ms,
            }],
            queue: Vec::new(),
            current_track: None,
            position_ms: 0,
            is_playing: false,
            anchor_server_ts_ms: now_ms,
            skip_voter_ids: Vec::new(),
        };

        let now = Instant::now();
        guard.insert(
            code.clone(),
            JamRoomRuntime {
                session: session.clone(),
                host_creds: creds,
                host_token: host_token.clone(),
                guest_invite_token: guest_token.clone(),
                participant_tokens: HashMap::new(),
                participant_display_names,
                user_participant_ids,
                revoked_participant_ids: HashSet::new(),
                revoked_usernames: HashSet::new(),
                allowed_order: VecDeque::new(),
                allowed_tracks: HashMap::new(),
                cmd_rate_limits: HashMap::new(),
                search_rate_limits: HashMap::new(),
                reaction_rate_limits: HashMap::new(),
                reaction_count: 0,
                started_at_ms: Utc::now().timestamp_millis(),
                created_at: now,
                last_activity_at: now,
                host_disconnected_at: None,
                subscribers: HashMap::new(),
                vote_skip_enabled: true,
                cached_lyrics_track_id: None,
                cached_lyrics_synced: false,
                cached_lyrics_lines: Vec::new(),
                cached_lyrics_source: "none".to_string(),
            },
        );

        let invite_path = format!("/jam/{code}?token={guest_token}");
        Ok(CreateJamResponse {
            session,
            host_token,
            guest_token,
            invite_path: invite_path.clone(),
            qr_payload: invite_path,
        })
    }

    pub async fn get_public_summary(&self, raw_code: &str) -> Option<PublicJamSummary> {
        let code = raw_code.trim().to_ascii_uppercase();
        let guard = self.rooms.read().await;
        let room = guard.get(&code)?;
        let elapsed = room.last_activity_at.elapsed();
        let expires_in_secs = self
            .config
            .room_idle_ttl
            .saturating_sub(elapsed)
            .as_secs();

        Some(PublicJamSummary {
            room_code: room.session.room_code.clone(),
            host_user: room.session.host_user.clone(),
            party_remote_only: room.session.party_remote_only,
            queue_locked: room.session.queue_locked,
            participant_count: room.session.participants.len(),
            is_playing: room.session.is_playing,
            current_track: room.session.current_track.clone(),
            permissions: room.session.permissions,
            vote_skip_enabled: room.vote_skip_enabled,
            expires_in_secs,
        })
    }

    pub async fn join_room(
        &self,
        raw_code: &str,
        req: JoinJamRequest,
        nav_user: Option<NavidromeCredentials>,
    ) -> Result<JoinJamResponse, (StatusCode, String)> {
        let code = raw_code.trim().to_ascii_uppercase();
        let (resp, sync_msg, targets) = {
            let mut guard = self.rooms.write().await;
            let room = guard
                .get_mut(&code)
                .ok_or_else(|| (StatusCode::NOT_FOUND, "Jam room not found".to_string()))?;

            let is_guest;
            let participant_id;
            let participant_token;

            if let Some(creds) = nav_user {
                is_guest = false;
                let canonical_user = creds.username.trim().to_ascii_lowercase();
                let is_room_host = creds
                    .username
                    .trim()
                    .eq_ignore_ascii_case(&room.session.host_user);

                if !is_room_host && room.revoked_usernames.contains(&canonical_user) {
                    return Err((
                        StatusCode::FORBIDDEN,
                        "You were removed from this Jam room".to_string(),
                    ));
                }

                let display_name =
                    sanitize_display_name(req.display_name.as_deref(), &creds.username);

                if is_room_host {
                    if let Some(existing) = room.session.participants.iter().find(|p| p.is_host) {
                        participant_id = existing.participant_id.clone();
                    } else {
                        participant_id = room
                            .user_participant_ids
                            .get(&canonical_user)
                            .cloned()
                            .unwrap_or_else(|| {
                                format!("host-{}", &Uuid::new_v4().simple().to_string()[..12])
                            });
                        room.user_participant_ids
                            .insert(canonical_user, participant_id.clone());
                        room.participant_display_names
                            .insert(participant_id.clone(), display_name.clone());
                        room.session.participants.push(JamParticipant {
                            participant_id: participant_id.clone(),
                            display_name,
                            is_guest: false,
                            is_host: true,
                            joined_at: Utc::now().timestamp_millis(),
                        });
                    }
                } else if let Some(existing_pid) =
                    room.user_participant_ids.get(&canonical_user).cloned()
                {
                    if room.revoked_participant_ids.contains(&existing_pid) {
                        return Err((
                            StatusCode::FORBIDDEN,
                            "You were removed from this Jam room".to_string(),
                        ));
                    }
                    if !room
                        .session
                        .participants
                        .iter()
                        .any(|p| p.participant_id == existing_pid && !p.is_host)
                    {
                        if room.session.participants.len() >= self.config.max_participants_per_room
                        {
                            return Err((
                                StatusCode::TOO_MANY_REQUESTS,
                                "Jam room is full".to_string(),
                            ));
                        }
                        room.participant_display_names
                            .insert(existing_pid.clone(), display_name.clone());
                        room.session.participants.push(JamParticipant {
                            participant_id: existing_pid.clone(),
                            display_name,
                            is_guest: false,
                            is_host: false,
                            joined_at: Utc::now().timestamp_millis(),
                        });
                    }
                    participant_id = existing_pid;
                } else {
                    let provided = req.guest_token.as_deref().unwrap_or("").trim();
                    if provided.is_empty() || !constant_time_eq(provided, &room.guest_invite_token)
                    {
                        return Err((
                            StatusCode::UNAUTHORIZED,
                            "Valid Jam invite token required to join this room".to_string(),
                        ));
                    }
                    if room.session.participants.len() >= self.config.max_participants_per_room {
                        return Err((StatusCode::TOO_MANY_REQUESTS, "Jam room is full".to_string()));
                    }
                    participant_id =
                        format!("user-{}", &Uuid::new_v4().simple().to_string()[..12]);
                    room.user_participant_ids
                        .insert(canonical_user, participant_id.clone());
                    room.participant_display_names
                        .insert(participant_id.clone(), display_name.clone());
                    room.session.participants.push(JamParticipant {
                        participant_id: participant_id.clone(),
                        display_name,
                        is_guest: false,
                        is_host: false,
                        joined_at: Utc::now().timestamp_millis(),
                    });
                }

                participant_token = generate_secret_token();
                room.participant_tokens
                    .insert(participant_token.clone(), participant_id.clone());
            } else {
                let supplied_token = req
                    .guest_token
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        (
                            StatusCode::UNAUTHORIZED,
                            "Missing guest invite token".to_string(),
                        )
                    })?;

                // Check if re-joining with existing participant token
                let existing_pid = room
                    .participant_tokens
                    .iter()
                    .find(|(tok, _)| constant_time_eq(tok, supplied_token))
                    .map(|(_, pid)| pid.clone());

                if let Some(pid) = existing_pid {
                    if room.revoked_participant_ids.contains(&pid) {
                        return Err((
                            StatusCode::FORBIDDEN,
                            "You were removed from this Jam room".to_string(),
                        ));
                    }
                    let pid_is_guest = !pid.starts_with("user-") && !pid.starts_with("host-");
                    if !room
                        .session
                        .participants
                        .iter()
                        .any(|p| p.participant_id == pid)
                    {
                        if room.session.participants.len() >= self.config.max_participants_per_room
                        {
                            return Err((
                                StatusCode::TOO_MANY_REQUESTS,
                                "Jam room is full".to_string(),
                            ));
                        }
                        let display_name = room
                            .participant_display_names
                            .get(&pid)
                            .cloned()
                            .unwrap_or_else(|| {
                                sanitize_display_name(req.display_name.as_deref(), "Guest")
                            });
                        room.session.participants.push(JamParticipant {
                            participant_id: pid.clone(),
                            display_name,
                            is_guest: pid_is_guest,
                            is_host: false,
                            joined_at: Utc::now().timestamp_millis(),
                        });
                    }
                    is_guest = room
                        .session
                        .participants
                        .iter()
                        .find(|p| p.participant_id == pid)
                        .map(|p| p.is_guest)
                        .unwrap_or(pid_is_guest);
                    participant_id = pid;
                    participant_token = supplied_token.to_string();
                } else if constant_time_eq(supplied_token, &room.guest_invite_token) {
                    if room.session.participants.len() >= self.config.max_participants_per_room {
                        return Err((StatusCode::TOO_MANY_REQUESTS, "Jam room is full".to_string()));
                    }
                    is_guest = true;
                    participant_id =
                        format!("guest-{}", &Uuid::new_v4().simple().to_string()[..12]);
                    let display_name =
                        sanitize_display_name(req.display_name.as_deref(), "Guest");
                    room.participant_display_names
                        .insert(participant_id.clone(), display_name.clone());
                    room.session.participants.push(JamParticipant {
                        participant_id: participant_id.clone(),
                        display_name,
                        is_guest: true,
                        is_host: false,
                        joined_at: Utc::now().timestamp_millis(),
                    });
                    participant_token = generate_secret_token();
                    room.participant_tokens
                        .insert(participant_token.clone(), participant_id.clone());
                } else {
                    return Err((
                        StatusCode::UNAUTHORIZED,
                        "Invalid or expired guest invite token".to_string(),
                    ));
                }
            }

            room.last_activity_at = Instant::now();
            let resp = JoinJamResponse {
                session: room.session.clone(),
                participant_id,
                participant_token,
                is_guest,
            };
            let sync_msg = room.sync_message();
            let targets = room.subscriber_targets();
            (resp, sync_msg, targets)
        };

        for target in &targets {
            target.send_msg(&sync_msg);
        }

        Ok(resp)
    }

    fn verify_host_in_room(
        room: &JamRoomRuntime,
        headers: &HeaderMap,
        nav_user: Option<&NavidromeCredentials>,
    ) -> Result<(), (StatusCode, String)> {
        if let Some(tok) = headers
            .get("x-jam-host-token")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
        {
            if constant_time_eq(tok, &room.host_token) {
                return Ok(());
            }
        }
        if let Some(creds) = nav_user {
            if creds.username.eq_ignore_ascii_case(&room.session.host_user) {
                return Ok(());
            }
        }
        Err((
            StatusCode::FORBIDDEN,
            "Only the Jam host can perform this action".to_string(),
        ))
    }

    pub async fn handle_ws_reaction(
        &self,
        raw_code: &str,
        participant_id: &str,
        outbound: &OutboundTx,
        emoji_raw: &str,
    ) {
        const ALLOWED_EMOJIS: &[&str] = &["🔥", "❤️", "🙌", "🤯", "🕺", "🎵"];
        let emoji = emoji_raw.trim();
        if !ALLOWED_EMOJIS.contains(&emoji) {
            outbound.send_msg(&RealtimeMessage::Error {
                code: "invalid_reaction".to_string(),
                message: "Unsupported Jam reaction emoji".to_string(),
            });
            return;
        }

        let code = raw_code.trim().to_ascii_uppercase();
        let (targets, msg) = {
            let mut guard = self.rooms.write().await;
            let Some(room) = guard.get_mut(&code) else {
                return;
            };
            let counter = room
                .reaction_rate_limits
                .entry(participant_id.to_string())
                .or_insert_with(SlidingWindowCounter::new);
            if !counter.allow(3, Duration::from_secs(5)) {
                outbound.send_msg(&RealtimeMessage::Error {
                    code: "rate_limited".to_string(),
                    message: "Slow down on Jam reactions".to_string(),
                });
                return;
            }
            room.reaction_count = room.reaction_count.saturating_add(1);
            room.last_activity_at = Instant::now();
            let display_name = room
                .participant_display_names
                .get(participant_id)
                .cloned()
                .unwrap_or_else(|| "Listener".to_string());
            let broadcast = RealtimeMessage::JamReaction {
                room_code: code.clone(),
                participant_id: Some(participant_id.to_string()),
                display_name: Some(display_name),
                emoji: emoji.to_string(),
                ts_ms: Utc::now().timestamp_millis(),
            };
            (room.subscriber_targets(), broadcast)
        };

        for target in &targets {
            target.send_msg(&msg);
        }
    }

    pub async fn snapshot_room_history(
        &self,
        raw_code: &str,
    ) -> Option<emify_protocol::JamHistoryEntry> {
        let code = raw_code.trim().to_ascii_uppercase();
        let guard = self.rooms.read().await;
        let room = guard.get(&code)?;
        let mut tracks: Vec<emify_protocol::JamHistoryTrack> = Vec::new();
        let mut seen = HashSet::new();
        if let Some(cur) = &room.session.current_track {
            if seen.insert(cur.track_id.clone()) {
                tracks.push(emify_protocol::JamHistoryTrack {
                    track_id: cur.track_id.clone(),
                    title: cur.title.clone(),
                    artist: cur.artist.clone(),
                    album: cur.album.clone(),
                    duration_sec: cur.duration_sec,
                });
            }
        }
        for item in &room.session.queue {
            if seen.insert(item.track_id.clone()) {
                tracks.push(emify_protocol::JamHistoryTrack {
                    track_id: item.track_id.clone(),
                    title: item.title.clone(),
                    artist: item.artist.clone(),
                    album: item.album.clone(),
                    duration_sec: item.duration_sec,
                });
            }
        }
        let participants: Vec<String> = room
            .participant_display_names
            .values()
            .cloned()
            .collect();
        Some(emify_protocol::JamHistoryEntry {
            id: format!("jam-{}-{}", code, room.started_at_ms),
            room_code: code,
            host_user: room.session.host_user.clone(),
            started_at_ms: room.started_at_ms,
            ended_at_ms: Utc::now().timestamp_millis(),
            participants,
            tracks,
            reaction_count: room.reaction_count,
        })
    }

    pub async fn rotate_invite(
        &self,
        raw_code: &str,
        headers: &HeaderMap,
        nav_user: Option<&NavidromeCredentials>,
    ) -> Result<RotateInviteResponse, (StatusCode, String)> {
        let code = raw_code.trim().to_ascii_uppercase();
        let mut guard = self.rooms.write().await;
        let room = guard
            .get_mut(&code)
            .ok_or_else(|| (StatusCode::NOT_FOUND, "Jam room not found".to_string()))?;

        Self::verify_host_in_room(room, headers, nav_user)?;

        let new_guest_token = generate_secret_token();
        room.guest_invite_token = new_guest_token.clone();
        room.last_activity_at = Instant::now();

        let invite_path = format!("/jam/{code}?token={new_guest_token}");
        Ok(RotateInviteResponse {
            room_code: code,
            guest_token: new_guest_token,
            invite_path: invite_path.clone(),
            qr_payload: invite_path,
        })
    }

    pub async fn end_room(
        &self,
        raw_code: &str,
        headers: &HeaderMap,
        nav_user: Option<&NavidromeCredentials>,
    ) -> Result<(), (StatusCode, String)> {
        let code = raw_code.trim().to_ascii_uppercase();
        let targets = {
            let mut guard = self.rooms.write().await;
            let room = guard
                .get(&code)
                .ok_or_else(|| (StatusCode::NOT_FOUND, "Jam room not found".to_string()))?;
            Self::verify_host_in_room(room, headers, nav_user)?;
            let removed = guard.remove(&code).unwrap();
            removed.subscriber_targets()
        };

        let end_msg = RealtimeMessage::Error {
            code: "jam_ended".to_string(),
            message: "Host ended the Jam session".to_string(),
        };
        for target in &targets {
            target.send_msg(&end_msg);
            target.close();
        }

        Ok(())
    }

    fn resolve_http_caller(
        room: &JamRoomRuntime,
        headers: &HeaderMap,
        query_token: Option<&str>,
        nav_user: Option<&NavidromeCredentials>,
    ) -> Result<(String, bool), (StatusCode, String)> {
        if let Some(tok) = extract_jam_token(headers, query_token) {
            if constant_time_eq(&tok, &room.host_token) {
                let host_id = room
                    .session
                    .participants
                    .iter()
                    .find(|p| p.is_host)
                    .map(|p| p.participant_id.clone())
                    .unwrap_or_else(|| "host".to_string());
                return Ok((host_id, true));
            }
            if let Some((_, pid)) = room
                .participant_tokens
                .iter()
                .find(|(t, _)| constant_time_eq(t, &tok))
            {
                if room.revoked_participant_ids.contains(pid) {
                    return Err((
                        StatusCode::FORBIDDEN,
                        "Participant access has been revoked".to_string(),
                    ));
                }
                return Ok((pid.clone(), false));
            }
            // M7: Do NOT trust caller-supplied x-jam-participant-id or collapse to an active guest
            // when authenticating with the shared guest_invite_token. Post-join actions require
            // the guest's unique participant_token issued by /join.
            if constant_time_eq(&tok, &room.guest_invite_token) {
                return Ok(("guest-invite".to_string(), false));
            }
            return Err((
                StatusCode::UNAUTHORIZED,
                "Invalid Jam participant token".to_string(),
            ));
        }

        if let Some(creds) = nav_user {
            if creds.username.eq_ignore_ascii_case(&room.session.host_user) {
                let host_id = room
                    .session
                    .participants
                    .iter()
                    .find(|p| p.is_host)
                    .map(|p| p.participant_id.clone())
                    .unwrap_or_else(|| "host".to_string());
                return Ok((host_id, true));
            }
            let canonical = creds.username.trim().to_ascii_lowercase();
            if room.revoked_usernames.contains(&canonical) {
                return Err((
                    StatusCode::FORBIDDEN,
                    "Participant access has been revoked".to_string(),
                ));
            }
            if let Some(pid) = room.user_participant_ids.get(&canonical) {
                if room.revoked_participant_ids.contains(pid) {
                    return Err((
                        StatusCode::FORBIDDEN,
                        "Participant access has been revoked".to_string(),
                    ));
                }
                return Ok((pid.clone(), false));
            }
        }

        Err((
            StatusCode::UNAUTHORIZED,
            "Missing Jam token or host credentials".to_string(),
        ))
    }

    pub async fn search_tracks(
        &self,
        raw_code: &str,
        query: &JamSearchQuery,
        headers: &HeaderMap,
        nav_user: Option<&NavidromeCredentials>,
    ) -> Result<JamSearchResponse, (StatusCode, String)> {
        let q = query.q.trim();
        if q.is_empty() || q.len() > 120 {
            return Err((
                StatusCode::BAD_REQUEST,
                "Search query 'q' must be 1..=120 characters".to_string(),
            ));
        }
        let limit = query.limit.unwrap_or(20).clamp(1, 30) as u32;
        let code = raw_code.trim().to_ascii_uppercase();

        let (host_creds, party_remote_only) = {
            let mut guard = self.rooms.write().await;
            let room = guard
                .get_mut(&code)
                .ok_or_else(|| (StatusCode::NOT_FOUND, "Jam room not found".to_string()))?;

            let (pid, _) =
                Self::resolve_http_caller(room, headers, query.token.as_deref(), nav_user)?;
            let counter = room
                .search_rate_limits
                .entry(pid)
                .or_insert_with(SlidingWindowCounter::new);
            if !counter.allow(20, Duration::from_secs(10)) {
                return Err((
                    StatusCode::TOO_MANY_REQUESTS,
                    "Jam search rate limit exceeded".to_string(),
                ));
            }
            room.last_activity_at = Instant::now();
            (room.host_creds.clone(), room.session.party_remote_only)
        };

        let nav = NavidromeClient::with_client(self.http.clone(), host_creds);
        let result = nav
            .search3(q, limit, 0, 0)
            .await
            .map_err(|e| (StatusCode::BAD_GATEWAY, format!("Navidrome search failed: {e}")))?;

        let mut mapped = Vec::with_capacity(result.song.len());
        {
            let mut guard = self.rooms.write().await;
            if let Some(room) = guard.get_mut(&code) {
                for song in &result.song {
                    let cover_url = Some(format!(
                        "/api/v1/jam/{code}/media/{}?kind=cover",
                        song.id
                    ));
                    let mut track_ref = song.into_jam_track_ref(cover_url);
                    if !party_remote_only {
                        track_ref.stream_url = Some(format!(
                            "/api/v1/jam/{code}/media/{}?kind=stream",
                            song.id
                        ));
                    }
                    room.record_allowed_track(
                        track_ref.clone(),
                        song.cover_art.clone(),
                        self.config.max_search_context_tracks,
                    );
                    mapped.push(track_ref);
                }
            }
        }

        Ok(JamSearchResponse {
            room_code: code,
            tracks: mapped,
        })
    }

    pub async fn recommend_tracks(
        &self,
        raw_code: &str,
        audiomuse_url: &str,
        token: Option<&str>,
        seed_track_id: Option<&str>,
        headers: &HeaderMap,
        nav_user: Option<&NavidromeCredentials>,
    ) -> Result<JamSearchResponse, (StatusCode, String)> {
        let code = raw_code.trim().to_ascii_uppercase();

        let (host_creds, party_remote_only, resolved_seed_id, seed_artist, exclude_ids) = {
            let mut guard = self.rooms.write().await;
            let room = guard
                .get_mut(&code)
                .ok_or_else(|| (StatusCode::NOT_FOUND, "Jam room not found".to_string()))?;

            let (pid, _) = Self::resolve_http_caller(room, headers, token, nav_user)?;
            let counter = room
                .search_rate_limits
                .entry(pid)
                .or_insert_with(SlidingWindowCounter::new);
            if !counter.allow(20, Duration::from_secs(10)) {
                return Err((
                    StatusCode::TOO_MANY_REQUESTS,
                    "Jam recommendation rate limit exceeded".to_string(),
                ));
            }
            room.last_activity_at = Instant::now();

            let mut exclude = std::collections::HashSet::new();
            if let Some(cur) = &room.session.current_track {
                exclude.insert(cur.track_id.clone());
            }
            for item in &room.session.queue {
                exclude.insert(item.track_id.clone());
            }

            let explicit_seed = seed_track_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let fallback_seed = room
                .session
                .queue
                .last()
                .map(|q| (q.track_id.clone(), q.artist.clone()))
                .or_else(|| {
                    room.session
                        .current_track
                        .as_ref()
                        .map(|c| (c.track_id.clone(), c.artist.clone()))
                });

            let seed_id = explicit_seed.or_else(|| fallback_seed.as_ref().map(|(id, _)| id.clone()));
            let seed_art = fallback_seed
                .map(|(_, a)| a)
                .unwrap_or_default();

            (
                room.host_creds.clone(),
                room.session.party_remote_only,
                seed_id,
                seed_art,
                exclude,
            )
        };

        let nav = NavidromeClient::with_client(self.http.clone(), host_creds);
        let mut candidate_songs = Vec::new();

        // 1. Try AudioMuse-AI sonic fingerprint recommendations first
        if let Some(seed_id) = &resolved_seed_id {
            let am = emify_core::audiomuse::AudioMuseClient::with_client(
                self.http.clone(),
                audiomuse_url.to_string(),
            );
            if let Ok(matches) = am.similar_tracks(seed_id, 12).await {
                for m in matches.into_iter().take(10) {
                    if exclude_ids.contains(&m.id) {
                        continue;
                    }
                    if let Ok(song) = nav.get_song(&m.id).await {
                        candidate_songs.push(song);
                    }
                }
            }
        }

        // 2. Fallback to Navidrome artist/catalog search if AudioMuse-AI returned < 4 tracks
        if candidate_songs.len() < 4 {
            let fallback_q = if !seed_artist.trim().is_empty() {
                seed_artist.trim()
            } else {
                "a"
            };
            if let Ok(res) = nav.search3(fallback_q, 14, 0, 0).await {
                for song in res.song {
                    if exclude_ids.contains(&song.id)
                        || candidate_songs.iter().any(|s| s.id == song.id)
                    {
                        continue;
                    }
                    candidate_songs.push(song);
                    if candidate_songs.len() >= 10 {
                        break;
                    }
                }
            }
        }

        let mut mapped = Vec::with_capacity(candidate_songs.len());
        {
            let mut guard = self.rooms.write().await;
            if let Some(room) = guard.get_mut(&code) {
                for song in &candidate_songs {
                    let cover_url = Some(format!(
                        "/api/v1/jam/{code}/media/{}?kind=cover",
                        song.id
                    ));
                    let mut track_ref = song.into_jam_track_ref(cover_url);
                    if !party_remote_only {
                        track_ref.stream_url = Some(format!(
                            "/api/v1/jam/{code}/media/{}?kind=stream",
                            song.id
                        ));
                    }
                    room.record_allowed_track(
                        track_ref.clone(),
                        song.cover_art.clone(),
                        self.config.max_search_context_tracks,
                    );
                    mapped.push(track_ref);
                }
            }
        }

        Ok(JamSearchResponse {
            room_code: code,
            tracks: mapped,
        })
    }

    pub async fn proxy_media(
        &self,
        raw_code: &str,
        track_id: &str,
        query: &JamMediaQuery,
        headers: &HeaderMap,
        nav_user: Option<&NavidromeCredentials>,
    ) -> Result<Response, (StatusCode, String)> {
        let code = raw_code.trim().to_ascii_uppercase();
        let kind = query.kind.as_deref().unwrap_or("stream");
        if kind != "stream" && kind != "cover" {
            return Err((
                StatusCode::BAD_REQUEST,
                "Invalid media kind; expected 'stream' or 'cover'".to_string(),
            ));
        }

        let (host_creds, cover_art_id) = {
            let guard = self.rooms.read().await;
            let room = guard
                .get(&code)
                .ok_or_else(|| (StatusCode::NOT_FOUND, "Jam room not found".to_string()))?;

            let (_, is_host) =
                Self::resolve_http_caller(room, headers, query.token.as_deref(), nav_user)?;

            if !room.is_track_allowed(track_id) {
                return Err((
                    StatusCode::FORBIDDEN,
                    "Track is not part of this Jam session".to_string(),
                ));
            }

            if kind == "stream" && room.session.party_remote_only && !is_host {
                return Err((
                    StatusCode::FORBIDDEN,
                    "Audio streaming is disabled for guests in Party Remote mode".to_string(),
                ));
            }

            let cov = room
                .allowed_tracks
                .get(track_id)
                .and_then(|m| m.cover_art_id.clone())
                .unwrap_or_else(|| track_id.to_string());
            (room.host_creds.clone(), cov)
        };

        let nav = NavidromeClient::with_client(self.stream_http.clone(), host_creds);
        let range = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
        let upstream = if kind == "cover" {
            nav.cover_art_response(&cover_art_id, Some(512)).await
        } else {
            nav.stream_response(track_id, range).await
        }
        .map_err(|e| (StatusCode::BAD_GATEWAY, format!("Upstream Navidrome error: {e}")))?;

        let status = StatusCode::from_u16(upstream.status().as_u16())
            .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let mut builder = Response::builder().status(status);

        let default_ct = if kind == "cover" {
            "image/jpeg"
        } else {
            "audio/mpeg"
        };
        let ct = upstream
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or(default_ct);
        builder = builder.header(header::CONTENT_TYPE, ct);
        builder = builder.header(header::ACCEPT_RANGES, "bytes");

        if kind == "stream" {
            builder = builder.header(header::CACHE_CONTROL, "private, no-store");
        }

        for hdr_name in [header::CONTENT_LENGTH, header::CONTENT_RANGE, header::ETAG] {
            if let Some(val) = upstream.headers().get(&hdr_name) {
                builder = builder.header(&hdr_name, val);
            }
        }

        builder
            .body(Body::from_stream(upstream.bytes_stream()))
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
    }

    pub async fn verify_ws_guest(
        &self,
        raw_code: &str,
        token: &str,
        display_name: &str,
        conn_id: Uuid,
        outbound: OutboundTx,
    ) -> Result<(String, JamSession), String> {
        let code = raw_code.trim().to_ascii_uppercase();
        let (pid, session, sync_msg, existing_targets) = {
            let mut guard = self.rooms.write().await;
            let room = guard
                .get_mut(&code)
                .ok_or_else(|| "Jam room not found".to_string())?;

            let existing_pid = room
                .participant_tokens
                .iter()
                .find(|(tok, _)| constant_time_eq(tok, token))
                .map(|(_, pid)| pid.clone());

            let (pid, added) = if let Some(pid) = existing_pid {
                if room.revoked_participant_ids.contains(&pid) {
                    return Err("Participant was removed from this Jam room".to_string());
                }
                let mut readded = false;
                if !room
                    .session
                    .participants
                    .iter()
                    .any(|p| p.participant_id == pid)
                {
                    if room.session.participants.len() >= self.config.max_participants_per_room {
                        return Err("Jam room is full".to_string());
                    }
                    let name = room
                        .participant_display_names
                        .get(&pid)
                        .cloned()
                        .unwrap_or_else(|| sanitize_display_name(Some(display_name), "Guest"));
                    room.session.participants.push(JamParticipant {
                        participant_id: pid.clone(),
                        display_name: name,
                        is_guest: !pid.starts_with("user-"),
                        is_host: false,
                        joined_at: Utc::now().timestamp_millis(),
                    });
                    readded = true;
                }
                (pid, readded)
            } else if constant_time_eq(token, &room.guest_invite_token) {
                if room.session.participants.len() >= self.config.max_participants_per_room {
                    return Err("Jam room is full".to_string());
                }
                let pid = format!("guest-{}", &Uuid::new_v4().simple().to_string()[..12]);
                let name = sanitize_display_name(Some(display_name), "Guest");
                room.participant_display_names
                    .insert(pid.clone(), name.clone());
                room.session.participants.push(JamParticipant {
                    participant_id: pid.clone(),
                    display_name: name,
                    is_guest: true,
                    is_host: false,
                    joined_at: Utc::now().timestamp_millis(),
                });
                let ptok = generate_secret_token();
                room.participant_tokens.insert(ptok, pid.clone());
                (pid, true)
            } else {
                return Err("Invalid or expired guest invite".to_string());
            };

            let existing_targets = if added {
                room.subscriber_targets()
            } else {
                Vec::new()
            };

            room.last_activity_at = Instant::now();
            room.subscribers.insert(
                conn_id,
                JamSubscriber {
                    participant_id: pid.clone(),
                    is_host: false,
                    outbound,
                },
            );

            (pid, room.session.clone(), room.sync_message(), existing_targets)
        };

        for target in &existing_targets {
            target.send_msg(&sync_msg);
        }

        Ok((pid, session))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn join_ws_user(
        &self,
        raw_code: &str,
        username: &str,
        device_id: &str,
        display_name: &str,
        conn_id: Uuid,
        outbound: OutboundTx,
        auth_ack: Option<&RealtimeMessage>,
    ) -> Result<(String, bool, JamSession), String> {
        let code = raw_code.trim().to_ascii_uppercase();
        let (pid, is_host, session, sync_msg, existing_targets) = {
            let mut guard = self.rooms.write().await;
            let room = guard
                .get_mut(&code)
                .ok_or_else(|| "Jam room not found".to_string())?;

            let canonical_user = username.trim().to_ascii_lowercase();
            let is_host = room.session.host_user.eq_ignore_ascii_case(username.trim());
            if !is_host && room.revoked_usernames.contains(&canonical_user) {
                return Err("You were removed from this Jam room".to_string());
            }
            let existing_targets = room.subscriber_targets();

            let pid = if is_host {
                room.host_disconnected_at = None;
                room.session.host_device_id = device_id.to_string();
                let id = room
                    .session
                    .participants
                    .iter()
                    .find(|p| p.is_host)
                    .map(|p| p.participant_id.clone())
                    .unwrap_or_else(|| {
                        let id = room
                            .user_participant_ids
                            .get(&canonical_user)
                            .cloned()
                            .unwrap_or_else(|| {
                                format!("host-{}", &Uuid::new_v4().simple().to_string()[..12])
                            });
                        let clean_name = sanitize_display_name(Some(display_name), username);
                        room.participant_display_names
                            .insert(id.clone(), clean_name.clone());
                        room.session.participants.push(JamParticipant {
                            participant_id: id.clone(),
                            display_name: clean_name,
                            is_guest: false,
                            is_host: true,
                            joined_at: Utc::now().timestamp_millis(),
                        });
                        id
                    });
                room.user_participant_ids.insert(canonical_user, id.clone());
                id
            } else {
                let clean_name = sanitize_display_name(Some(display_name), username);
                if let Some(existing_pid) = room.user_participant_ids.get(&canonical_user).cloned()
                {
                    if room.revoked_participant_ids.contains(&existing_pid) {
                        return Err("You were removed from this Jam room".to_string());
                    }
                    if !room
                        .session
                        .participants
                        .iter()
                        .any(|p| p.participant_id == existing_pid && !p.is_host)
                    {
                        if room.session.participants.len() >= self.config.max_participants_per_room
                        {
                            return Err("Jam room is full".to_string());
                        }
                        room.participant_display_names
                            .insert(existing_pid.clone(), clean_name.clone());
                        room.session.participants.push(JamParticipant {
                            participant_id: existing_pid.clone(),
                            display_name: clean_name,
                            is_guest: false,
                            is_host: false,
                            joined_at: Utc::now().timestamp_millis(),
                        });
                    }
                    existing_pid
                } else {
                    return Err(
                        "Invite token required: join the Jam room with an invite link first"
                            .to_string(),
                    );
                }
            };

            if let Some(ack) = auth_ack {
                outbound.send_msg(ack);
            }
            room.last_activity_at = Instant::now();
            room.subscribers.insert(
                conn_id,
                JamSubscriber {
                    participant_id: pid.clone(),
                    is_host,
                    outbound,
                },
            );

            (pid, is_host, room.session.clone(), room.sync_message(), existing_targets)
        };

        for target in &existing_targets {
            target.send_msg(&sync_msg);
        }

        Ok((pid, is_host, session))
    }

    pub async fn handle_disconnect(&self, raw_code: &str, conn_id: Uuid) {
        let code = raw_code.trim().to_ascii_uppercase();
        let maybe_sync = {
            let mut guard = self.rooms.write().await;
            if let Some(room) = guard.get_mut(&code) {
                if let Some(removed) = room.subscribers.remove(&conn_id) {
                    if removed.is_host {
                        if !room.subscribers.values().any(|s| s.is_host) {
                            room.host_disconnected_at = Some(Instant::now());
                        }
                        None
                    } else if !room
                        .subscribers
                        .values()
                        .any(|s| s.participant_id == removed.participant_id)
                    {
                        let before = room.session.participants.len();
                        room.session
                            .participants
                            .retain(|p| p.participant_id != removed.participant_id);
                        if room.session.participants.len() != before {
                            room.last_activity_at = Instant::now();
                            Some((room.sync_message(), room.subscriber_targets()))
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                None
            }
        };

        if let Some((sync_msg, targets)) = maybe_sync {
            for target in &targets {
                target.send_msg(&sync_msg);
            }
        }
    }

    pub async fn handle_ws_command(
        &self,
        expected_room_code: &str,
        participant_id: &str,
        is_host: bool,
        sender_out: &OutboundTx,
        msg: RealtimeMessage,
    ) {
        let RealtimeMessage::JamCommand {
            room_code,
            action,
            track,
            tracks,
            track_id,
            item_id,
            from_index,
            to_index,
            position_ms,
            queue_locked,
            permissions,
            participant_id: target_participant_id,
        } = msg
        else {
            return;
        };

        let code = room_code.trim().to_ascii_uppercase();
        if code != expected_room_code.trim().to_ascii_uppercase() {
            sender_out.send_msg(&RealtimeMessage::Error {
                code: "forbidden".to_string(),
                message: "Cannot send commands to another Jam room".to_string(),
            });
            return;
        }

        enum CmdOutcome {
            SenderError(&'static str, String),
            BroadcastSync(RealtimeMessage, Vec<OutboundTx>),
            LookupSong {
                tid: String,
                host_creds: NavidromeCredentials,
            },
            KickAndBroadcast {
                kicked: Vec<OutboundTx>,
                sync: RealtimeMessage,
                targets: Vec<OutboundTx>,
            },
            EndRoom(Vec<OutboundTx>),
        }

        let outcome = {
            let mut guard = self.rooms.write().await;
            let Some(room) = guard.get_mut(&code) else {
                sender_out.send_msg(&RealtimeMessage::Error {
                    code: "room_not_found".to_string(),
                    message: "Jam room no longer exists".to_string(),
                });
                return;
            };

            if room.revoked_participant_ids.contains(participant_id) {
                CmdOutcome::SenderError("forbidden", "You were removed from this Jam room".into())
            } else {
                let counter = room
                    .cmd_rate_limits
                    .entry(participant_id.to_string())
                    .or_insert_with(SlidingWindowCounter::new);
                if !counter.allow(15, Duration::from_secs(5)) {
                    CmdOutcome::SenderError(
                        "rate_limited",
                        "Too many Jam commands; slow down".to_string(),
                    )
                } else {
                    room.last_activity_at = Instant::now();
                    let perms = room.session.permissions;
                    let locked = room.session.queue_locked;

                    match action {
                        JamCommandAction::Add => {
                            if !is_host && (locked || !perms.guest_can_add) {
                                CmdOutcome::SenderError(
                                    "forbidden",
                                    "Queue is locked or guests cannot add tracks".into(),
                                )
                            } else if room.session.queue.len() >= self.config.max_queue_items {
                                CmdOutcome::SenderError(
                                    "queue_full",
                                    "Jam queue is full".into(),
                                )
                            } else {
                                let requested_tid = track_id
                                    .as_deref()
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .or_else(|| {
                                        track
                                            .as_ref()
                                            .map(|t| t.track_id.trim())
                                            .filter(|s| !s.is_empty())
                                    })
                                    .map(ToString::to_string);

                                match requested_tid {
                                    Some(tid) if is_valid_jam_track_id(&tid) => {
                                        if let Some(cached) = room.allowed_tracks.get(&tid).cloned()
                                        {
                                            let sanitized = sanitize_jam_track_urls(
                                                &code,
                                                room.session.party_remote_only,
                                                cached.track_ref,
                                            );
                                            room.record_allowed_track(
                                                sanitized.clone(),
                                                None,
                                                self.config.max_search_context_tracks,
                                            );
                                            let added_by_name = room
                                                .participant_display_names
                                                .get(participant_id)
                                                .cloned()
                                                .or_else(|| {
                                                    room.session
                                                        .participants
                                                        .iter()
                                                        .find(|p| p.participant_id == participant_id)
                                                        .map(|p| p.display_name.clone())
                                                })
                                                .unwrap_or_else(|| participant_id.to_string());
                                            room.session.queue.push(JamQueueItem {
                                                item_id: Uuid::new_v4().simple().to_string()[..12]
                                                    .to_string(),
                                                track_id: sanitized.track_id,
                                                title: sanitized.title,
                                                artist: sanitized.artist,
                                                album: sanitized.album,
                                                duration_sec: sanitized.duration_sec,
                                                cover_url: sanitized.cover_url,
                                                added_by: added_by_name,
                                                votes: 0,
                                                voter_ids: Vec::new(),
                                            });
                                            CmdOutcome::BroadcastSync(
                                                room.sync_message(),
                                                room.subscriber_targets(),
                                            )
                                        } else {
                                            CmdOutcome::LookupSong {
                                                tid,
                                                host_creds: room.host_creds.clone(),
                                            }
                                        }
                                    }
                                    _ => CmdOutcome::SenderError(
                                        "invalid_command",
                                        "Invalid or missing trackId for add command".into(),
                                    ),
                                }
                            }
                        }
                        JamCommandAction::PlayNow => {
                            if !is_host {
                                CmdOutcome::SenderError(
                                    "forbidden",
                                    "Only the host can jump to a track".into(),
                                )
                            } else if let Some(t) = track {
                                if !is_valid_jam_track_id(t.track_id.trim()) {
                                    CmdOutcome::SenderError(
                                        "invalid_command",
                                        "Invalid trackId for play_now".into(),
                                    )
                                } else {
                                    let sanitized = sanitize_jam_track_urls(
                                        &code,
                                        room.session.party_remote_only,
                                        t,
                                    );
                                    room.record_allowed_track(
                                        sanitized.clone(),
                                        None,
                                        self.config.max_search_context_tracks,
                                    );
                                    // Remove first matching item from queue so it doesn't immediately repeat
                                    if let Some(pos) = room
                                        .session
                                        .queue
                                        .iter()
                                        .position(|q| q.track_id == sanitized.track_id)
                                    {
                                        room.session.queue.remove(pos);
                                    }
                                    room.session.current_track = Some(sanitized.clone());
                                    room.session.position_ms = 0;
                                    room.session.is_playing = true;
                                    room.session.skip_voter_ids.clear();
                                    room.cached_lyrics_track_id = None;
                                    room.cached_lyrics_lines.clear();
                                    room.cached_lyrics_synced = false;
                                    room.cached_lyrics_source = "none".to_string();
                                    room.session.anchor_server_ts_ms =
                                        Utc::now().timestamp_millis();

                                    if let Some(extra_tracks) = tracks {
                                        let added_by_name = room
                                            .participant_display_names
                                            .get(participant_id)
                                            .cloned()
                                            .or_else(|| {
                                                room.session
                                                    .participants
                                                    .iter()
                                                    .find(|p| p.participant_id == participant_id)
                                                    .map(|p| p.display_name.clone())
                                            })
                                            .unwrap_or_else(|| room.session.host_user.clone());

                                        let mut insert_idx = 0usize;
                                        for extra in extra_tracks {
                                            if room.session.queue.len()
                                                >= self.config.max_queue_items
                                            {
                                                break;
                                            }
                                            if !is_valid_jam_track_id(extra.track_id.trim())
                                                || extra.track_id == sanitized.track_id
                                                || room
                                                    .session
                                                    .queue
                                                    .iter()
                                                    .any(|q| q.track_id == extra.track_id)
                                            {
                                                continue;
                                            }
                                            let s_extra = sanitize_jam_track_urls(
                                                &code,
                                                room.session.party_remote_only,
                                                extra,
                                            );
                                            room.record_allowed_track(
                                                s_extra.clone(),
                                                None,
                                                self.config.max_search_context_tracks,
                                            );
                                            let item = JamQueueItem {
                                                item_id: Uuid::new_v4().simple().to_string()[..12]
                                                    .to_string(),
                                                track_id: s_extra.track_id,
                                                title: s_extra.title,
                                                artist: s_extra.artist,
                                                album: s_extra.album,
                                                duration_sec: s_extra.duration_sec,
                                                cover_url: s_extra.cover_url,
                                                added_by: added_by_name.clone(),
                                                votes: 0,
                                                voter_ids: Vec::new(),
                                            };
                                            room.session.queue.insert(insert_idx, item);
                                            insert_idx += 1;
                                        }
                                    }

                                    CmdOutcome::BroadcastSync(
                                        room.sync_message(),
                                        room.subscriber_targets(),
                                    )
                                }
                            } else {
                                CmdOutcome::SenderError(
                                    "invalid_command",
                                    "Missing track for play_now".into(),
                                )
                            }
                        }
                        JamCommandAction::AddNext => {
                            if !is_host {
                                CmdOutcome::SenderError(
                                    "forbidden",
                                    "Only the host can insert tracks next".into(),
                                )
                            } else if room.session.queue.len() >= self.config.max_queue_items {
                                CmdOutcome::SenderError(
                                    "queue_full",
                                    "Jam queue is full".into(),
                                )
                            } else if let Some(t) = track {
                                if !is_valid_jam_track_id(t.track_id.trim()) {
                                    CmdOutcome::SenderError(
                                        "invalid_command",
                                        "Invalid trackId for add_next".into(),
                                    )
                                } else {
                                    let sanitized = sanitize_jam_track_urls(
                                        &code,
                                        room.session.party_remote_only,
                                        t,
                                    );
                                    room.record_allowed_track(
                                        sanitized.clone(),
                                        None,
                                        self.config.max_search_context_tracks,
                                    );
                                    let added_by_name = room
                                        .participant_display_names
                                        .get(participant_id)
                                        .cloned()
                                        .or_else(|| {
                                            room.session
                                                .participants
                                                .iter()
                                                .find(|p| p.participant_id == participant_id)
                                                .map(|p| p.display_name.clone())
                                        })
                                        .unwrap_or_else(|| room.session.host_user.clone());
                                    room.session.queue.insert(
                                        0,
                                        JamQueueItem {
                                            item_id: Uuid::new_v4().simple().to_string()[..12]
                                                .to_string(),
                                            track_id: sanitized.track_id,
                                            title: sanitized.title,
                                            artist: sanitized.artist,
                                            album: sanitized.album,
                                            duration_sec: sanitized.duration_sec,
                                            cover_url: sanitized.cover_url,
                                            added_by: added_by_name,
                                            votes: 0,
                                            voter_ids: Vec::new(),
                                        },
                                    );
                                    CmdOutcome::BroadcastSync(
                                        room.sync_message(),
                                        room.subscriber_targets(),
                                    )
                                }
                            } else {
                                CmdOutcome::SenderError(
                                    "invalid_command",
                                    "Missing track for add_next".into(),
                                )
                            }
                        }
                        JamCommandAction::ClearQueue => {
                            if !is_host {
                                CmdOutcome::SenderError(
                                    "forbidden",
                                    "Only the host can clear the queue".into(),
                                )
                            } else {
                                room.session.queue.clear();
                                CmdOutcome::BroadcastSync(
                                    room.sync_message(),
                                    room.subscriber_targets(),
                                )
                            }
                        }
                        JamCommandAction::Vote => {
                            if !is_host && !perms.guest_can_vote {
                                CmdOutcome::SenderError(
                                    "forbidden",
                                    "Guests cannot vote in this Jam room".into(),
                                )
                            } else {
                                let target_item = item_id.as_deref();
                                let target_tid = track_id.as_deref();
                                let found = room.session.queue.iter_mut().find(|item| {
                                    target_item.is_some_and(|id| item.item_id == id)
                                        || target_tid.is_some_and(|tid| item.track_id == tid)
                                });
                                if let Some(item) = found {
                                    if let Some(pos) = item
                                        .voter_ids
                                        .iter()
                                        .position(|v| v == participant_id)
                                    {
                                        item.voter_ids.remove(pos);
                                    } else {
                                        item.voter_ids.push(participant_id.to_string());
                                    }
                                    item.votes = item.voter_ids.len() as u32;
                                    // Stable sort by votes descending (ties keep existing order)
                                    room.session.queue.sort_by(|a, b| b.votes.cmp(&a.votes));
                                    CmdOutcome::BroadcastSync(
                                        room.sync_message(),
                                        room.subscriber_targets(),
                                    )
                                } else {
                                    CmdOutcome::SenderError(
                                        "item_not_found",
                                        "Queue item not found for vote".into(),
                                    )
                                }
                            }
                        }
                        JamCommandAction::Reorder => {
                            if !is_host && (locked || !perms.guest_can_reorder) {
                                CmdOutcome::SenderError(
                                    "forbidden",
                                    "Queue is locked or guests cannot reorder".into(),
                                )
                            } else {
                                let resolved_from = from_index.or_else(|| {
                                    item_id.as_deref().and_then(|id| {
                                        room.session.queue.iter().position(|q| q.item_id == id)
                                    })
                                });
                                match (resolved_from, to_index) {
                                    (Some(from), Some(to))
                                        if from < room.session.queue.len()
                                            && to < room.session.queue.len() =>
                                    {
                                        let item = room.session.queue.remove(from);
                                        room.session.queue.insert(to, item);
                                        CmdOutcome::BroadcastSync(
                                            room.sync_message(),
                                            room.subscriber_targets(),
                                        )
                                    }
                                    _ => CmdOutcome::SenderError(
                                        "invalid_index",
                                        "Reorder indices are out of bounds".into(),
                                    ),
                                }
                            }
                        }
                        JamCommandAction::Remove => {
                            if !is_host {
                                CmdOutcome::SenderError(
                                    "forbidden",
                                    "Only the host can remove queue items".into(),
                                )
                            } else {
                                let before = room.session.queue.len();
                                if let Some(ref iid) = item_id {
                                    room.session.queue.retain(|q| &q.item_id != iid);
                                } else if let Some(ref tid) = track_id {
                                    room.session.queue.retain(|q| &q.track_id != tid);
                                }
                                if room.session.queue.len() == before {
                                    CmdOutcome::SenderError(
                                        "item_not_found",
                                        "Queue item not found".into(),
                                    )
                                } else {
                                    CmdOutcome::BroadcastSync(
                                        room.sync_message(),
                                        room.subscriber_targets(),
                                    )
                                }
                            }
                        }
                        JamCommandAction::Play => {
                            if !is_host && !perms.guest_can_control_playback {
                                CmdOutcome::SenderError(
                                    "forbidden",
                                    "Only host can control playback".into(),
                                )
                            } else {
                                if room.session.current_track.is_none()
                                    && !room.session.queue.is_empty()
                                {
                                    let q = room.session.queue.remove(0);
                                    let stream_url = if room.session.party_remote_only {
                                        None
                                    } else {
                                        Some(format!(
                                            "/api/v1/jam/{code}/media/{}?kind=stream",
                                            q.track_id
                                        ))
                                    };
                                    room.session.current_track = Some(JamTrackRef {
                                        track_id: q.track_id,
                                        title: q.title,
                                        artist: q.artist,
                                        album: q.album,
                                        duration_sec: q.duration_sec,
                                        cover_url: q.cover_url,
                                        stream_url,
                                    });
                                    room.session.position_ms = 0;
                                    room.session.skip_voter_ids.clear();
                                    room.cached_lyrics_track_id = None;
                                    room.cached_lyrics_lines.clear();
                                    room.cached_lyrics_synced = false;
                                    room.cached_lyrics_source = "none".to_string();
                                } else if let Some(pos) = position_ms {
                                    room.session.position_ms = pos;
                                }
                                room.session.is_playing = true;
                                room.session.anchor_server_ts_ms = Utc::now().timestamp_millis();
                                CmdOutcome::BroadcastSync(
                                    room.sync_message(),
                                    room.subscriber_targets(),
                                )
                            }
                        }
                        JamCommandAction::Pause => {
                            if !is_host && !perms.guest_can_control_playback {
                                CmdOutcome::SenderError(
                                    "forbidden",
                                    "Only host can control playback".into(),
                                )
                            } else {
                                if let Some(pos) = position_ms {
                                    room.session.position_ms = pos;
                                }
                                room.session.is_playing = false;
                                room.session.anchor_server_ts_ms = Utc::now().timestamp_millis();
                                CmdOutcome::BroadcastSync(
                                    room.sync_message(),
                                    room.subscriber_targets(),
                                )
                            }
                        }
                        JamCommandAction::Seek => {
                            if !is_host && !perms.guest_can_control_playback {
                                CmdOutcome::SenderError(
                                    "forbidden",
                                    "Only host can control playback".into(),
                                )
                            } else {
                                room.session.position_ms = position_ms.unwrap_or(0);
                                room.session.anchor_server_ts_ms = Utc::now().timestamp_millis();
                                CmdOutcome::BroadcastSync(
                                    room.sync_message(),
                                    room.subscriber_targets(),
                                )
                            }
                        }
                        JamCommandAction::Next => {
                            if !is_host && !perms.guest_can_control_playback {
                                CmdOutcome::SenderError(
                                    "forbidden",
                                    "Only host can skip tracks".into(),
                                )
                            } else {
                                if !room.session.queue.is_empty() {
                                    let q = room.session.queue.remove(0);
                                    let stream_url = if room.session.party_remote_only {
                                        None
                                    } else {
                                        Some(format!(
                                            "/api/v1/jam/{code}/media/{}?kind=stream",
                                            q.track_id
                                        ))
                                    };
                                    room.session.current_track = Some(JamTrackRef {
                                        track_id: q.track_id,
                                        title: q.title,
                                        artist: q.artist,
                                        album: q.album,
                                        duration_sec: q.duration_sec,
                                        cover_url: q.cover_url,
                                        stream_url,
                                    });
                                    room.session.position_ms = 0;
                                    room.session.is_playing = true;
                                } else {
                                    room.session.current_track = None;
                                    room.session.position_ms = 0;
                                    room.session.is_playing = false;
                                }
                                room.session.skip_voter_ids.clear();
                                room.cached_lyrics_track_id = None;
                                room.cached_lyrics_lines.clear();
                                room.cached_lyrics_synced = false;
                                room.cached_lyrics_source = "none".to_string();
                                room.session.anchor_server_ts_ms = Utc::now().timestamp_millis();
                                CmdOutcome::BroadcastSync(
                                    room.sync_message(),
                                    room.subscriber_targets(),
                                )
                            }
                        }
                        JamCommandAction::VoteSkip => {
                            if !room.vote_skip_enabled {
                                CmdOutcome::SenderError(
                                    "vote_skip_disabled",
                                    "Host has disabled vote-to-skip".into(),
                                )
                            } else if !is_host && !perms.guest_can_vote {
                                CmdOutcome::SenderError(
                                    "forbidden",
                                    "Host has disabled voting".into(),
                                )
                            } else if room.session.current_track.is_none() {
                                CmdOutcome::SenderError(
                                    "no_track",
                                    "No track is currently playing".into(),
                                )
                            } else {
                                if let Some(pos) = room
                                    .session
                                    .skip_voter_ids
                                    .iter()
                                    .position(|id| id == participant_id)
                                {
                                    room.session.skip_voter_ids.remove(pos);
                                } else {
                                    room.session.skip_voter_ids.push(participant_id.to_string());
                                }
                                let active_pids: std::collections::HashSet<&str> = room
                                    .session
                                    .participants
                                    .iter()
                                    .map(|p| p.participant_id.as_str())
                                    .collect();
                                room.session
                                    .skip_voter_ids
                                    .retain(|id| active_pids.contains(id.as_str()));

                                let active_member_count = room.session.participants.len();
                                if room.session.skip_voter_ids.len() * 2
                                    >= active_member_count.max(2)
                                {
                                    if !room.session.queue.is_empty() {
                                        let q = room.session.queue.remove(0);
                                        let stream_url = if room.session.party_remote_only {
                                            None
                                        } else {
                                            Some(format!(
                                                "/api/v1/jam/{code}/media/{}?kind=stream",
                                                q.track_id
                                            ))
                                        };
                                        room.session.current_track = Some(JamTrackRef {
                                            track_id: q.track_id,
                                            title: q.title,
                                            artist: q.artist,
                                            album: q.album,
                                            duration_sec: q.duration_sec,
                                            cover_url: q.cover_url,
                                            stream_url,
                                        });
                                        room.session.position_ms = 0;
                                        room.session.is_playing = true;
                                    } else {
                                        room.session.current_track = None;
                                        room.session.position_ms = 0;
                                        room.session.is_playing = false;
                                    }
                                    room.session.skip_voter_ids.clear();
                                    room.cached_lyrics_track_id = None;
                                    room.cached_lyrics_lines.clear();
                                    room.cached_lyrics_synced = false;
                                    room.cached_lyrics_source = "none".to_string();
                                    room.session.anchor_server_ts_ms =
                                        Utc::now().timestamp_millis();
                                }
                                CmdOutcome::BroadcastSync(
                                    room.sync_message(),
                                    room.subscriber_targets(),
                                )
                            }
                        }
                        JamCommandAction::LockQueue => {
                            if !is_host {
                                CmdOutcome::SenderError(
                                    "forbidden",
                                    "Only host can lock or unlock the queue".into(),
                                )
                            } else {
                                room.session.queue_locked =
                                    queue_locked.unwrap_or(!room.session.queue_locked);
                                CmdOutcome::BroadcastSync(
                                    room.sync_message(),
                                    room.subscriber_targets(),
                                )
                            }
                        }
                        JamCommandAction::SetPermissions => {
                            if !is_host {
                                CmdOutcome::SenderError(
                                    "forbidden",
                                    "Only host can update room permissions".into(),
                                )
                            } else {
                                if let Some(patch) = permissions {
                                    room.session.permissions.apply_patch(patch);
                                }
                                CmdOutcome::BroadcastSync(
                                    room.sync_message(),
                                    room.subscriber_targets(),
                                )
                            }
                        }
                        JamCommandAction::Kick => {
                            if !is_host {
                                CmdOutcome::SenderError(
                                    "forbidden",
                                    "Only host can kick participants".into(),
                                )
                            } else if let Some(target_pid) = target_participant_id {
                                let host_canonical = room.session.host_user.trim().to_ascii_lowercase();
                                let is_target_host = room
                                    .session
                                    .participants
                                    .iter()
                                    .any(|p| p.participant_id == target_pid && p.is_host)
                                    || room
                                        .user_participant_ids
                                        .get(&host_canonical)
                                        .is_some_and(|hid| hid == &target_pid);
                                if is_target_host {
                                    CmdOutcome::SenderError(
                                        "invalid_command",
                                        "Host cannot kick themselves".into(),
                                    )
                                } else {
                                    room.session
                                        .participants
                                        .retain(|p| p.participant_id != target_pid);
                                    room.revoked_participant_ids.insert(target_pid.clone());
                                    for (uname, pid) in &room.user_participant_ids {
                                        if pid == &target_pid {
                                            room.revoked_usernames.insert(uname.clone());
                                        }
                                    }
                                    let mut kicked = Vec::new();
                                    room.subscribers.retain(|_, sub| {
                                        if sub.participant_id == target_pid {
                                            kicked.push(sub.outbound.clone());
                                            false
                                        } else {
                                            true
                                        }
                                    });
                                    CmdOutcome::KickAndBroadcast {
                                        kicked,
                                        sync: room.sync_message(),
                                        targets: room.subscriber_targets(),
                                    }
                                }
                            } else {
                                CmdOutcome::SenderError(
                                    "invalid_command",
                                    "Missing participantId for kick".into(),
                                )
                            }
                        }
                        JamCommandAction::End => {
                            if !is_host {
                                CmdOutcome::SenderError(
                                    "forbidden",
                                    "Only host can end the Jam session".into(),
                                )
                            } else {
                                let removed = guard.remove(&code).unwrap();
                                CmdOutcome::EndRoom(removed.subscriber_targets())
                            }
                        }
                    }
                }
            }
        };

        match outcome {
            CmdOutcome::SenderError(err_code, message) => {
                sender_out.send_msg(&RealtimeMessage::Error {
                    code: err_code.to_string(),
                    message,
                });
            }
            CmdOutcome::BroadcastSync(sync, targets) => {
                for target in &targets {
                    target.send_msg(&sync);
                }
            }
            CmdOutcome::LookupSong { tid, host_creds } => {
                let nav = NavidromeClient::with_client(self.http.clone(), host_creds);
                match nav.get_song(&tid).await {
                    Ok(song) => {
                        let post_outcome = {
                            let mut guard = self.rooms.write().await;
                            let Some(room) = guard.get_mut(&code) else {
                                sender_out.send_msg(&RealtimeMessage::Error {
                                    code: "room_not_found".to_string(),
                                    message: "Jam room no longer exists".to_string(),
                                });
                                return;
                            };
                            if room.revoked_participant_ids.contains(participant_id) {
                                Err((
                                    "forbidden",
                                    "You were removed from this Jam room".to_string(),
                                ))
                            } else if !is_host
                                && (room.session.queue_locked
                                    || !room.session.permissions.guest_can_add)
                            {
                                Err((
                                    "forbidden",
                                    "Queue is locked or guests cannot add tracks".to_string(),
                                ))
                            } else if room.session.queue.len() >= self.config.max_queue_items {
                                Err(("queue_full", "Jam queue is full".to_string()))
                            } else {
                                let track_ref = sanitize_jam_track_urls(
                                    &code,
                                    room.session.party_remote_only,
                                    song.into_jam_track_ref(None),
                                );
                                room.record_allowed_track(
                                    track_ref.clone(),
                                    song.cover_art.clone(),
                                    self.config.max_search_context_tracks,
                                );
                                let added_by_name = room
                                    .participant_display_names
                                    .get(participant_id)
                                    .cloned()
                                    .or_else(|| {
                                        room.session
                                            .participants
                                            .iter()
                                            .find(|p| p.participant_id == participant_id)
                                            .map(|p| p.display_name.clone())
                                    })
                                    .unwrap_or_else(|| participant_id.to_string());
                                room.session.queue.push(JamQueueItem {
                                    item_id: Uuid::new_v4().simple().to_string()[..12].to_string(),
                                    track_id: track_ref.track_id,
                                    title: track_ref.title,
                                    artist: track_ref.artist,
                                    album: track_ref.album,
                                    duration_sec: track_ref.duration_sec,
                                    cover_url: track_ref.cover_url,
                                    added_by: added_by_name,
                                    votes: 0,
                                    voter_ids: Vec::new(),
                                });
                                room.last_activity_at = Instant::now();
                                Ok((room.sync_message(), room.subscriber_targets()))
                            }
                        };
                        match post_outcome {
                            Ok((sync, targets)) => {
                                for target in &targets {
                                    target.send_msg(&sync);
                                }
                            }
                            Err((err_code, message)) => {
                                sender_out.send_msg(&RealtimeMessage::Error {
                                    code: err_code.to_string(),
                                    message,
                                });
                            }
                        }
                    }
                    Err(_) => {
                        sender_out.send_msg(&RealtimeMessage::Error {
                            code: "track_not_found".to_string(),
                            message: "Track could not be verified in the host library".to_string(),
                        });
                    }
                }
            }
            CmdOutcome::KickAndBroadcast {
                kicked,
                sync,
                targets,
            } => {
                let kick_msg = RealtimeMessage::Error {
                    code: "kicked".to_string(),
                    message: "Removed by host".to_string(),
                };
                for target in &kicked {
                    target.send_msg(&kick_msg);
                    target.close();
                }
                for target in &targets {
                    target.send_msg(&sync);
                }
            }
            CmdOutcome::EndRoom(targets) => {
                let end_msg = RealtimeMessage::Error {
                    code: "jam_ended".to_string(),
                    message: "Host ended the Jam session".to_string(),
                };
                for target in &targets {
                    target.send_msg(&end_msg);
                    target.close();
                }
            }
        }
    }

    pub async fn reap_expired_rooms(&self) {
        let mut expired_notifications: Vec<(&'static str, &'static str, Vec<OutboundTx>)> =
            Vec::new();

        {
            let mut guard = self.rooms.write().await;
            let mut to_remove = Vec::new();

            for (code, room) in guard.iter() {
                if room
                    .host_disconnected_at
                    .is_some_and(|t| t.elapsed() >= self.config.host_disconnect_grace)
                {
                    to_remove.push((
                        code.clone(),
                        "host_timeout",
                        "Host disconnected and grace window expired",
                    ));
                } else if room.last_activity_at.elapsed() >= self.config.room_idle_ttl
                    || room.created_at.elapsed() >= self.config.room_max_ttl
                {
                    to_remove.push((code.clone(), "jam_expired", "Jam session expired"));
                }
            }

            for (code, err_code, err_msg) in to_remove {
                if let Some(removed) = guard.remove(&code) {
                    expired_notifications.push((
                        err_code,
                        err_msg,
                        removed.subscriber_targets(),
                    ));
                }
            }
        }

        for (code, message, targets) in expired_notifications {
            let msg = RealtimeMessage::Error {
                code: code.to_string(),
                message: message.to_string(),
            };
            for target in &targets {
                target.send_msg(&msg);
                target.close();
            }
        }
    }
}

fn is_valid_jam_track_id(tid: &str) -> bool {
    !tid.is_empty()
        && tid.len() <= 128
        && !tid.contains('/')
        && !tid.contains('\\')
        && !tid.contains("..")
        && !tid.contains('?')
        && !tid.contains('#')
        && !tid.chars().any(|c| c.is_control() || c.is_whitespace())
}

fn sanitize_jam_track_urls(
    code: &str,
    party_remote_only: bool,
    mut track_ref: JamTrackRef,
) -> JamTrackRef {
    let tid = &track_ref.track_id;
    track_ref.cover_url = Some(format!("/api/v1/jam/{code}/media/{tid}?kind=cover"));
    track_ref.stream_url = if party_remote_only {
        None
    } else {
        Some(format!("/api/v1/jam/{code}/media/{tid}?kind=stream"))
    };
    track_ref
}

pub fn spawn_jam_reaper(jam: JamManager) {
    let interval = jam.config().reaper_interval;
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(interval);
        loop {
            ticker.tick().await;
            jam.reap_expired_rooms().await;
        }
    });
}

// Unused import suppression if SubsonicSong only referenced via methods:
#[allow(dead_code)]
fn _song_ref(_s: &SubsonicSong) {}

// --- Axum REST Handlers ---

pub async fn create_jam_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateJamRequest>,
) -> Result<(StatusCode, Json<CreateJamResponse>), (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let resp = state.jam.create_session(creds, req).await?;
    Ok((StatusCode::CREATED, Json(resp)))
}

pub async fn get_jam_session(
    State(state): State<AppState>,
    Path(code): Path<String>,
) -> Result<Json<PublicJamSummary>, (StatusCode, String)> {
    state
        .jam
        .get_public_summary(&code)
        .await
        .map(Json)
        .ok_or_else(|| (StatusCode::NOT_FOUND, "Jam room not found".to_string()))
}

pub async fn join_jam_session(
    State(state): State<AppState>,
    Path(code): Path<String>,
    headers: HeaderMap,
    Json(req): Json<JoinJamRequest>,
) -> Result<Json<JoinJamResponse>, (StatusCode, String)> {
    let nav_user = if state.auth.extract_credentials(&headers).is_some() {
        Some(state.auth.verify_navidrome_user(&headers).await?)
    } else {
        None
    };
    let resp = state.jam.join_room(&code, req, nav_user).await?;
    Ok(Json(resp))
}

pub async fn rotate_jam_invite(
    State(state): State<AppState>,
    Path(code): Path<String>,
    headers: HeaderMap,
) -> Result<Json<RotateInviteResponse>, (StatusCode, String)> {
    let nav_user = if state.auth.extract_credentials(&headers).is_some() {
        Some(state.auth.verify_navidrome_user(&headers).await?)
    } else {
        None
    };
    let resp = state
        .jam
        .rotate_invite(&code, &headers, nav_user.as_ref())
        .await?;
    Ok(Json(resp))
}

pub async fn delete_jam_session(
    State(state): State<AppState>,
    Path(code): Path<String>,
    headers: HeaderMap,
) -> Result<StatusCode, (StatusCode, String)> {
    let nav_user = if state.auth.extract_credentials(&headers).is_some() {
        Some(state.auth.verify_navidrome_user(&headers).await?)
    } else {
        None
    };
    let history_snapshot = state.jam.snapshot_room_history(&code).await;
    state
        .jam
        .end_room(&code, &headers, nav_user.as_ref())
        .await?;
    if let Some(entry) = history_snapshot {
        let _ = state.db.record_jam_history(entry).await;
    }
    Ok(StatusCode::NO_CONTENT)
}

pub async fn list_jam_history(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<emify_protocol::JamHistoryEntry>>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let rows = state
        .db
        .list_jam_history(&creds.username)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
    Ok(Json(rows))
}

pub async fn delete_jam_history(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<StatusCode, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let deleted = state
        .db
        .delete_jam_history(&creds.username, id.trim())
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
    if deleted {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err((StatusCode::NOT_FOUND, "Jam history entry not found".to_string()))
    }
}

pub async fn search_jam_tracks(
    State(state): State<AppState>,
    Path(code): Path<String>,
    Query(query): Query<JamSearchQuery>,
    headers: HeaderMap,
) -> Result<Json<JamSearchResponse>, (StatusCode, String)> {
    let nav_user = if state.auth.extract_credentials(&headers).is_some() {
        Some(state.auth.verify_navidrome_user(&headers).await?)
    } else {
        None
    };
    let resp = state
        .jam
        .search_tracks(&code, &query, &headers, nav_user.as_ref())
        .await?;
    Ok(Json(resp))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JamRecommendQuery {
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub seed_track_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JamLibraryQuery {
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub sort: Option<String>,
    #[serde(default)]
    pub letter: Option<String>,
    #[serde(default)]
    pub offset: Option<u32>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JamArtistSummary {
    pub id: String,
    pub name: String,
    pub album_count: u32,
    pub cover_url: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JamArtistsResponse {
    pub room_code: String,
    pub artists: Vec<JamArtistSummary>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JamAlbumSummary {
    pub id: String,
    pub name: String,
    pub artist: String,
    pub year: Option<u32>,
    pub song_count: u32,
    pub cover_url: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JamLibraryResponse {
    pub room_code: String,
    pub albums: Vec<JamAlbumSummary>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JamTokenQuery {
    #[serde(default)]
    pub token: Option<String>,
}

pub async fn get_jam_library(
    State(state): State<AppState>,
    Path(code): Path<String>,
    Query(query): Query<JamLibraryQuery>,
    headers: HeaderMap,
) -> Result<Json<JamLibraryResponse>, (StatusCode, String)> {
    let nav_user = if state.auth.extract_credentials(&headers).is_some() {
        Some(state.auth.verify_navidrome_user(&headers).await?)
    } else {
        None
    };
    let clean_code = code.trim().to_ascii_uppercase();
    let host_creds = {
        let mut guard = state.jam.rooms.write().await;
        let room = guard
            .get_mut(&clean_code)
            .ok_or_else(|| (StatusCode::NOT_FOUND, "Jam room not found".to_string()))?;
        let (pid, _) =
            JamManager::resolve_http_caller(room, &headers, query.token.as_deref(), nav_user.as_ref())?;
        let counter = room
            .search_rate_limits
            .entry(pid)
            .or_insert_with(SlidingWindowCounter::new);
        if !counter.allow(20, Duration::from_secs(10)) {
            return Err((StatusCode::TOO_MANY_REQUESTS, "Rate limit exceeded".to_string()));
        }
        room.last_activity_at = Instant::now();
        room.host_creds.clone()
    };

    let sort_type = match query.sort.as_deref().unwrap_or("newest") {
        "alphabetical" | "alphabeticalByName" => "alphabeticalByName",
        "frequent" => "frequent",
        "random" => "random",
        _ => "newest",
    };
    let letter = query
        .letter
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_uppercase());
    let size = query.limit.unwrap_or(24).clamp(1, 50);
    let offset = query.offset.unwrap_or(0);

    let nav = NavidromeClient::with_client(state.http.clone(), host_creds);
    let raw_albums = if let Some(target_letter) = &letter {
        // Fetch alphabetical catalog in chunks to find albums starting with `target_letter`
        let mut matched = Vec::new();
        for page in 0..4u32 {
            let chunk = nav
                .get_album_list2("alphabeticalByName", 500, page * 500)
                .await
                .unwrap_or_default();
            let chunk_len = chunk.len();
            for a in chunk {
                let first = a
                    .name
                    .trim()
                    .chars()
                    .next()
                    .map(|c| c.to_ascii_uppercase());
                let is_match = if target_letter == "#" {
                    first.map(|c| !c.is_ascii_alphabetic()).unwrap_or(false)
                } else {
                    first
                        .map(|c| c.to_string() == *target_letter)
                        .unwrap_or(false)
                };
                if is_match {
                    matched.push(a);
                }
            }
            if chunk_len < 500 || matched.len() >= 100 {
                break;
            }
        }
        matched
    } else {
        nav.get_album_list2(sort_type, size, offset)
            .await
            .map_err(|e| (StatusCode::BAD_GATEWAY, format!("Navidrome album list failed: {e}")))?
    };

    let albums = raw_albums
        .into_iter()
        .map(|a| {
            let cov = a.cover_art.as_deref().unwrap_or(&a.id);
            JamAlbumSummary {
                id: a.id.clone(),
                name: a.name,
                artist: a.artist.unwrap_or_else(|| "Unknown Artist".to_string()),
                year: a.year,
                song_count: a.song_count.unwrap_or(0),
                cover_url: Some(format!(
                    "/api/v1/jam/{clean_code}/album-cover/{}",
                    url::form_urlencoded::byte_serialize(cov.as_bytes()).collect::<String>()
                )),
            }
        })
        .collect();

    Ok(Json(JamLibraryResponse {
        room_code: clean_code,
        albums,
    }))
}

pub async fn get_jam_artists(
    State(state): State<AppState>,
    Path(code): Path<String>,
    Query(query): Query<JamTokenQuery>,
    headers: HeaderMap,
) -> Result<Json<JamArtistsResponse>, (StatusCode, String)> {
    let nav_user = if state.auth.extract_credentials(&headers).is_some() {
        Some(state.auth.verify_navidrome_user(&headers).await?)
    } else {
        None
    };
    let clean_code = code.trim().to_ascii_uppercase();
    let host_creds = {
        let mut guard = state.jam.rooms.write().await;
        let room = guard
            .get_mut(&clean_code)
            .ok_or_else(|| (StatusCode::NOT_FOUND, "Jam room not found".to_string()))?;
        let _ = JamManager::resolve_http_caller(
            room,
            &headers,
            query.token.as_deref(),
            nav_user.as_ref(),
        )?;
        room.last_activity_at = Instant::now();
        room.host_creds.clone()
    };

    let nav = NavidromeClient::with_client(state.http.clone(), host_creds);
    let raw_artists = nav
        .get_artists()
        .await
        .map_err(|e| (StatusCode::BAD_GATEWAY, format!("Navidrome artists failed: {e}")))?;

    let mut artists: Vec<JamArtistSummary> = raw_artists
        .into_iter()
        .map(|a| {
            let cov = a.cover_art.as_deref().map(|c| {
                format!(
                    "/api/v1/jam/{clean_code}/album-cover/{}",
                    url::form_urlencoded::byte_serialize(c.as_bytes()).collect::<String>()
                )
            });
            JamArtistSummary {
                id: a.id,
                name: a.name,
                album_count: a.album_count.unwrap_or(0),
                cover_url: cov,
            }
        })
        .collect();
    artists.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));

    Ok(Json(JamArtistsResponse {
        room_code: clean_code,
        artists,
    }))
}

pub async fn get_jam_artist_albums(
    State(state): State<AppState>,
    Path((code, artist_id)): Path<(String, String)>,
    Query(query): Query<JamTokenQuery>,
    headers: HeaderMap,
) -> Result<Json<JamLibraryResponse>, (StatusCode, String)> {
    let nav_user = if state.auth.extract_credentials(&headers).is_some() {
        Some(state.auth.verify_navidrome_user(&headers).await?)
    } else {
        None
    };
    let clean_code = code.trim().to_ascii_uppercase();
    let host_creds = {
        let mut guard = state.jam.rooms.write().await;
        let room = guard
            .get_mut(&clean_code)
            .ok_or_else(|| (StatusCode::NOT_FOUND, "Jam room not found".to_string()))?;
        let _ = JamManager::resolve_http_caller(
            room,
            &headers,
            query.token.as_deref(),
            nav_user.as_ref(),
        )?;
        room.last_activity_at = Instant::now();
        room.host_creds.clone()
    };

    let nav = NavidromeClient::with_client(state.http.clone(), host_creds);
    let raw_albums = nav
        .get_artist_albums(&artist_id)
        .await
        .map_err(|e| (StatusCode::BAD_GATEWAY, format!("Artist albums failed: {e}")))?;

    let albums = raw_albums
        .into_iter()
        .map(|a| {
            let cov = a.cover_art.as_deref().unwrap_or(&a.id);
            JamAlbumSummary {
                id: a.id.clone(),
                name: a.name,
                artist: a.artist.unwrap_or_else(|| "Unknown Artist".to_string()),
                year: a.year,
                song_count: a.song_count.unwrap_or(0),
                cover_url: Some(format!(
                    "/api/v1/jam/{clean_code}/album-cover/{}",
                    url::form_urlencoded::byte_serialize(cov.as_bytes()).collect::<String>()
                )),
            }
        })
        .collect();

    Ok(Json(JamLibraryResponse {
        room_code: clean_code,
        albums,
    }))
}

pub async fn get_jam_album_tracks(
    State(state): State<AppState>,
    Path((code, album_id)): Path<(String, String)>,
    Query(query): Query<JamTokenQuery>,
    headers: HeaderMap,
) -> Result<Json<JamSearchResponse>, (StatusCode, String)> {
    let nav_user = if state.auth.extract_credentials(&headers).is_some() {
        Some(state.auth.verify_navidrome_user(&headers).await?)
    } else {
        None
    };
    let clean_code = code.trim().to_ascii_uppercase();
    let (host_creds, party_remote_only) = {
        let mut guard = state.jam.rooms.write().await;
        let room = guard
            .get_mut(&clean_code)
            .ok_or_else(|| (StatusCode::NOT_FOUND, "Jam room not found".to_string()))?;
        let _ = JamManager::resolve_http_caller(
            room,
            &headers,
            query.token.as_deref(),
            nav_user.as_ref(),
        )?;
        room.last_activity_at = Instant::now();
        (room.host_creds.clone(), room.session.party_remote_only)
    };

    let nav = NavidromeClient::with_client(state.http.clone(), host_creds);
    let album = nav
        .get_album(&album_id)
        .await
        .map_err(|e| (StatusCode::BAD_GATEWAY, format!("Album fetch failed: {e}")))?;

    let mut mapped = Vec::with_capacity(album.song.len());
    {
        let mut guard = state.jam.rooms.write().await;
        if let Some(room) = guard.get_mut(&clean_code) {
            for song in &album.song {
                let cover_url = Some(format!(
                    "/api/v1/jam/{clean_code}/media/{}?kind=cover",
                    song.id
                ));
                let mut track_ref = song.into_jam_track_ref(cover_url);
                if !party_remote_only {
                    track_ref.stream_url = Some(format!(
                        "/api/v1/jam/{clean_code}/media/{}?kind=stream",
                        song.id
                    ));
                }
                room.record_allowed_track(
                    track_ref.clone(),
                    song.cover_art.clone(),
                    state.jam.config.max_search_context_tracks,
                );
                mapped.push(track_ref);
            }
        }
    }

    Ok(Json(JamSearchResponse {
        room_code: clean_code,
        tracks: mapped,
    }))
}

pub async fn proxy_jam_album_cover(
    State(state): State<AppState>,
    Path((code, cover_id)): Path<(String, String)>,
    Query(query): Query<JamTokenQuery>,
    headers: HeaderMap,
) -> Result<Response, (StatusCode, String)> {
    let nav_user = if state.auth.extract_credentials(&headers).is_some() {
        Some(state.auth.verify_navidrome_user(&headers).await?)
    } else {
        None
    };
    let clean_code = code.trim().to_ascii_uppercase();
    let host_creds = {
        let guard = state.jam.rooms.read().await;
        let room = guard
            .get(&clean_code)
            .ok_or_else(|| (StatusCode::NOT_FOUND, "Jam room not found".to_string()))?;
        let _ = JamManager::resolve_http_caller(
            room,
            &headers,
            query.token.as_deref(),
            nav_user.as_ref(),
        )?;
        room.host_creds.clone()
    };

    let nav = NavidromeClient::with_client(state.stream_http.clone(), host_creds);
    let upstream = nav
        .cover_art_response(&cover_id, Some(300))
        .await
        .map_err(|e| (StatusCode::BAD_GATEWAY, format!("Cover fetch failed: {e}")))?;

    let mut builder = Response::builder().status(StatusCode::OK);
    if let Some(ct) = upstream.headers().get(header::CONTENT_TYPE) {
        builder = builder.header(header::CONTENT_TYPE, ct);
    }
    builder = builder.header(header::CACHE_CONTROL, "public, max-age=3600");
    builder
        .body(Body::from_stream(upstream.bytes_stream()))
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

pub async fn get_jam_recommendations(
    State(state): State<AppState>,
    Path(code): Path<String>,
    Query(query): Query<JamRecommendQuery>,
    headers: HeaderMap,
) -> Result<Json<JamSearchResponse>, (StatusCode, String)> {
    let nav_user = if state.auth.extract_credentials(&headers).is_some() {
        Some(state.auth.verify_navidrome_user(&headers).await?)
    } else {
        None
    };
    let resp = state
        .jam
        .recommend_tracks(
            &code,
            &state.audiomuse_url,
            query.token.as_deref(),
            query.seed_track_id.as_deref(),
            &headers,
            nav_user.as_ref(),
        )
        .await?;
    Ok(Json(resp))
}

pub async fn proxy_jam_media(
    State(state): State<AppState>,
    Path((code, track_id)): Path<(String, String)>,
    Query(query): Query<JamMediaQuery>,
    headers: HeaderMap,
) -> Result<Response, (StatusCode, String)> {
    let nav_user = if state.auth.extract_credentials(&headers).is_some() {
        Some(state.auth.verify_navidrome_user(&headers).await?)
    } else {
        None
    };
    state
        .jam
        .proxy_media(&code, &track_id, &query, &headers, nav_user.as_ref())
        .await
}

async fn optional_navidrome_user_for_jam(
    state: &AppState,
    headers: &HeaderMap,
    query_token: Option<&str>,
) -> Result<Option<NavidromeCredentials>, (StatusCode, String)> {
    if state.auth.extract_credentials(headers).is_some() {
        if extract_jam_token(headers, query_token).is_some() {
            Ok(state.auth.verify_navidrome_user(headers).await.ok())
        } else {
            Ok(Some(state.auth.verify_navidrome_user(headers).await?))
        }
    } else {
        Ok(None)
    }
}

/// `GET /api/v1/jam/{code}/lyrics` — returns cached active-track synced lyrics for Jam guests,
/// lazily fetching from LRCLIB when not yet cached.
pub async fn get_jam_lyrics(
    State(state): State<AppState>,
    Path(code): Path<String>,
    Query(query): Query<JamTokenQuery>,
    headers: HeaderMap,
) -> Result<Json<JamLyricsPayload>, (StatusCode, String)> {
    let nav_user = optional_navidrome_user_for_jam(&state, &headers, query.token.as_deref()).await?;
    let clean_code = code.trim().to_ascii_uppercase();
    let (current_track, cached) = {
        let guard = state.jam.rooms.read().await;
        let room = guard
            .get(&clean_code)
            .ok_or_else(|| (StatusCode::NOT_FOUND, "Jam room not found".to_string()))?;
        let _ = JamManager::resolve_http_caller(
            room,
            &headers,
            query.token.as_deref(),
            nav_user.as_ref(),
        )?;
        let cur = room.session.current_track.clone();
        let hit = cur.as_ref().and_then(|t| {
            if room.cached_lyrics_track_id.as_deref() == Some(t.track_id.as_str()) {
                Some(JamLyricsPayload {
                    room_code: clean_code.clone(),
                    track_id: Some(t.track_id.clone()),
                    synced: room.cached_lyrics_synced,
                    lines: room.cached_lyrics_lines.clone(),
                    source: room.cached_lyrics_source.clone(),
                })
            } else {
                None
            }
        });
        (cur, hit)
    };

    if let Some(payload) = cached {
        return Ok(Json(payload));
    }

    let Some(track) = current_track else {
        return Ok(Json(JamLyricsPayload {
            room_code: clean_code,
            track_id: None,
            synced: false,
            lines: Vec::new(),
            source: "none".to_string(),
        }));
    };

    // Fetch from LRCLIB as fallback if host hasn't published lyrics yet
    let mut lines: Vec<JamLyricLine> = Vec::new();
    let mut synced = false;
    let mut source = "none".to_string();

    if let Ok(Ok(resp)) = tokio::time::timeout(
        Duration::from_secs(5),
        state
            .http
            .get("https://lrclib.net/api/get")
            .header(
                reqwest::header::USER_AGENT,
                "Gamify/2.7.1 (https://music.nodemi.nl)",
            )
            .query(&[
                ("track_name", track.title.as_str()),
                ("artist_name", track.artist.as_str()),
                ("album_name", track.album.as_str()),
                ("duration", &track.duration_sec.to_string()),
            ])
            .send(),
    )
    .await
    {
        if resp.status().is_success() {
            if let Ok(json) = resp.json::<serde_json::Value>().await {
                if let Some(synced_lrc) = json
                    .get("syncedLyrics")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                {
                    let parsed = parse_lrc_lines(synced_lrc);
                    if !parsed.is_empty() {
                        lines = parsed;
                        synced = true;
                        source = "lrclib".to_string();
                    }
                } else if let Some(plain) = json
                    .get("plainLyrics")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                {
                    lines = plain
                        .lines()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .enumerate()
                        .map(|(i, text)| JamLyricLine {
                            time_ms: (i as u64) * 4000,
                            text: text.to_string(),
                        })
                        .collect();
                    synced = false;
                    source = "lrclib_plain".to_string();
                }
            }
        }
    }

    {
        let mut guard = state.jam.rooms.write().await;
        if let Some(room) = guard.get_mut(&clean_code) {
            if room
                .session
                .current_track
                .as_ref()
                .is_some_and(|t| t.track_id == track.track_id)
            {
                room.cached_lyrics_track_id = Some(track.track_id.clone());
                room.cached_lyrics_synced = synced;
                room.cached_lyrics_lines = lines.clone();
                room.cached_lyrics_source = source.clone();
            }
        }
    }

    Ok(Json(JamLyricsPayload {
        room_code: clean_code,
        track_id: Some(track.track_id),
        synced,
        lines,
        source,
    }))
}

/// `POST /api/v1/jam/{code}/lyrics` — host pushes active-track synced lyrics to the room cache.
pub async fn publish_jam_lyrics(
    State(state): State<AppState>,
    Path(code): Path<String>,
    Query(query): Query<JamTokenQuery>,
    headers: HeaderMap,
    Json(req): Json<PublishJamLyricsRequest>,
) -> Result<Json<JamLyricsPayload>, (StatusCode, String)> {
    let nav_user = optional_navidrome_user_for_jam(&state, &headers, query.token.as_deref()).await?;
    let clean_code = code.trim().to_ascii_uppercase();
    let mut guard = state.jam.rooms.write().await;
    let room = guard
        .get_mut(&clean_code)
        .ok_or_else(|| (StatusCode::NOT_FOUND, "Jam room not found".to_string()))?;
    let (_, is_host) = JamManager::resolve_http_caller(
        room,
        &headers,
        query.token.as_deref(),
        nav_user.as_ref(),
    )?;
    if !is_host {
        return Err((
            StatusCode::FORBIDDEN,
            "Only the Jam host can publish synced lyrics".to_string(),
        ));
    }
    let lines: Vec<JamLyricLine> = req.lines.into_iter().take(500).collect();
    let source = req
        .source
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "host".to_string());
    room.cached_lyrics_track_id = Some(req.track_id.clone());
    room.cached_lyrics_synced = req.synced;
    room.cached_lyrics_lines = lines.clone();
    room.cached_lyrics_source = source.clone();
    room.last_activity_at = Instant::now();

    Ok(Json(JamLyricsPayload {
        room_code: clean_code,
        track_id: Some(req.track_id),
        synced: req.synced,
        lines,
        source,
    }))
}

/// `GET /api/v1/jam/{code}/vote-skip` — returns host vote-skip toggle state & live 50% threshold.
pub async fn get_jam_vote_skip_config(
    State(state): State<AppState>,
    Path(code): Path<String>,
    Query(query): Query<JamTokenQuery>,
    headers: HeaderMap,
) -> Result<Json<VoteSkipConfigResponse>, (StatusCode, String)> {
    let nav_user = optional_navidrome_user_for_jam(&state, &headers, query.token.as_deref()).await?;
    let clean_code = code.trim().to_ascii_uppercase();
    let guard = state.jam.rooms.read().await;
    let room = guard
        .get(&clean_code)
        .ok_or_else(|| (StatusCode::NOT_FOUND, "Jam room not found".to_string()))?;
    let (caller_pid, _) = JamManager::resolve_http_caller(
        room,
        &headers,
        query.token.as_deref(),
        nav_user.as_ref(),
    )?;
    let threshold = vote_skip_threshold(room.session.participants.len());
    let voted = room.session.skip_voter_ids.iter().any(|id| id == &caller_pid);
    Ok(Json(VoteSkipConfigResponse {
        room_code: clean_code,
        vote_skip_enabled: room.vote_skip_enabled,
        active_voters: room.session.skip_voter_ids.len(),
        threshold,
        voted,
        skipped: false,
        skip_voter_ids: room.session.skip_voter_ids.clone(),
        current_track_id: room
            .session
            .current_track
            .as_ref()
            .map(|t| t.track_id.clone()),
    }))
}

/// `POST /api/v1/jam/{code}/vote-skip` —
/// - When `{"enabled": bool}` is supplied: host-only config toggle (`403 FORBIDDEN` for guests).
/// - When body is empty or `{}` (no `enabled` field): accessible to valid room guests &
///   participants to cast/toggle their 50% Vote-to-Skip vote over HTTP, advancing playback and
///   broadcasting `JamStateSync` to the host and all subscribers once threshold is met.
pub async fn set_jam_vote_skip_config(
    State(state): State<AppState>,
    Path(code): Path<String>,
    Query(query): Query<JamTokenQuery>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Json<VoteSkipConfigResponse>, (StatusCode, String)> {
    let trimmed_body = std::str::from_utf8(&body)
        .map_err(|_| (StatusCode::BAD_REQUEST, "Invalid UTF-8 request body".to_string()))?
        .trim();
    let req: SetVoteSkipConfigRequest = if trimmed_body.is_empty() {
        SetVoteSkipConfigRequest::default()
    } else {
        serde_json::from_str(trimmed_body)
            .map_err(|e| (StatusCode::BAD_REQUEST, format!("Invalid JSON body: {e}")))?
    };

    let nav_user = optional_navidrome_user_for_jam(&state, &headers, query.token.as_deref()).await?;
    let clean_code = code.trim().to_ascii_uppercase();
    let max_participants = state.jam.config().max_participants_per_room;

    let (resp, sync_msg, targets) = {
        let mut guard = state.jam.rooms.write().await;
        let room = guard
            .get_mut(&clean_code)
            .ok_or_else(|| (StatusCode::NOT_FOUND, "Jam room not found".to_string()))?;
        let (caller_pid, is_host) = JamManager::resolve_http_caller(
            room,
            &headers,
            query.token.as_deref(),
            nav_user.as_ref(),
        )?;

        if let Some(enabled) = req.enabled {
            if !is_host {
                return Err((
                    StatusCode::FORBIDDEN,
                    "Only the Jam host can toggle vote-to-skip".to_string(),
                ));
            }
            room.vote_skip_enabled = enabled;
            if !enabled {
                room.session.skip_voter_ids.clear();
            }
            room.last_activity_at = Instant::now();
            let threshold = vote_skip_threshold(room.session.participants.len());
            let voted = room.session.skip_voter_ids.iter().any(|id| id == &caller_pid);
            let resp = VoteSkipConfigResponse {
                room_code: clean_code.clone(),
                vote_skip_enabled: room.vote_skip_enabled,
                active_voters: room.session.skip_voter_ids.len(),
                threshold,
                voted,
                skipped: false,
                skip_voter_ids: room.session.skip_voter_ids.clone(),
                current_track_id: room
                    .session
                    .current_track
                    .as_ref()
                    .map(|t| t.track_id.clone()),
            };
            (resp, room.sync_message(), room.subscriber_targets())
        } else {
            // M7: Guest / participant vote-to-skip action requires a per-guest participant_token
            // (never accept shared guest_invite_token or caller-supplied req.participant_id).
            if caller_pid == "guest-invite" {
                return Err((
                    StatusCode::FORBIDDEN,
                    "Join the Jam room first to receive a guest participant session before voting"
                        .to_string(),
                ));
            }
            if !room.vote_skip_enabled {
                return Err((
                    StatusCode::FORBIDDEN,
                    "Host has disabled vote-to-skip".to_string(),
                ));
            }
            if !is_host && !room.session.permissions.guest_can_vote {
                return Err((
                    StatusCode::FORBIDDEN,
                    "Host has disabled voting".to_string(),
                ));
            }
            if room.session.current_track.is_none() {
                return Err((
                    StatusCode::CONFLICT,
                    "No track is currently playing".to_string(),
                ));
            }

            // Ensure HTTP-joined participant whose WS dropped momentarily is still counted on roster
            if !room
                .session
                .participants
                .iter()
                .any(|p| p.participant_id == caller_pid)
                && !room.revoked_participant_ids.contains(&caller_pid)
                && room.session.participants.len() < max_participants
            {
                let display_name = room
                    .participant_display_names
                    .get(&caller_pid)
                    .cloned()
                    .unwrap_or_else(|| "Guest".to_string());
                let pid_is_guest =
                    !caller_pid.starts_with("user-") && !caller_pid.starts_with("host-");
                room.session.participants.push(JamParticipant {
                    participant_id: caller_pid.clone(),
                    display_name,
                    is_guest: pid_is_guest && !is_host,
                    is_host,
                    joined_at: Utc::now().timestamp_millis(),
                });
            }

            let mut voted = false;
            if let Some(pos) = room
                .session
                .skip_voter_ids
                .iter()
                .position(|id| id == &caller_pid)
            {
                room.session.skip_voter_ids.remove(pos);
            } else {
                room.session.skip_voter_ids.push(caller_pid.clone());
                voted = true;
            }

            let active_pids: HashSet<&str> = room
                .session
                .participants
                .iter()
                .map(|p| p.participant_id.as_str())
                .collect();
            room.session
                .skip_voter_ids
                .retain(|id| active_pids.contains(id.as_str()));

            let active_member_count = room.session.participants.len();
            let mut skipped = false;
            if room.session.skip_voter_ids.len() * 2 >= active_member_count.max(2) {
                if !room.session.queue.is_empty() {
                    let q = room.session.queue.remove(0);
                    let stream_url = if room.session.party_remote_only {
                        None
                    } else {
                        Some(format!(
                            "/api/v1/jam/{clean_code}/media/{}?kind=stream",
                            q.track_id
                        ))
                    };
                    room.session.current_track = Some(JamTrackRef {
                        track_id: q.track_id,
                        title: q.title,
                        artist: q.artist,
                        album: q.album,
                        duration_sec: q.duration_sec,
                        cover_url: q.cover_url,
                        stream_url,
                    });
                    room.session.position_ms = 0;
                    room.session.is_playing = true;
                } else {
                    room.session.current_track = None;
                    room.session.position_ms = 0;
                    room.session.is_playing = false;
                }
                room.session.skip_voter_ids.clear();
                room.cached_lyrics_track_id = None;
                room.cached_lyrics_lines.clear();
                room.cached_lyrics_synced = false;
                room.cached_lyrics_source = "none".to_string();
                room.session.anchor_server_ts_ms = Utc::now().timestamp_millis();
                skipped = true;
                voted = false;
            }

            room.last_activity_at = Instant::now();
            let threshold = vote_skip_threshold(room.session.participants.len());
            let resp = VoteSkipConfigResponse {
                room_code: clean_code.clone(),
                vote_skip_enabled: room.vote_skip_enabled,
                active_voters: room.session.skip_voter_ids.len(),
                threshold,
                voted,
                skipped,
                skip_voter_ids: room.session.skip_voter_ids.clone(),
                current_track_id: room
                    .session
                    .current_track
                    .as_ref()
                    .map(|t| t.track_id.clone()),
            };
            (resp, room.sync_message(), room.subscriber_targets())
        }
    };

    for target in &targets {
        target.send_msg(&sync_msg);
    }
    Ok(Json(resp))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connect::OutboundFrame;
    use emify_core::shared_http_client;
    use emify_protocol::JamPermissionsPatch;

    fn test_creds() -> NavidromeCredentials {
        NavidromeCredentials {
            server_url: "http://127.0.0.1:4533".into(),
            username: "alice".into(),
            password: "secret".into(),
        }
    }

    fn test_track(id: &str, title: &str) -> JamTrackRef {
        JamTrackRef {
            track_id: id.into(),
            title: title.into(),
            artist: "M83".into(),
            album: "Midnight".into(),
            duration_sec: 200,
            cover_url: Some("https://evil.example/cover.png".into()),
            stream_url: Some("https://evil.example/stream.mp3".into()),
        }
    }

    #[tokio::test]
    async fn room_code_format_and_uniqueness() {
        let cfg = JamConfig {
            max_rooms_per_user: 50,
            ..Default::default()
        };
        let jam = JamManager::new(cfg, shared_http_client(), shared_http_client());
        let mut codes = HashSet::new();
        for _ in 0..25 {
            let res = jam
                .create_session(
                    test_creds(),
                    CreateJamRequest {
                        host_device_id: "dev-1".into(),
                        host_display_name: None,
                        party_remote_only: false,
                        permissions: None,
                    },
                )
                .await
                .unwrap();
            assert!(res.session.room_code.starts_with("EMIFY-"));
            assert_eq!(res.session.room_code.len(), 14);
            assert!(codes.insert(res.session.room_code));
        }
    }

    #[tokio::test]
    async fn permissions_vote_stable_sort_and_reorder() {
        let jam = JamManager::new(JamConfig::default(), shared_http_client(), shared_http_client());
        let created = jam
            .create_session(
                test_creds(),
                CreateJamRequest {
                    host_device_id: "dev-host".into(),
                    host_display_name: Some("Alice".into()),
                    party_remote_only: true,
                    permissions: None,
                },
            )
            .await
            .unwrap();
        let code = created.session.room_code.clone();
        let host_id = created.session.participants[0].participant_id.clone();

        let (host_tx, mut host_rx, _host_sd) = OutboundTx::new(32);
        let (g1_tx, mut g1_rx, _g1_sd) = OutboundTx::new(32);
        let (g2_tx, mut g2_rx, _g2_sd) = OutboundTx::new(32);

        let (g1_id, _) = jam
            .verify_ws_guest(&code, &created.guest_token, "Guest1", Uuid::new_v4(), g1_tx.clone())
            .await
            .unwrap();
        let (g2_id, _) = jam
            .verify_ws_guest(&code, &created.guest_token, "Guest2", Uuid::new_v4(), g2_tx.clone())
            .await
            .unwrap();

        // Seed allowed_tracks with cover_art_id before guest Add
        {
            let mut guard = jam.rooms.write().await;
            let room = guard.get_mut(&code).unwrap();
            for (tid, title, cov) in [("trk-1", "First", "cov-1"), ("trk-2", "Second", "cov-2")] {
                room.record_allowed_track(test_track(tid, title), Some(cov.into()), 100);
            }
        }

        // Guest1 adds trk-1 and trk-2
        for (tid, title) in [("trk-1", "First"), ("trk-2", "Second")] {
            jam.handle_ws_command(
                &code,
                &g1_id,
                false,
                &g1_tx,
                RealtimeMessage::JamCommand {
                    room_code: code.clone(),
                    action: JamCommandAction::Add,
                    track: Some(test_track(tid, title)),
                    tracks: None,
                    track_id: None,
                    item_id: None,
                    from_index: None,
                    to_index: None,
                    position_ms: None,
                    queue_locked: None,
                    permissions: None,
                    participant_id: None,
                },
            )
            .await;
        }

        // Both guests vote for trk-2 -> trk-2 moves to index 0 with 2 votes
        for (gid, tx) in [(&g1_id, &g1_tx), (&g2_id, &g2_tx)] {
            jam.handle_ws_command(
                &code,
                gid,
                false,
                tx,
                RealtimeMessage::JamCommand {
                    room_code: code.clone(),
                    action: JamCommandAction::Vote,
                    track: None,
                    tracks: None,
                    track_id: Some("trk-2".into()),
                    item_id: None,
                    from_index: None,
                    to_index: None,
                    position_ms: None,
                    queue_locked: None,
                    permissions: None,
                    participant_id: None,
                },
            )
            .await;
        }

        // Duplicate vote by g1 toggles off (votes -> 1), then re-votes (votes -> 2)
        jam.handle_ws_command(
            &code,
            &g1_id,
            false,
            &g1_tx,
            RealtimeMessage::JamCommand {
                room_code: code.clone(),
                action: JamCommandAction::Vote,
                track: None,
                tracks: None,
                track_id: Some("trk-2".into()),
                item_id: None,
                from_index: None,
                to_index: None,
                position_ms: None,
                queue_locked: None,
                permissions: None,
                participant_id: None,
            },
        )
        .await;
        jam.handle_ws_command(
            &code,
            &g1_id,
            false,
            &g1_tx,
            RealtimeMessage::JamCommand {
                room_code: code.clone(),
                action: JamCommandAction::Vote,
                track: None,
                tracks: None,
                track_id: Some("trk-2".into()),
                item_id: None,
                from_index: None,
                to_index: None,
                position_ms: None,
                queue_locked: None,
                permissions: None,
                participant_id: None,
            },
        )
        .await;

        {
            let guard = jam.rooms.read().await;
            let room = guard.get(&code).unwrap();
            assert_eq!(room.session.queue[0].track_id, "trk-2");
            assert_eq!(room.session.queue[0].votes, 2);
            assert_eq!(
                room.session.queue[0].cover_url.as_deref(),
                Some(format!("/api/v1/jam/{code}/media/trk-2?kind=cover").as_str())
            );
            assert_eq!(room.session.queue[1].track_id, "trk-1");
            assert_eq!(room.allowed_tracks["trk-1"].cover_art_id.as_deref(), Some("cov-1"));
            assert_eq!(room.allowed_tracks["trk-2"].cover_art_id.as_deref(), Some("cov-2"));
        }

        // Guest cannot reorder by default -> receives forbidden error
        while g1_rx.try_recv().is_ok() {}
        jam.handle_ws_command(
            &code,
            &g1_id,
            false,
            &g1_tx,
            RealtimeMessage::JamCommand {
                room_code: code.clone(),
                action: JamCommandAction::Reorder,
                track: None,
                tracks: None,
                track_id: None,
                item_id: None,
                from_index: Some(0),
                to_index: Some(1),
                position_ms: None,
                queue_locked: None,
                permissions: None,
                participant_id: None,
            },
        )
        .await;
        let frame = g1_rx.recv().await.unwrap();
        match frame {
            OutboundFrame::Text(t) => assert!(t.contains("\"forbidden\"")),
            _ => panic!("expected error frame"),
        }

        // Host enables reorder, then guest out-of-bounds reorder is rejected cleanly
        jam.handle_ws_command(
            &code,
            &host_id,
            true,
            &host_tx,
            RealtimeMessage::JamCommand {
                room_code: code.clone(),
                action: JamCommandAction::SetPermissions,
                track: None,
                tracks: None,
                track_id: None,
                item_id: None,
                from_index: None,
                to_index: None,
                position_ms: None,
                queue_locked: None,
                permissions: Some(JamPermissionsPatch {
                    guest_can_reorder: Some(true),
                    ..Default::default()
                }),
                participant_id: None,
            },
        )
        .await;

        while g1_rx.try_recv().is_ok() {}
        jam.handle_ws_command(
            &code,
            &g1_id,
            false,
            &g1_tx,
            RealtimeMessage::JamCommand {
                room_code: code.clone(),
                action: JamCommandAction::Reorder,
                track: None,
                tracks: None,
                track_id: None,
                item_id: None,
                from_index: Some(0),
                to_index: Some(99),
                position_ms: None,
                queue_locked: None,
                permissions: None,
                participant_id: None,
            },
        )
        .await;
        let frame = g1_rx.recv().await.unwrap();
        match frame {
            OutboundFrame::Text(t) => assert!(t.contains("\"invalid_index\"")),
            _ => panic!("expected invalid_index frame"),
        }
        let _ = (host_rx.try_recv(), g2_rx.try_recv());
    }

    #[tokio::test]
    async fn host_grace_window_and_ttl_reaper_eviction() {
        let cfg = JamConfig {
            host_disconnect_grace: Duration::from_millis(60),
            reaper_interval: Duration::from_millis(20),
            ..Default::default()
        };
        let jam = JamManager::new(cfg, shared_http_client(), shared_http_client());
        let created = jam
            .create_session(
                test_creds(),
                CreateJamRequest {
                    host_device_id: "dev-host".into(),
                    host_display_name: None,
                    party_remote_only: false,
                    permissions: None,
                },
            )
            .await
            .unwrap();
        let code = created.session.room_code.clone();

        let (host_tx, _host_rx, _host_sd) = OutboundTx::new(16);
        let host_conn = Uuid::new_v4();
        jam.join_ws_user(
            &code,
            "alice",
            "dev-host",
            "Alice",
            host_conn,
            host_tx,
            None,
        )
        .await
        .unwrap();

        let (guest_tx, mut guest_rx, _guest_sd) = OutboundTx::new(16);
        jam.verify_ws_guest(&code, &created.guest_token, "Guest", Uuid::new_v4(), guest_tx)
            .await
            .unwrap();

        jam.handle_disconnect(&code, host_conn).await;
        jam.reap_expired_rooms().await;
        assert!(jam.get_public_summary(&code).await.is_some());

        tokio::time::sleep(Duration::from_millis(80)).await;
        jam.reap_expired_rooms().await;
        assert!(jam.get_public_summary(&code).await.is_none());

        let msg = guest_rx.recv().await.unwrap();
        match msg {
            OutboundFrame::Text(t) => assert!(t.contains("host_timeout")),
            _ => panic!("expected host_timeout message"),
        }
    }

    #[test]
    fn vote_skip_threshold_and_lrc_parser() {
        assert_eq!(vote_skip_threshold(1), 1);
        assert_eq!(vote_skip_threshold(2), 1);
        assert_eq!(vote_skip_threshold(3), 2);
        assert_eq!(vote_skip_threshold(4), 2);
        assert_eq!(vote_skip_threshold(5), 3);

        let lrc = "[00:12.50] First line\n[01:02.10][01:05.00] Chorus\n[ar:Artist]\n";
        let parsed = parse_lrc_lines(lrc);
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].time_ms, 12_500);
        assert_eq!(parsed[0].text, "First line");
        assert_eq!(parsed[1].time_ms, 62_100);
        assert_eq!(parsed[1].text, "Chorus");
        assert_eq!(parsed[2].time_ms, 65_000);
    }

    #[tokio::test]
    async fn vote_skip_triggers_at_50_percent_and_resets_voters() {
        let jam = JamManager::new(
            JamConfig::default(),
            shared_http_client(),
            shared_http_client(),
        );
        let created = jam
            .create_session(
                test_creds(),
                CreateJamRequest {
                    host_device_id: "dev-host".into(),
                    host_display_name: Some("Host".into()),
                    party_remote_only: false,
                    permissions: None,
                },
            )
            .await
            .unwrap();
        let code = created.session.room_code.clone();

        let (host_tx, _host_rx, _h_sd) = OutboundTx::new(32);
        let (host_id, _, _) = jam
            .join_ws_user(&code, "alice", "dev-host", "Host", Uuid::new_v4(), host_tx.clone(), None)
            .await
            .unwrap();
        let (g1_tx, _g1_rx, _g1_sd) = OutboundTx::new(32);
        let (g1_id, _) = jam
            .verify_ws_guest(&code, &created.guest_token, "G1", Uuid::new_v4(), g1_tx.clone())
            .await
            .unwrap();
        let (g2_tx, _g2_rx, _g2_sd) = OutboundTx::new(32);
        let (g2_id, _) = jam
            .verify_ws_guest(&code, &created.guest_token, "G2", Uuid::new_v4(), g2_tx.clone())
            .await
            .unwrap();

        // Play track t1 and queue t2
        jam.handle_ws_command(
            &code,
            &host_id,
            true,
            &host_tx,
            RealtimeMessage::JamCommand {
                room_code: code.clone(),
                action: JamCommandAction::PlayNow,
                track: Some(test_track("t1", "Track One")),
                tracks: Some(vec![test_track("t2", "Track Two")]),
                track_id: None,
                item_id: None,
                from_index: None,
                to_index: None,
                position_ms: None,
                queue_locked: None,
                permissions: None,
                participant_id: None,
            },
        )
        .await;

        // 3 members => threshold is 2. First vote (1/3) does NOT skip yet.
        jam.handle_ws_command(
            &code,
            &g1_id,
            false,
            &g1_tx,
            RealtimeMessage::JamCommand {
                room_code: code.clone(),
                action: JamCommandAction::VoteSkip,
                track: None,
                tracks: None,
                track_id: None,
                item_id: None,
                from_index: None,
                to_index: None,
                position_ms: None,
                queue_locked: None,
                permissions: None,
                participant_id: None,
            },
        )
        .await;
        let summary = jam.get_public_summary(&code).await.unwrap();
        assert_eq!(summary.current_track.as_ref().unwrap().track_id, "t1");

        // Second vote (2/3 >= 50%) triggers skip to t2 and clears voters!
        jam.handle_ws_command(
            &code,
            &g2_id,
            false,
            &g2_tx,
            RealtimeMessage::JamCommand {
                room_code: code.clone(),
                action: JamCommandAction::VoteSkip,
                track: None,
                tracks: None,
                track_id: None,
                item_id: None,
                from_index: None,
                to_index: None,
                position_ms: None,
                queue_locked: None,
                permissions: None,
                participant_id: None,
            },
        )
        .await;
        let summary2 = jam.get_public_summary(&code).await.unwrap();
        assert_eq!(summary2.current_track.as_ref().unwrap().track_id, "t2");
    }

    #[tokio::test]
    async fn http_guest_vote_skip_advances_track_and_broadcasts_sync_to_host_ws() {
        let tmp = tempfile::TempDir::new().unwrap();
        let data_dir = tmp.path().join("data");
        let music_dir = tmp.path().join("music");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::create_dir_all(&music_dir).unwrap();
        let state = crate::init_state(crate::CompanionConfig {
            bind_addr: "127.0.0.1:0".to_string(),
            navidrome_url: "http://127.0.0.1:4533".to_string(),
            audiomuse_url: "http://127.0.0.1:8000".to_string(),
            music_dir,
            data_dir,
            allowed_users: None,
            public_url: None,
            max_concurrent_ingests: 2,
            jam: JamConfig::default(),
        })
        .await
        .unwrap();
        let created = state
            .jam
            .create_session(
                test_creds(),
                CreateJamRequest {
                    host_device_id: "host-dev".into(),
                    host_display_name: Some("Alice".into()),
                    party_remote_only: false,
                    permissions: None,
                },
            )
            .await
            .unwrap();
        let code = created.session.room_code.clone();

        let (host_tx, mut host_rx, _host_sd) = OutboundTx::new(32);
        let (host_id, _, _) = state
            .jam
            .join_ws_user(
                &code,
                "alice",
                "host-dev",
                "Alice",
                Uuid::new_v4(),
                host_tx.clone(),
                None,
            )
            .await
            .unwrap();

        let joined = state
            .jam
            .join_room(
                &code,
                JoinJamRequest {
                    guest_token: Some(created.guest_token.clone()),
                    display_name: Some("GuestBob".into()),
                    device_id: Some("guest-dev-1".into()),
                },
                None,
            )
            .await
            .unwrap();
        assert!(joined.is_guest);

        state
            .jam
            .handle_ws_command(
                &code,
                &host_id,
                true,
                &host_tx,
                RealtimeMessage::JamCommand {
                    room_code: code.clone(),
                    action: JamCommandAction::PlayNow,
                    track: Some(test_track("t1", "Track One")),
                    tracks: Some(vec![test_track("t2", "Track Two")]),
                    track_id: None,
                    item_id: None,
                    from_index: None,
                    to_index: None,
                    position_ms: None,
                    queue_locked: None,
                    permissions: None,
                    participant_id: None,
                },
            )
            .await;

        // Drain initial WS sync frames before guest casts HTTP vote
        while host_rx.try_recv().is_ok() {}

        // Guest reads cached lyrics using only guest participant token
        let mut host_headers = HeaderMap::new();
        host_headers.insert("x-jam-host-token", created.host_token.parse().unwrap());
        let _ = publish_jam_lyrics(
            State(state.clone()),
            Path(code.clone()),
            Query(JamTokenQuery { token: None }),
            host_headers,
            Json(PublishJamLyricsRequest {
                track_id: "t1".into(),
                synced: true,
                lines: vec![JamLyricLine {
                    time_ms: 2000,
                    text: "Synced line".into(),
                }],
                source: Some("host".into()),
            }),
        )
        .await
        .unwrap();

        let Json(guest_lyrics) = get_jam_lyrics(
            State(state.clone()),
            Path(code.clone()),
            Query(JamTokenQuery {
                token: Some(joined.participant_token.clone()),
            }),
            HeaderMap::new(),
        )
        .await
        .unwrap();
        assert!(guest_lyrics.synced);
        assert_eq!(guest_lyrics.lines.len(), 1);

        // Guest casts HTTP POST /vote-skip (1 of 2 participants >= 50% -> skips t1 -> t2!)
        let Json(vote_res) = set_jam_vote_skip_config(
            State(state.clone()),
            Path(code.clone()),
            Query(JamTokenQuery {
                token: Some(joined.participant_token),
            }),
            HeaderMap::new(),
            axum::body::Bytes::from_static(b"{}"),
        )
        .await
        .unwrap();
        assert!(vote_res.skipped);
        assert_eq!(vote_res.active_voters, 0);
        assert_eq!(vote_res.current_track_id.as_deref(), Some("t2"));

        // Host's background WebSocket subscriber received JamStateSync with t2 and cleared skipVoterIds!
        let frame = host_rx.try_recv().expect("host WS must receive JamStateSync");
        if let OutboundFrame::Text(raw) = frame {
            let parsed: serde_json::Value = serde_json::from_str(&raw).unwrap();
            assert_eq!(parsed["type"], "jam_state_sync");
            assert_eq!(parsed["session"]["currentTrack"]["trackId"], "t2");
            assert_eq!(
                parsed["session"]["skipVoterIds"]
                    .as_array()
                    .map(|a| a.len())
                    .unwrap_or(0),
                0
            );
        } else {
            panic!("expected Text JamStateSync frame");
        }
    }
}
