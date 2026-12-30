//! Pure-Rust headless tray playback controller for Tauri 2 Desktop.
//!
//! When the user closes the main window to the system tray, Tauri destroys the
//! `WebviewWindow` (terminating `WebKitWebProcess` and dropping tray RAM to ~30-45 MiB)
//! while `TrayAudioState` drives the in-process `NativeAudioEngine` (`emify-audio`),
//! SQLite `CatalogDb`, Myxer v3 transition plans, and native Linux MPRIS2.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

#[cfg(desktop)]
use emify_audio::dsp::{EqConfig, KaraokeConfig, MyxerNativePlan, ReplayGainMode, TrackReplayGain};
#[cfg(desktop)]
use emify_audio::engine::{
    CrossfadeToTrackRequest, EngineEvent, LoadTrackRequest, TransitionConfig,
};
#[cfg(desktop)]
use emify_protocol::TransitionMode;
#[cfg(desktop)]
use tauri::Manager;
#[cfg(desktop)]
use tokio::sync::oneshot;

/// Match `DualDeckAudioEngine.getPerceptualGain()` (`Math.pow(vol, 2.2)`) so closing to tray
/// produces 0.0 dB volume difference instead of a +7.2 dB jump at 50% slider.
pub fn to_perceptual_gain(ui_volume: f32) -> f32 {
    if !ui_volume.is_finite() || ui_volume <= 0.0 {
        return 0.0;
    }
    ui_volume.clamp(0.0, 1.0).powf(2.2)
}

pub fn from_perceptual_gain(linear_gain: f32) -> f32 {
    if !linear_gain.is_finite() || linear_gain <= 0.0 {
        return 0.0;
    }
    linear_gain.clamp(0.0, 1.0).powf(1.0 / 2.2)
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TrayTrack {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub album: String,
    #[serde(default)]
    pub stream_url: Option<String>,
    #[serde(default)]
    pub cover_art_url: Option<String>,
    #[serde(default)]
    pub suffix: Option<String>,
    #[serde(default)]
    pub duration_secs: f64,
    #[serde(default)]
    pub bpm: Option<f32>,
    #[serde(default)]
    pub genre: Option<String>,
    #[serde(default)]
    pub replay_gain_track_db: Option<f32>,
    #[serde(default)]
    pub replay_gain_album_db: Option<f32>,
    #[serde(default)]
    pub replay_gain_track_peak: Option<f32>,
    #[serde(default)]
    pub replay_gain_album_peak: Option<f32>,
    /// Preserves all extra frontend `Track` fields (palette, source, ratings, etc.)
    /// losslessly across tray destroy -> reopen.
    #[serde(flatten)]
    pub extra: HashMap<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TrayHandoffSnapshot {
    #[serde(default)]
    pub current_track: Option<TrayTrack>,
    #[serde(default)]
    pub queue: Vec<TrayTrack>,
    #[serde(default)]
    pub queue_index: isize,
    #[serde(default)]
    pub position_secs: f64,
    #[serde(default)]
    pub is_playing: bool,
    #[serde(default)]
    pub native_audio_already_active: bool,
    #[serde(default = "default_one")]
    pub volume: f32,
    #[serde(default)]
    pub muted: bool,
    #[serde(default = "default_one")]
    pub playback_speed: f32,
    #[serde(default)]
    pub eq_settings: Option<Value>,
    #[serde(default)]
    pub replay_gain_mode: Option<String>,
    #[serde(default)]
    pub karaoke_settings: Option<Value>,
    #[serde(default)]
    pub transition_mode: Option<String>,
    #[serde(default = "default_crossfade")]
    pub crossfade_secs: f32,
    #[serde(default)]
    pub myxer_preset: Option<String>,
    #[serde(default)]
    pub infinite_queue: bool,
    #[serde(default)]
    pub smart_queue_mode: Option<String>,
    #[serde(default)]
    pub repeat_mode: Option<String>,
    #[serde(default)]
    pub shuffle: bool,
    #[serde(default)]
    pub server_key: Option<String>,
}

fn default_one() -> f32 {
    1.0
}

fn default_crossfade() -> f32 {
    6.0
}

#[derive(Debug, Clone)]
struct TrayAudioInner {
    active: bool,
    queue: Vec<TrayTrack>,
    queue_index: isize,
    infinite_queue: bool,
    smart_queue_mode: String,
    repeat_mode: String,
    shuffle: bool,
    transition_mode: String,
    crossfade_secs: f32,
    myxer_preset: String,
    server_key: String,
    /// Authoritative UI slider volume (`0.0..=1.0`), NEVER linear gain.
    volume: f32,
    muted: bool,
    playback_speed: f32,
    is_playing: bool,
    position_secs: f64,
    last_handled_track_end_id: Option<String>,
    pending_skip_target_id: Option<String>,
}

impl Default for TrayAudioInner {
    fn default() -> Self {
        Self {
            active: false,
            queue: Vec::new(),
            queue_index: -1,
            infinite_queue: false,
            smart_queue_mode: "balanced".to_string(),
            repeat_mode: "off".to_string(),
            shuffle: false,
            transition_mode: "myxer".to_string(),
            crossfade_secs: 6.0,
            myxer_preset: "dynamic".to_string(),
            server_key: String::new(),
            volume: 1.0,
            muted: false,
            playback_speed: 1.0,
            is_playing: false,
            position_secs: 0.0,
            last_handled_track_end_id: None,
            pending_skip_target_id: None,
        }
    }
}

impl TrayAudioInner {
    fn current_track(&self) -> Option<&TrayTrack> {
        if self.queue_index >= 0 && (self.queue_index as usize) < self.queue.len() {
            self.queue.get(self.queue_index as usize)
        } else {
            None
        }
    }

    fn next_index(&self, step: isize, manual: bool) -> isize {
        let len = self.queue.len() as isize;
        if len == 0 {
            return -1;
        }
        if step > 0 {
            if !manual && self.repeat_mode == "one" {
                return if self.queue_index >= 0 && self.queue_index < len {
                    self.queue_index
                } else {
                    0
                };
            }
            if self.queue_index + 1 < len {
                return self.queue_index + 1;
            }
            if self.repeat_mode == "all" {
                return 0;
            }
            return -1;
        }
        if step < 0 {
            if self.queue_index - 1 >= 0 {
                return self.queue_index - 1;
            }
            if self.repeat_mode == "all" {
                return len - 1;
            }
            return 0;
        }
        self.queue_index
    }

    /// Advance state for a manual skip (`next` / `prev`). Returns the target track if playable.
    fn plan_manual_skip(&mut self, step: isize) -> Option<TrayTrack> {
        let target_idx = self.next_index(step, true);
        if target_idx < 0 || (target_idx as usize) >= self.queue.len() {
            return None;
        }
        let target = self.queue[target_idx as usize].clone();
        if target.stream_url.as_deref().unwrap_or("").is_empty() {
            return None;
        }
        self.queue_index = target_idx;
        self.position_secs = 0.0;
        self.is_playing = true;
        self.last_handled_track_end_id = None;
        self.pending_skip_target_id = Some(target.id.clone());
        Some(target)
    }

    /// Process a `TrackAdvanced` event without double-advancing when `to_track_id` matches
    /// the track we already advanced `queue_index` to during a manual skip.
    fn apply_track_advanced(&mut self, from_track_id: &str, to_track_id: &str) {
        self.last_handled_track_end_id = Some(from_track_id.to_string());
        let already_at_target = self
            .current_track()
            .is_some_and(|t| !to_track_id.is_empty() && t.id == to_track_id);
        if already_at_target {
            self.pending_skip_target_id = None;
        } else {
            let mut target_idx: isize = -1;
            if !to_track_id.is_empty() {
                let start = (self.queue_index + 1).max(0) as usize;
                for (i, t) in self.queue.iter().enumerate().skip(start) {
                    if t.id == to_track_id {
                        target_idx = i as isize;
                        break;
                    }
                }
                if target_idx < 0 {
                    if let Some(pos) = self.queue.iter().position(|t| t.id == to_track_id) {
                        target_idx = pos as isize;
                    }
                }
            }
            if target_idx < 0 {
                target_idx = self.next_index(1, false);
            }
            if target_idx >= 0 && (target_idx as usize) < self.queue.len() {
                self.queue_index = target_idx;
            }
            if self.pending_skip_target_id.as_deref() == Some(to_track_id) {
                self.pending_skip_target_id = None;
            }
        }
        self.position_secs = 0.0;
        self.is_playing = true;
    }
}

pub struct TrayAudioState {
    inner: Mutex<TrayAudioInner>,
    #[cfg(desktop)]
    pending_handoff: Mutex<Option<(String, oneshot::Sender<TrayHandoffSnapshot>)>>,
}

impl TrayAudioState {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(TrayAudioInner::default()),
            #[cfg(desktop)]
            pending_handoff: Mutex::new(None),
        }
    }

    pub fn is_active(&self) -> bool {
        self.inner.lock().map(|g| g.active).unwrap_or(false)
    }

    #[cfg(desktop)]
    pub fn begin_handoff(&self, req_id: String) -> oneshot::Receiver<TrayHandoffSnapshot> {
        let (tx, rx) = oneshot::channel();
        if let Ok(mut guard) = self.pending_handoff.lock() {
            *guard = Some((req_id, tx));
        }
        rx
    }

    #[cfg(desktop)]
    pub fn resolve_handoff(&self, req_id: &str, snapshot: TrayHandoffSnapshot) {
        if let Ok(mut guard) = self.pending_handoff.lock() {
            let matches = guard
                .as_ref()
                .map(|(id, _)| req_id.is_empty() || id == req_id)
                .unwrap_or(false);
            if matches {
                if let Some((_, tx)) = guard.take() {
                    let _ = tx.send(snapshot);
                }
            }
        }
    }

    #[cfg(desktop)]
    pub fn enter_tray_mode(&self, app: &tauri::AppHandle, snapshot: TrayHandoffSnapshot) {
        let mut queue = snapshot.queue;
        let mut idx = snapshot.queue_index;
        if let Some(cur) = snapshot.current_track {
            if !cur.id.is_empty() {
                let valid = idx >= 0
                    && (idx as usize) < queue.len()
                    && queue[idx as usize].id == cur.id;
                if !valid {
                    if let Some(found) = queue.iter().position(|t| t.id == cur.id) {
                        idx = found as isize;
                        queue[found] = cur;
                    } else {
                        queue.insert(0, cur);
                        idx = 0;
                    }
                } else {
                    queue[idx as usize] = cur;
                }
            }
        }

        let volume = if snapshot.volume.is_finite() {
            snapshot.volume.clamp(0.0, 1.0)
        } else {
            1.0
        };
        let muted = snapshot.muted || volume <= 0.0;
        let playback_speed = if snapshot.playback_speed.is_finite() {
            snapshot.playback_speed.clamp(0.5, 2.0)
        } else {
            1.0
        };
        let transition_mode = snapshot
            .transition_mode
            .unwrap_or_else(|| "myxer".to_string());
        let crossfade_secs = if snapshot.crossfade_secs.is_finite() {
            snapshot.crossfade_secs.clamp(0.0, 20.0)
        } else {
            6.0
        };
        let position_secs = if snapshot.position_secs.is_finite() && snapshot.position_secs >= 0.0 {
            snapshot.position_secs
        } else {
            0.0
        };

        let current_track = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            guard.active = true;
            guard.queue = queue;
            guard.queue_index = idx;
            guard.infinite_queue = snapshot.infinite_queue;
            guard.smart_queue_mode = snapshot
                .smart_queue_mode
                .unwrap_or_else(|| "balanced".to_string());
            guard.repeat_mode = match snapshot.repeat_mode.as_deref() {
                Some("one") => "one".to_string(),
                Some("all") => "all".to_string(),
                _ => "off".to_string(),
            };
            guard.shuffle = snapshot.shuffle;
            guard.transition_mode = transition_mode.clone();
            guard.crossfade_secs = crossfade_secs;
            guard.myxer_preset = snapshot
                .myxer_preset
                .unwrap_or_else(|| "dynamic".to_string());
            guard.server_key = snapshot.server_key.unwrap_or_default();
            guard.volume = volume;
            guard.muted = muted;
            guard.playback_speed = playback_speed;
            guard.is_playing = snapshot.is_playing;
            guard.position_secs = position_secs;
            guard.last_handled_track_end_id = None;
            guard.pending_skip_target_id = None;
            guard.current_track().cloned()
        };

        if let Some(audio_state) = app.try_state::<crate::native_audio::NativeAudioState>() {
            audio_state.engine.set_volume(to_perceptual_gain(volume));
            audio_state.engine.set_muted(muted);
            audio_state.engine.set_playback_speed(playback_speed);
            if let Some(rg_str) = snapshot.replay_gain_mode.as_deref() {
                let rg_mode = parse_replay_gain_mode(rg_str);
                audio_state.engine.set_replay_gain_mode(rg_mode);
            }
            audio_state.engine.set_transition(TransitionConfig {
                mode: to_native_transition_mode(&transition_mode),
                crossfade_secs,
            });
            if let Some(eq_val) = snapshot.eq_settings {
                if let Ok(eq_cfg) = serde_json::from_value::<EqConfig>(eq_val) {
                    audio_state.engine.set_eq(eq_cfg);
                }
            }
            if let Some(k_val) = snapshot.karaoke_settings {
                if let Ok(k_cfg) = serde_json::from_value::<KaraokeConfig>(k_val) {
                    audio_state.engine.set_karaoke(k_cfg);
                }
            }

            if let Some(track) = current_track {
                if track.stream_url.as_deref().is_some_and(|u| !u.is_empty())
                    && !snapshot.native_audio_already_active
                {
                    let req = build_load_request(&track, snapshot.is_playing, position_secs);
                    audio_state.engine.load_and_play(req);
                }
            }
        }

        self.maybe_extend_flow_queue(app);
        self.prepare_next_myxer_plan(app);
        self.push_mpris(app);
    }

    #[cfg(desktop)]
    pub fn handle_media_command(
        &self,
        app: &tauri::AppHandle,
        action: &str,
        extra: &Value,
    ) -> bool {
        if !self.is_active() {
            return false;
        }
        let Some(audio_state) = app.try_state::<crate::native_audio::NativeAudioState>() else {
            return false;
        };
        let cmd = action.trim().to_ascii_lowercase();
        match cmd.as_str() {
            "play" => {
                audio_state.engine.play();
                if let Ok(mut g) = self.inner.lock() {
                    g.is_playing = true;
                }
                self.push_mpris(app);
                true
            }
            "pause" => {
                audio_state.engine.pause();
                if let Ok(mut g) = self.inner.lock() {
                    g.is_playing = false;
                }
                self.push_mpris(app);
                true
            }
            "toggle_play" | "toggle" | "playpause" | "play_pause" => {
                let was_playing = self.inner.lock().map(|g| g.is_playing).unwrap_or(false);
                if was_playing {
                    audio_state.engine.pause();
                } else {
                    audio_state.engine.play();
                }
                if let Ok(mut g) = self.inner.lock() {
                    g.is_playing = !was_playing;
                }
                self.push_mpris(app);
                true
            }
            "stop" => {
                audio_state.engine.stop();
                if let Ok(mut g) = self.inner.lock() {
                    g.is_playing = false;
                    g.position_secs = 0.0;
                }
                self.push_mpris(app);
                true
            }
            "seek" => {
                let pos = extra
                    .get("positionSec")
                    .or_else(|| extra.get("positionSecs"))
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0)
                    .max(0.0);
                audio_state.engine.seek(pos);
                if let Ok(mut g) = self.inner.lock() {
                    g.position_secs = pos;
                }
                self.push_mpris(app);
                true
            }
            "seek_offset" => {
                let offset = extra
                    .get("offsetSec")
                    .or_else(|| extra.get("offsetSecs"))
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0);
                let cur = audio_state.engine.get_state().position_secs;
                let next_pos = (cur + offset).max(0.0);
                audio_state.engine.seek(next_pos);
                if let Ok(mut g) = self.inner.lock() {
                    g.position_secs = next_pos;
                }
                self.push_mpris(app);
                true
            }
            "set_volume" => {
                if let Some(vol) = extra.get("volume").and_then(|v| v.as_f64()) {
                    let ui_vol = (vol as f32).clamp(0.0, 1.0);
                    audio_state.engine.set_volume(to_perceptual_gain(ui_vol));
                    audio_state.engine.set_muted(ui_vol <= 0.0);
                    if let Ok(mut g) = self.inner.lock() {
                        g.volume = ui_vol;
                        g.muted = ui_vol <= 0.0;
                    }
                    self.push_mpris(app);
                }
                true
            }
            "next" | "prev" | "previous" => {
                let step = if cmd == "next" { 1 } else { -1 };
                let (target, eq_sweep) = {
                    let Ok(mut g) = self.inner.lock() else {
                        return true;
                    };
                    let eq_sweep =
                        g.transition_mode == "myxer" || g.transition_mode == "auto_mix";
                    (g.plan_manual_skip(step), eq_sweep)
                };
                if let Some(target_track) = target {
                    let req = build_load_request(&target_track, true, 0.0);
                    // Defer prepare_next_myxer_plan until TrackAdvanced fires so preload_next
                    // never races or overwrites the active 1.6s crossfade!
                    audio_state.engine.crossfade_to_track(CrossfadeToTrackRequest {
                        track: req,
                        crossfade_secs: 1.6,
                        eq_sweep,
                    });
                    self.push_mpris(app);
                }
                true
            }
            _ => false,
        }
    }

    #[cfg(desktop)]
    pub fn handle_engine_event(&self, app: &tauri::AppHandle, event: &EngineEvent) -> bool {
        if !self.is_active() {
            return false;
        }
        match event {
            EngineEvent::TrackAdvanced {
                from_track_id,
                to_track_id,
            } => {
                if let Ok(mut g) = self.inner.lock() {
                    g.apply_track_advanced(from_track_id, to_track_id);
                }
                self.push_mpris(app);
                self.maybe_extend_flow_queue(app);
                self.prepare_next_myxer_plan(app);
                true
            }
            EngineEvent::TrackEnded { track_id } => {
                let next_track = {
                    let Ok(mut g) = self.inner.lock() else {
                        return true;
                    };
                    if g.last_handled_track_end_id.as_deref() == Some(track_id.as_str()) {
                        return true;
                    }
                    g.last_handled_track_end_id = Some(track_id.clone());
                    let next_idx = g.next_index(1, false);
                    if next_idx >= 0 && (next_idx as usize) < g.queue.len() {
                        let t = g.queue[next_idx as usize].clone();
                        if t.stream_url.as_deref().is_some_and(|u| !u.is_empty()) {
                            g.queue_index = next_idx;
                            g.position_secs = 0.0;
                            g.is_playing = true;
                            Some(t)
                        } else {
                            g.is_playing = false;
                            None
                        }
                    } else {
                        g.is_playing = false;
                        None
                    }
                };
                if let Some(track) = next_track {
                    if let Some(audio_state) =
                        app.try_state::<crate::native_audio::NativeAudioState>()
                    {
                        audio_state
                            .engine
                            .load_and_play(build_load_request(&track, true, 0.0));
                    }
                    self.push_mpris(app);
                    self.maybe_extend_flow_queue(app);
                    self.prepare_next_myxer_plan(app);
                } else {
                    self.push_mpris(app);
                }
                true
            }
            _ => false,
        }
    }

    #[cfg(desktop)]
    pub fn consume_session_for_window(&self, app: &tauri::AppHandle) -> Value {
        let daemon_state = app
            .try_state::<crate::native_audio::NativeAudioState>()
            .map(|s| s.engine.get_state());

        let Ok(mut g) = self.inner.lock() else {
            return json!({ "active": false });
        };
        if !g.active {
            return json!({ "active": false });
        }

        let position_secs = daemon_state
            .as_ref()
            .map(|s| s.position_secs)
            .filter(|p| p.is_finite() && *p >= 0.0)
            .unwrap_or(g.position_secs);
        let is_playing = daemon_state
            .as_ref()
            .map(|s| s.is_playing)
            .unwrap_or(g.is_playing);
        let muted = daemon_state
            .as_ref()
            .map(|s| s.muted)
            .unwrap_or(g.muted);
        let current_track = g.current_track().cloned();
        // Always return UI slider volume (`0..1`), NEVER raw linear `daemon_state.volume` (`vol^2.2`)!
        let volume = g.volume.clamp(0.0, 1.0);

        let session = json!({
            "active": true,
            "queue": g.queue,
            "queueIndex": g.queue_index,
            "currentTrack": current_track,
            "positionSecs": position_secs,
            "isPlaying": is_playing,
            "volume": volume,
            "muted": muted,
            "infiniteQueue": g.infinite_queue,
            "smartQueueMode": g.smart_queue_mode,
            "repeatMode": g.repeat_mode,
            "shuffle": g.shuffle,
            "transitionMode": g.transition_mode,
            "crossfadeSecs": g.crossfade_secs,
            "myxerPreset": g.myxer_preset,
            "serverKey": g.server_key,
            "playbackSpeed": g.playback_speed,
        });

        // Mark inactive WITHOUT stopping NativeAudioEngine so audio continues with 0ms blip!
        g.active = false;
        g.queue.clear();
        g.queue_index = -1;
        g.last_handled_track_end_id = None;
        g.pending_skip_target_id = None;
        session
    }

    #[cfg(desktop)]
    fn push_mpris(&self, _app: &tauri::AppHandle) {
        let Ok(g) = self.inner.lock() else {
            return;
        };
        let track = g.current_track();
        let can_next = g.next_index(1, true) >= 0;
        let can_prev = !g.queue.is_empty();
        crate::mpris::push_tray_mpris_state(
            track.map(|t| t.id.as_str()).unwrap_or(""),
            track.map(|t| t.title.as_str()).unwrap_or(""),
            track.map(|t| t.artist.as_str()).unwrap_or(""),
            track.map(|t| t.album.as_str()).unwrap_or(""),
            track
                .and_then(|t| t.cover_art_url.as_deref())
                .unwrap_or(""),
            track.map(|t| t.duration_secs).unwrap_or(0.0),
            g.position_secs,
            g.is_playing && track.is_some(),
            g.volume as f64,
            can_next,
            can_prev,
        );
    }

    #[cfg(desktop)]
    fn prepare_next_myxer_plan(&self, app: &tauri::AppHandle) {
        let Some(audio_state) = app.try_state::<crate::native_audio::NativeAudioState>() else {
            return;
        };
        let (outgoing, incoming, server_key, transition_mode, crossfade_secs) = {
            let Ok(g) = self.inner.lock() else {
                return;
            };
            if !g.active {
                return;
            }
            let next_idx = g.next_index(1, false);
            let incoming = if next_idx >= 0 {
                g.queue.get(next_idx as usize).cloned()
            } else {
                None
            };
            (
                g.current_track().cloned(),
                incoming,
                g.server_key.clone(),
                g.transition_mode.clone(),
                g.crossfade_secs,
            )
        };
        let (Some(out_t), Some(in_t)) = (outgoing, incoming) else {
            return;
        };
        if in_t.stream_url.as_deref().unwrap_or("").is_empty() {
            return;
        }

        let mut cue_in_sec = 0.0_f64;
        if transition_mode == "myxer" || transition_mode == "auto_mix" {
            let same_album = !out_t.album.is_empty()
                && out_t.album == in_t.album
                && out_t.artist == in_t.artist;
            let (out_analysis, in_analysis) = lookup_myxer_pair(app, &server_key, &out_t.id, &in_t.id);
            let plan = build_rust_myxer_plan(
                &out_t,
                &in_t,
                out_analysis.as_ref(),
                in_analysis.as_ref(),
                same_album,
                crossfade_secs,
            );
            cue_in_sec = plan.cue_in_sec;
            audio_state.engine.set_myxer_plan(Some(plan));
        }

        let req = build_load_request(&in_t, false, cue_in_sec);
        audio_state.engine.preload_next(req);
    }

    #[cfg(desktop)]
    fn maybe_extend_flow_queue(&self, app: &tauri::AppHandle) {
        let (should_extend, server_key, seed_artist, seed_genre, existing_ids) = {
            let Ok(g) = self.inner.lock() else {
                return;
            };
            if !g.active || !g.infinite_queue || g.server_key.is_empty() {
                return;
            }
            let remaining = (g.queue.len() as isize) - 1 - g.queue_index;
            if remaining > 2 {
                return;
            }
            let seed = g.current_track();
            let ids: HashSet<String> = g.queue.iter().map(|t| t.id.clone()).collect();
            (
                true,
                g.server_key.clone(),
                seed.map(|t| t.artist.to_ascii_lowercase()).unwrap_or_default(),
                seed.and_then(|t| t.genre.clone())
                    .map(|s| s.to_ascii_lowercase())
                    .unwrap_or_default(),
                ids,
            )
        };
        if !should_extend {
            return;
        }
        let Some(cat_state) = app.try_state::<crate::catalog_commands::CatalogState>() else {
            return;
        };
        let db = cat_state.db();
        let corpus = match db.lock() {
            Ok(guard) => guard.export_flow_corpus(&server_key).unwrap_or_default(),
            Err(_) => return,
        };
        if corpus.is_empty() {
            return;
        }

        // Score candidates by genre affinity while avoiding immediate artist repetition.
        let mut candidates: Vec<(i32, TrayTrack)> = Vec::new();
        for rec in corpus {
            if existing_ids.contains(&rec.id) {
                continue;
            }
            let parsed_track = rec
                .raw_json
                .as_deref()
                .and_then(|raw| serde_json::from_str::<TrayTrack>(raw).ok());
            let Some(mut track) = parsed_track else {
                continue;
            };
            if track.stream_url.as_deref().unwrap_or("").is_empty() {
                continue;
            }
            if track.id.is_empty() {
                track.id = rec.id.clone();
            }
            if track.duration_secs <= 0.0 && rec.duration_secs > 0 {
                track.duration_secs = rec.duration_secs as f64;
            }
            if track.bpm.is_none() {
                track.bpm = rec.bpm.map(|b| b as f32);
            }
            let mut score = 10;
            if !seed_genre.is_empty()
                && rec
                    .genre
                    .as_deref()
                    .map(|g| g.to_ascii_lowercase() == seed_genre)
                    .unwrap_or(false)
            {
                score += 40;
            }
            if !seed_artist.is_empty() && rec.artist.to_ascii_lowercase() == seed_artist {
                score -= 25;
            }
            if rec.starred {
                score += 12;
            }
            candidates.push((score, track));
        }
        candidates.sort_by(|a, b| b.0.cmp(&a.0));
        let batch: Vec<TrayTrack> = candidates.into_iter().take(12).map(|(_, t)| t).collect();
        if !batch.is_empty() {
            if let Ok(mut g) = self.inner.lock() {
                g.queue.extend(batch);
            }
        }
    }
}

#[cfg(desktop)]
fn lookup_myxer_pair(
    app: &tauri::AppHandle,
    server_key: &str,
    out_id: &str,
    in_id: &str,
) -> (Option<Value>, Option<Value>) {
    if server_key.is_empty() {
        return (None, None);
    }
    let Some(cat_state) = app.try_state::<crate::catalog_commands::CatalogState>() else {
        return (None, None);
    };
    let db = cat_state.db();
    let Ok(guard) = db.lock() else {
        return (None, None);
    };
    let parse = |raw: Option<String>| -> Option<Value> {
        raw.and_then(|s| serde_json::from_str::<Value>(&s).ok())
    };
    let out_a = parse(guard.get_myxer_analysis(server_key, out_id).ok().flatten());
    let in_a = parse(guard.get_myxer_analysis(server_key, in_id).ok().flatten());
    (out_a, in_a)
}

#[cfg(desktop)]
fn build_rust_myxer_plan(
    outgoing: &TrayTrack,
    incoming: &TrayTrack,
    out_analysis: Option<&Value>,
    in_analysis: Option<&Value>,
    same_album: bool,
    base_crossfade_secs: f32,
) -> MyxerNativePlan {
    if same_album {
        return MyxerNativePlan {
            move_kind: "gapless_album".to_string(),
            mix_out_sec: Some(outgoing.duration_secs.max(0.0)),
            cue_in_sec: 0.0,
            crossfade_secs: 0.0,
            vocal_duck_db: 0.0,
            echo_delay_sec: 0.0,
            echo_feedback: 0.0,
            ..Default::default()
        };
    }

    let dur = base_crossfade_secs.clamp(3.0, 12.0);
    let out_dur = outgoing.duration_secs.max(0.0);
    let mix_out_sec = out_analysis
        .and_then(|v| v.get("outroPhraseStartSec").and_then(|x| x.as_f64()))
        .filter(|s| s.is_finite() && *s > 10.0 && *s < out_dur)
        .unwrap_or_else(|| (out_dur - dur as f64).max(0.0));
    let cue_in_sec = in_analysis
        .and_then(|v| v.get("introOnsetSec").and_then(|x| x.as_f64()))
        .filter(|s| s.is_finite() && *s >= 0.0 && *s < incoming.duration_secs * 0.25)
        .unwrap_or(0.0);

    MyxerNativePlan {
        move_kind: "harmonic_blend".to_string(),
        mix_out_sec: Some(mix_out_sec),
        cue_in_sec,
        crossfade_secs: dur,
        vocal_duck_db: -3.5,
        echo_delay_sec: 0.32,
        echo_feedback: 0.34,
        ..Default::default()
    }
}

#[cfg(desktop)]
fn build_load_request(
    track: &TrayTrack,
    autoplay: bool,
    start_position_secs: f64,
) -> LoadTrackRequest {
    let replay_gain = if track.replay_gain_track_db.is_some()
        || track.replay_gain_album_db.is_some()
        || track.replay_gain_track_peak.is_some()
        || track.replay_gain_album_peak.is_some()
    {
        Some(TrackReplayGain {
            track_db: track.replay_gain_track_db,
            album_db: track.replay_gain_album_db,
            track_peak: track.replay_gain_track_peak,
            album_peak: track.replay_gain_album_peak,
            ..Default::default()
        })
    } else {
        None
    };
    LoadTrackRequest {
        track_id: track.id.clone(),
        uri: track.stream_url.clone().unwrap_or_default(),
        suffix: track.suffix.clone(),
        duration_secs: if track.duration_secs > 0.0 {
            Some(track.duration_secs)
        } else {
            None
        },
        start_position_secs: if start_position_secs.is_finite() && start_position_secs > 0.0 {
            Some(start_position_secs)
        } else {
            None
        },
        bpm: track.bpm.filter(|b| b.is_finite() && *b > 0.0),
        replay_gain,
        autoplay,
    }
}

#[cfg(desktop)]
fn to_native_transition_mode(mode: &str) -> TransitionMode {
    match mode {
        "myxer" | "auto_mix" => TransitionMode::AutoMix,
        "crossfade" | "smart_crossfade" | "sweet_fade" => TransitionMode::SmartCrossfade,
        "off" => TransitionMode::Off,
        _ => TransitionMode::Gapless,
    }
}

#[cfg(desktop)]
fn parse_replay_gain_mode(mode: &str) -> ReplayGainMode {
    match mode {
        "track" => ReplayGainMode::Track,
        "album" => ReplayGainMode::Album,
        _ => ReplayGainMode::Off,
    }
}

#[tauri::command]
pub fn desktop_tray_handoff_response(
    state: tauri::State<'_, TrayAudioState>,
    request_id: Option<String>,
    snapshot: TrayHandoffSnapshot,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        state.resolve_handoff(request_id.as_deref().unwrap_or(""), snapshot);
    }
    #[cfg(not(desktop))]
    {
        let _ = (state, request_id, snapshot);
    }
    Ok(())
}

#[tauri::command]
pub fn desktop_consume_tray_session(
    app: tauri::AppHandle,
    state: tauri::State<'_, TrayAudioState>,
) -> Value {
    #[cfg(desktop)]
    {
        state.consume_session_for_window(&app)
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, state);
        json!({ "active": false })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_track(id: &str) -> TrayTrack {
        TrayTrack {
            id: id.to_string(),
            title: format!("Title {id}"),
            artist: "Artist".to_string(),
            album: "Album".to_string(),
            stream_url: Some(format!("http://127.0.0.1/{id}.flac")),
            duration_secs: 200.0,
            ..Default::default()
        }
    }

    #[test]
    fn perceptual_gain_matches_webaudio_gamma_2_2_without_compounding() {
        let g = to_perceptual_gain(0.5);
        assert!((g - 0.5_f32.powf(2.2)).abs() < 1e-5, "got {g}");
        let back = from_perceptual_gain(g);
        assert!((back - 0.5).abs() < 1e-5, "round-trip got {back}");
        assert_eq!(to_perceptual_gain(0.0), 0.0);
        assert_eq!(to_perceptual_gain(1.0), 1.0);
    }

    #[test]
    fn manual_skip_and_track_advanced_never_double_skip_even_with_duplicates() {
        let mut inner = TrayAudioInner {
            active: true,
            queue: vec![
                make_track("t0"),
                make_track("t1"),
                make_track("t2"),
                make_track("t1"), // duplicate later in queue
            ],
            queue_index: 0,
            is_playing: true,
            ..Default::default()
        };

        let target = inner.plan_manual_skip(1).expect("should skip to t1");
        assert_eq!(target.id, "t1");
        assert_eq!(inner.queue_index, 1);

        // When engine finishes 1.6s crossfade and fires TrackAdvanced { t0 -> t1 },
        // queue_index MUST stay at 1 (not jump to duplicate at index 3 or advance to 2).
        inner.apply_track_advanced("t0", "t1");
        assert_eq!(inner.queue_index, 1);
        assert_eq!(inner.current_track().unwrap().id, "t1");
        assert!(inner.pending_skip_target_id.is_none());

        // Subsequent natural track advance t1 -> t2 advances cleanly to index 2.
        inner.apply_track_advanced("t1", "t2");
        assert_eq!(inner.queue_index, 2);
        assert_eq!(inner.current_track().unwrap().id, "t2");
    }
}
