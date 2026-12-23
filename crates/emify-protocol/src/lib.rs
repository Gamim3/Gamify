use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Source origin for a track in Emify's unified library.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrackSource {
    Navidrome,
    Downloaded,
    LocalPrivate,
}

/// Transition behavior between consecutive tracks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransitionMode {
    Off,
    Gapless,
    SmartCrossfade,
    AutoMix,
}

/// Core normalized track representation shared across client & companion.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub artist_id: Option<String>,
    pub album: String,
    pub album_id: Option<String>,
    pub duration_secs: u32,
    pub track_number: Option<u32>,
    pub year: Option<u32>,
    pub genre: Option<String>,
    pub bitrate_kbps: Option<u32>,
    pub suffix: Option<String>,
    pub cover_art_id: Option<String>,
    pub starred: bool,
    pub bpm: Option<f32>,
    pub source: TrackSource,
}

/// Ingestion job submitted to the Emify Companion (direct local audio upload).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestJob {
    pub id: Uuid,
    pub kind: IngestKind,
    pub status: IngestStatus,
    pub source_label: String,
    pub progress_pct: u8,
    pub created_at: DateTime<Utc>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IngestKind {
    YoutubeUrl { url: String, auto_sync: bool },
    DirectUpload { filename: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IngestStatus {
    Queued,
    Downloading,
    Tagging,
    ScanningNavidrome,
    Completed,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DevicePlatform {
    Web,
    Linux,
    Windows,
    Android,
    Chromecast,
    #[serde(rename = "DLNA")]
    Dlna,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RepeatMode {
    #[default]
    Off,
    All,
    One,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RealtimeRole {
    User,
    Guest,
    None,
}

/// Emify Connect device descriptor (matches TS `ConnectDevice` / `ConnectDeviceProtocol`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectDevice {
    pub device_id: String,
    pub name: String,
    pub platform: DevicePlatform,
    pub is_active: bool,
    pub volume: u8,
    /// Unix epoch timestamp in milliseconds (`number` in TS).
    pub last_seen: i64,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_user: Option<String>,
}

fn is_false(v: &bool) -> bool {
    !*v
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CastProtocol {
    Chromecast,
    Dlna,
    Sonos,
    #[serde(rename = "airplay")]
    AirPlay,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CastTargetStatus {
    Available,
    Connecting,
    Playing,
    Paused,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CastTarget {
    pub target_id: String,
    pub name: String,
    pub protocol: CastProtocol,
    pub host: String,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room_name: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub pairing_required: bool,
    pub is_manual: bool,
    pub status: CastTargetStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CastDiagnostics {
    pub multicast_available: bool,
    pub docker_bridge_suspected: bool,
    pub mdns_enabled: bool,
    pub ssdp_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_scan_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JamPermissions {
    pub guest_can_add: bool,
    pub guest_can_vote: bool,
    pub guest_can_reorder: bool,
    pub guest_can_control_playback: bool,
}

impl Default for JamPermissions {
    fn default() -> Self {
        Self {
            guest_can_add: true,
            guest_can_vote: true,
            guest_can_reorder: false,
            guest_can_control_playback: false,
        }
    }
}

/// Partial permission patch accepted in `jam_command` (`set_permissions`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct JamPermissionsPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guest_can_add: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guest_can_vote: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guest_can_reorder: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guest_can_control_playback: Option<bool>,
}

impl From<JamPermissions> for JamPermissionsPatch {
    fn from(p: JamPermissions) -> Self {
        Self {
            guest_can_add: Some(p.guest_can_add),
            guest_can_vote: Some(p.guest_can_vote),
            guest_can_reorder: Some(p.guest_can_reorder),
            guest_can_control_playback: Some(p.guest_can_control_playback),
        }
    }
}

impl JamPermissions {
    pub fn apply_patch(&mut self, patch: JamPermissionsPatch) {
        if let Some(v) = patch.guest_can_add {
            self.guest_can_add = v;
        }
        if let Some(v) = patch.guest_can_vote {
            self.guest_can_vote = v;
        }
        if let Some(v) = patch.guest_can_reorder {
            self.guest_can_reorder = v;
        }
        if let Some(v) = patch.guest_can_control_playback {
            self.guest_can_control_playback = v;
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JamParticipant {
    pub participant_id: String,
    pub display_name: String,
    pub is_guest: bool,
    pub is_host: bool,
    /// Unix epoch timestamp in milliseconds.
    pub joined_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JamTrackRef {
    pub track_id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_sec: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JamQueueItem {
    pub item_id: String,
    pub track_id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_sec: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover_url: Option<String>,
    pub added_by: String,
    pub votes: u32,
    #[serde(default)]
    pub voter_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JamSession {
    pub room_code: String,
    pub host_device_id: String,
    pub host_user: String,
    pub party_remote_only: bool,
    pub queue_locked: bool,
    pub permissions: JamPermissions,
    #[serde(default)]
    pub participants: Vec<JamParticipant>,
    #[serde(default)]
    pub queue: Vec<JamQueueItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_track: Option<JamTrackRef>,
    pub position_ms: u64,
    pub is_playing: bool,
    pub anchor_server_ts_ms: i64,
    #[serde(default)]
    pub skip_voter_ids: Vec<String>,
}

/// Reusable Connect playback state snapshot (mirrors `RealtimeMessage::PlaybackState`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackSnapshot {
    pub source_device_id: String,
    pub active_device_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub track_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_sec: Option<u32>,
    pub position_ms: u64,
    pub is_playing: bool,
    pub volume: u8,
    pub shuffle: bool,
    pub repeat_mode: RepeatMode,
    #[serde(default)]
    pub queue_track_ids: Vec<String>,
    pub server_ts_ms: i64,
}

impl From<PlaybackSnapshot> for RealtimeMessage {
    fn from(s: PlaybackSnapshot) -> Self {
        RealtimeMessage::PlaybackState {
            source_device_id: s.source_device_id,
            active_device_id: s.active_device_id,
            track_id: s.track_id,
            title: s.title,
            artist: s.artist,
            album: s.album,
            duration_sec: s.duration_sec,
            position_ms: s.position_ms,
            is_playing: s.is_playing,
            volume: s.volume,
            shuffle: s.shuffle,
            repeat_mode: s.repeat_mode,
            queue_track_ids: s.queue_track_ids,
            server_ts_ms: s.server_ts_ms,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteCommandKind {
    Play,
    Pause,
    Toggle,
    Seek,
    Next,
    Prev,
    SetVolume,
    PlayTrack,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CastAction {
    Load,
    Play,
    Pause,
    Stop,
    Seek,
    SetVolume,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JamCommandAction {
    Add,
    AddNext,
    PlayNow,
    ClearQueue,
    Vote,
    Reorder,
    Remove,
    Play,
    Pause,
    Seek,
    Next,
    VoteSkip,
    LockQueue,
    SetPermissions,
    Kick,
    End,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JamHistoryTrack {
    pub track_id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_sec: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JamHistoryEntry {
    pub id: String,
    pub room_code: String,
    pub host_user: String,
    pub started_at_ms: i64,
    pub ended_at_ms: i64,
    #[serde(default)]
    pub participants: Vec<String>,
    #[serde(default)]
    pub tracks: Vec<JamHistoryTrack>,
    #[serde(default)]
    pub reaction_count: u32,
}

/// WebSocket envelope for Emify Connect, Casting & Jam sessions.
/// `type` tag is `snake_case`; all variant fields are `camelCase`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RealtimeMessage {
    #[serde(rename_all = "camelCase")]
    AuthHello {
        device_id: String,
        device_name: String,
        platform: DevicePlatform,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        user: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        password: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_token: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        guest_token: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        room_code: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    AuthAck {
        ok: bool,
        device_id: String,
        role: RealtimeRole,
        server_ts_ms: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Ping {
        client_ts_ms: i64,
    },
    #[serde(rename_all = "camelCase")]
    Pong {
        client_ts_ms: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        server_ts_ms: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    DeviceAnnounce {
        device: ConnectDevice,
    },
    #[serde(rename_all = "camelCase")]
    DeviceList {
        devices: Vec<ConnectDevice>,
    },
    #[serde(rename_all = "camelCase")]
    PlaybackState {
        source_device_id: String,
        active_device_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        track_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        artist: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        album: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_sec: Option<u32>,
        position_ms: u64,
        is_playing: bool,
        volume: u8,
        shuffle: bool,
        repeat_mode: RepeatMode,
        #[serde(default)]
        queue_track_ids: Vec<String>,
        server_ts_ms: i64,
    },
    #[serde(rename_all = "camelCase")]
    RemoteCommand {
        target_device_id: String,
        command: RemoteCommandKind,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        position_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        volume: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        track_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    PlaybackTransfer {
        from_device_id: String,
        target_device_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        track_id: Option<String>,
        position_ms: u64,
        is_playing: bool,
        #[serde(default)]
        queue_track_ids: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    CastTargets {
        targets: Vec<CastTarget>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        diagnostics: Option<CastDiagnostics>,
    },
    #[serde(rename_all = "camelCase")]
    CastCommand {
        target_id: String,
        action: CastAction,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        track_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        position_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        volume: Option<u8>,
    },
    #[serde(rename_all = "camelCase")]
    JamStateSync {
        session: JamSession,
        server_ts_ms: i64,
    },
    #[serde(rename_all = "camelCase")]
    JamCommand {
        room_code: String,
        action: JamCommandAction,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        track: Option<JamTrackRef>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tracks: Option<Vec<JamTrackRef>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        track_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        item_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from_index: Option<usize>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        to_index: Option<usize>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        position_ms: Option<u64>,
        #[serde(default, alias = "locked", skip_serializing_if = "Option::is_none")]
        queue_locked: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        permissions: Option<JamPermissionsPatch>,
        #[serde(
            default,
            alias = "targetParticipantId",
            skip_serializing_if = "Option::is_none"
        )]
        participant_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    JamReaction {
        room_code: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        participant_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        display_name: Option<String>,
        emoji: String,
        #[serde(default)]
        ts_ms: i64,
    },
    #[serde(rename_all = "camelCase")]
    Error {
        code: String,
        message: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn realtime_message_roundtrip_all_variants() {
        let device = ConnectDevice {
            device_id: "dev-1".to_string(),
            name: "Chrome Desktop".to_string(),
            platform: DevicePlatform::Dlna,
            is_active: true,
            volume: 75,
            last_seen: 1_700_000_000_123,
            capabilities: vec!["play".into(), "seek".into()],
            owner_user: Some("alice".into()),
        };

        let session = JamSession {
            room_code: "EMIFY-9K2M".to_string(),
            host_device_id: "dev-1".to_string(),
            host_user: "alice".to_string(),
            party_remote_only: false,
            queue_locked: false,
            permissions: JamPermissions::default(),
            participants: vec![JamParticipant {
                participant_id: "p-1".into(),
                display_name: "Alice".into(),
                is_guest: false,
                is_host: true,
                joined_at: 1_700_000_000_000,
            }],
            queue: vec![JamQueueItem {
                item_id: "item-1".into(),
                track_id: "trk-1".into(),
                title: "Neon Horizon".into(),
                artist: "M83".into(),
                album: "Midnight".into(),
                duration_sec: 210,
                cover_url: Some("/api/v1/jam/EMIFY-9K2M/media/trk-1?kind=cover".into()),
                added_by: "p-1".into(),
                votes: 1,
                voter_ids: vec!["p-1".into()],
            }],
            current_track: Some(JamTrackRef {
                track_id: "trk-1".into(),
                title: "Neon Horizon".into(),
                artist: "M83".into(),
                album: "Midnight".into(),
                duration_sec: 210,
                cover_url: None,
                stream_url: None,
            }),
            position_ms: 12_500,
            is_playing: true,
            anchor_server_ts_ms: 1_700_000_000_500,
            skip_voter_ids: vec![],
        };

        let samples = vec![
            (
                "auth_hello",
                RealtimeMessage::AuthHello {
                    device_id: "dev-1".into(),
                    device_name: "Web".into(),
                    platform: DevicePlatform::Web,
                    user: Some("alice".into()),
                    password: Some("secret".into()),
                    session_token: None,
                    guest_token: None,
                    room_code: Some("EMIFY-9K2M".into()),
                },
            ),
            (
                "auth_ack",
                RealtimeMessage::AuthAck {
                    ok: true,
                    device_id: "dev-1".into(),
                    role: RealtimeRole::User,
                    server_ts_ms: 1_700_000_000_000,
                    error: None,
                },
            ),
            (
                "ping",
                RealtimeMessage::Ping {
                    client_ts_ms: 1_700_000_000_001,
                },
            ),
            (
                "pong",
                RealtimeMessage::Pong {
                    client_ts_ms: 1_700_000_000_001,
                    server_ts_ms: Some(1_700_000_000_005),
                },
            ),
            (
                "device_announce",
                RealtimeMessage::DeviceAnnounce {
                    device: device.clone(),
                },
            ),
            (
                "device_list",
                RealtimeMessage::DeviceList {
                    devices: vec![device.clone()],
                },
            ),
            (
                "playback_state",
                RealtimeMessage::PlaybackState {
                    source_device_id: "dev-1".into(),
                    active_device_id: "dev-1".into(),
                    track_id: Some("trk-1".into()),
                    title: Some("Neon Horizon".into()),
                    artist: Some("M83".into()),
                    album: Some("Midnight".into()),
                    duration_sec: Some(210),
                    position_ms: 42_000,
                    is_playing: true,
                    volume: 80,
                    shuffle: false,
                    repeat_mode: RepeatMode::All,
                    queue_track_ids: vec!["trk-1".into(), "trk-2".into()],
                    server_ts_ms: 1_700_000_000_999,
                },
            ),
            (
                "remote_command",
                RealtimeMessage::RemoteCommand {
                    target_device_id: "dev-2".into(),
                    command: RemoteCommandKind::SetVolume,
                    position_ms: None,
                    volume: Some(60),
                    track_id: None,
                },
            ),
            (
                "playback_transfer",
                RealtimeMessage::PlaybackTransfer {
                    from_device_id: "dev-1".into(),
                    target_device_id: "dev-2".into(),
                    track_id: Some("trk-1".into()),
                    position_ms: 42_500,
                    is_playing: true,
                    queue_track_ids: vec!["trk-1".into()],
                },
            ),
            (
                "cast_targets",
                RealtimeMessage::CastTargets {
                    targets: vec![CastTarget {
                        target_id: "cast-1".into(),
                        name: "Living Room Speaker".into(),
                        protocol: CastProtocol::Chromecast,
                        host: "192.168.1.40".into(),
                        port: 8009,
                        model: Some("Nest Audio".into()),
                        room_name: None,
                        pairing_required: false,
                        is_manual: true,
                        status: CastTargetStatus::Available,
                        error_message: None,
                    }],
                    diagnostics: Some(CastDiagnostics {
                        multicast_available: false,
                        docker_bridge_suspected: true,
                        mdns_enabled: true,
                        ssdp_enabled: true,
                        last_scan_at: Some(1_700_000_000_000),
                        message: Some("Use network_mode: host".into()),
                    }),
                },
            ),
            (
                "cast_command",
                RealtimeMessage::CastCommand {
                    target_id: "cast-1".into(),
                    action: CastAction::Load,
                    track_id: Some("trk-1".into()),
                    position_ms: Some(0),
                    volume: Some(50),
                },
            ),
            (
                "jam_state_sync",
                RealtimeMessage::JamStateSync {
                    session,
                    server_ts_ms: 1_700_000_000_500,
                },
            ),
            (
                "jam_command",
                RealtimeMessage::JamCommand {
                    room_code: "EMIFY-9K2M".into(),
                    action: JamCommandAction::LockQueue,
                    track: None,
                    tracks: None,
                    track_id: None,
                    item_id: None,
                    from_index: None,
                    to_index: None,
                    position_ms: None,
                    queue_locked: Some(true),
                    permissions: Some(JamPermissionsPatch {
                        guest_can_add: Some(false),
                        ..Default::default()
                    }),
                    participant_id: None,
                },
            ),
            (
                "error",
                RealtimeMessage::Error {
                    code: "forbidden".into(),
                    message: "Host only".into(),
                },
            ),
        ];

        for (expected_type, msg) in samples {
            let val = serde_json::to_value(&msg).expect("serialize");
            assert_eq!(val["type"].as_str(), Some(expected_type));
            let decoded: RealtimeMessage = serde_json::from_value(val).expect("deserialize");
            assert_eq!(decoded, msg);
        }
    }

    #[test]
    fn jam_session_and_device_camel_case_contract() {
        let dev = ConnectDevice {
            device_id: "d1".into(),
            name: "Speaker".into(),
            platform: DevicePlatform::Dlna,
            is_active: false,
            volume: 50,
            last_seen: 123456,
            capabilities: vec![],
            owner_user: Some("alice".into()),
        };
        let v = serde_json::to_value(&dev).unwrap();
        assert_eq!(v["deviceId"], "d1");
        assert_eq!(v["platform"], "DLNA");
        assert_eq!(v["isActive"], false);
        assert_eq!(v["lastSeen"], 123456);
        assert_eq!(v["ownerUser"], "alice");
        assert!(v.get("device_id").is_none());

        let cmd_json = serde_json::json!({
            "type": "jam_command",
            "roomCode": "EMIFY-1234",
            "action": "lock_queue",
            "locked": true,
            "permissions": { "guestCanAdd": false }
        });
        let parsed: RealtimeMessage = serde_json::from_value(cmd_json).unwrap();
        match parsed {
            RealtimeMessage::JamCommand {
                room_code,
                queue_locked,
                permissions,
                ..
            } => {
                assert_eq!(room_code, "EMIFY-1234");
                assert_eq!(queue_locked, Some(true));
                assert_eq!(permissions.unwrap().guest_can_add, Some(false));
            }
            other => panic!("unexpected variant: {other:?}"),
        }
    }
}
