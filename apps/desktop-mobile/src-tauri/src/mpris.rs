use std::sync::Mutex;

use serde::{Deserialize, Serialize};
#[cfg(all(desktop, target_os = "linux"))]
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MprisPlaybackState {
    #[serde(default)]
    pub track_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub artist: Option<String>,
    #[serde(default)]
    pub album: Option<String>,
    #[serde(default, alias = "coverArtUrl")]
    pub cover_url: Option<String>,
    #[serde(default)]
    pub is_playing: bool,
    #[serde(default)]
    pub position_sec: f64,
    #[serde(default)]
    pub duration_sec: f64,
    #[serde(default)]
    pub volume: Option<f64>,
    #[serde(default)]
    pub can_go_next: Option<bool>,
    #[serde(default)]
    pub can_go_previous: Option<bool>,
}

/// Holds OS media-control metadata state (MPRIS2 / SMTC / NowPlaying) and drives
/// `emify_audio::mpris_linux` on Linux desktop both when open and when destroyed to tray.
pub struct MprisState {
    pub current: Mutex<MprisPlaybackState>,
}

impl MprisState {
    pub fn new() -> Self {
        Self {
            current: Mutex::new(MprisPlaybackState::default()),
        }
    }
}

#[cfg(all(desktop, target_os = "linux"))]
pub fn init_linux_mpris(app: &tauri::AppHandle) {
    let handle = app.clone();
    emify_audio::mpris_linux::init_global_mpris(Arc::new(move |cmd_val| {
        let raw_action = cmd_val
            .get("action")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if raw_action.is_empty() {
            return;
        }
        if raw_action == "raise" {
            crate::tray::show_or_recreate_main_window(&handle);
            return;
        }
        if raw_action == "quit" {
            crate::tray::request_explicit_quit(&handle);
            return;
        }
        let normalized = match raw_action.as_str() {
            "toggle" | "playpause" | "play_pause" => "toggle_play",
            "previous" => "prev",
            "seek"
                if cmd_val.get("offsetSec").is_some()
                    && cmd_val.get("positionSec").is_none() =>
            {
                "seek_offset"
            }
            other => other,
        };
        crate::tray::dispatch_media_command(&handle, normalized, &cmd_val);
    }));
}

#[cfg(not(all(desktop, target_os = "linux")))]
pub fn init_linux_mpris(_app: &tauri::AppHandle) {}

#[cfg(desktop)]
#[allow(clippy::too_many_arguments)]
pub fn push_tray_mpris_state(
    track_id: &str,
    title: &str,
    artist: &str,
    album: &str,
    cover_art_url: &str,
    duration_sec: f64,
    position_sec: f64,
    is_playing: bool,
    volume: f64,
    can_go_next: bool,
    can_go_previous: bool,
) {
    #[cfg(target_os = "linux")]
    {
        let update = emify_audio::mpris_linux::MprisStateUpdate {
            track_id: Some(track_id.to_string()),
            title: Some(title.to_string()),
            artist: Some(artist.to_string()),
            album: Some(album.to_string()),
            cover_art_url: if cover_art_url.is_empty() {
                None
            } else {
                Some(cover_art_url.to_string())
            },
            cover_art_file: None,
            duration_sec: Some(duration_sec),
            position_sec: Some(position_sec),
            is_playing: Some(is_playing),
            playback_status: Some(
                if track_id.is_empty() {
                    "Stopped"
                } else if is_playing {
                    "Playing"
                } else {
                    "Paused"
                }
                .to_string(),
            ),
            volume: Some(volume.clamp(0.0, 1.0)),
            can_go_next: Some(can_go_next),
            can_go_previous: Some(can_go_previous),
            can_play: Some(!track_id.is_empty()),
            can_pause: Some(!track_id.is_empty()),
            can_seek: Some(!track_id.is_empty()),
        };
        emify_audio::mpris_linux::update_global_mpris_state(update);
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (
            track_id,
            title,
            artist,
            album,
            cover_art_url,
            duration_sec,
            position_sec,
            is_playing,
            volume,
            can_go_next,
            can_go_previous,
        );
    }
}

#[tauri::command]
pub fn desktop_mpris_state(
    state: tauri::State<'_, MprisState>,
    payload: MprisPlaybackState,
) -> Result<(), String> {
    if let Ok(mut guard) = state.current.lock() {
        *guard = payload.clone();
    }
    #[cfg(all(desktop, target_os = "linux"))]
    {
        let has_track = payload
            .track_id
            .as_deref()
            .map(|s| !s.is_empty())
            .unwrap_or_else(|| payload.title.as_deref().is_some_and(|t| !t.is_empty()));
        let update = emify_audio::mpris_linux::MprisStateUpdate {
            track_id: payload.track_id,
            title: payload.title,
            artist: payload.artist,
            album: payload.album,
            cover_art_url: payload.cover_url,
            cover_art_file: None,
            duration_sec: Some(payload.duration_sec),
            position_sec: Some(payload.position_sec),
            is_playing: Some(payload.is_playing),
            playback_status: Some(
                if !has_track {
                    "Stopped"
                } else if payload.is_playing {
                    "Playing"
                } else {
                    "Paused"
                }
                .to_string(),
            ),
            volume: payload.volume,
            can_go_next: payload.can_go_next.or(Some(has_track)),
            can_go_previous: payload.can_go_previous.or(Some(has_track)),
            can_play: Some(has_track),
            can_pause: Some(has_track),
            can_seek: Some(has_track),
        };
        emify_audio::mpris_linux::update_global_mpris_state(update);
    }
    Ok(())
}
