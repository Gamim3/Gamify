//! Native Linux D-Bus MPRIS2 service (`org.mpris.MediaPlayer2.gamify`) running
//! directly inside `emify-audio-daemon` using `dbus = "0.9"`.
//!
//! Replaces the external `python3 mprisBridge.py` helper process (~33.4 MiB PSS)
//! with a single lightweight background D-Bus thread (~0.2 MiB).

use dbus::arg::{PropMap, RefArg, Variant};
use dbus::blocking::Connection;
use dbus::channel::{MatchingReceiver, Sender};
use dbus::message::MatchRule;
use dbus::{Message, MethodErr, Path};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::mpsc::{self, TryRecvError};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

pub const MPRIS_BUS_NAME: &str = "org.mpris.MediaPlayer2.gamify";
pub const MPRIS_OBJECT_PATH: &str = "/org/mpris/MediaPlayer2";
pub const MPRIS_IDENTITY: &str = "Gamify";
pub const MPRIS_DESKTOP_ENTRY: &str = "dev.emify.client";

const IFACE_INTROSPECTABLE: &str = "org.freedesktop.DBus.Introspectable";
const IFACE_PEER: &str = "org.freedesktop.DBus.Peer";
const IFACE_PROPERTIES: &str = "org.freedesktop.DBus.Properties";
const IFACE_MPRIS_ROOT: &str = "org.mpris.MediaPlayer2";
const IFACE_MPRIS_PLAYER: &str = "org.mpris.MediaPlayer2.Player";

const INTROSPECTION_XML: &str = r#"<!DOCTYPE node PUBLIC "-//freedesktop//DTD D-BUS Object Introspection 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd">
<node>
  <interface name="org.freedesktop.DBus.Introspectable">
    <method name="Introspect">
      <arg name="xml_data" type="s" direction="out"/>
    </method>
  </interface>
  <interface name="org.freedesktop.DBus.Peer">
    <method name="Ping"/>
  </interface>
  <interface name="org.freedesktop.DBus.Properties">
    <method name="Get">
      <arg name="interface_name" type="s" direction="in"/>
      <arg name="property_name" type="s" direction="in"/>
      <arg name="value" type="v" direction="out"/>
    </method>
    <method name="GetAll">
      <arg name="interface_name" type="s" direction="in"/>
      <arg name="properties" type="a{sv}" direction="out"/>
    </method>
    <method name="Set">
      <arg name="interface_name" type="s" direction="in"/>
      <arg name="property_name" type="s" direction="in"/>
      <arg name="value" type="v" direction="in"/>
    </method>
    <signal name="PropertiesChanged">
      <arg name="interface_name" type="s"/>
      <arg name="changed_properties" type="a{sv}"/>
      <arg name="invalidated_properties" type="as"/>
    </signal>
  </interface>
  <interface name="org.mpris.MediaPlayer2">
    <method name="Raise"/>
    <method name="Quit"/>
    <property name="CanQuit" type="b" access="read"/>
    <property name="CanRaise" type="b" access="read"/>
    <property name="HasTrackList" type="b" access="read"/>
    <property name="Identity" type="s" access="read"/>
    <property name="DesktopEntry" type="s" access="read"/>
    <property name="SupportedUriSchemes" type="as" access="read"/>
    <property name="SupportedMimeTypes" type="as" access="read"/>
  </interface>
  <interface name="org.mpris.MediaPlayer2.Player">
    <method name="Next"/>
    <method name="Previous"/>
    <method name="Pause"/>
    <method name="PlayPause"/>
    <method name="Stop"/>
    <method name="Play"/>
    <method name="Seek">
      <arg name="Offset" type="x" direction="in"/>
    </method>
    <method name="SetPosition">
      <arg name="TrackId" type="o" direction="in"/>
      <arg name="Position" type="x" direction="in"/>
    </method>
    <signal name="Seeked">
      <arg name="Position" type="x"/>
    </signal>
    <property name="PlaybackStatus" type="s" access="read"/>
    <property name="Rate" type="d" access="readwrite"/>
    <property name="Metadata" type="a{sv}" access="read"/>
    <property name="Volume" type="d" access="readwrite"/>
    <property name="Position" type="x" access="read"/>
    <property name="MinimumRate" type="d" access="read"/>
    <property name="MaximumRate" type="d" access="read"/>
    <property name="CanGoNext" type="b" access="read"/>
    <property name="CanGoPrevious" type="b" access="read"/>
    <property name="CanPlay" type="b" access="read"/>
    <property name="CanPause" type="b" access="read"/>
    <property name="CanSeek" type="b" access="read"/>
    <property name="CanControl" type="b" access="read"/>
  </interface>
</node>
"#;

/// Incoming MPRIS state update from JSON-RPC `set_mpris_state`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MprisStateUpdate {
    #[serde(default, alias = "track_id")]
    pub track_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub artist: Option<String>,
    #[serde(default)]
    pub album: Option<String>,
    #[serde(default, alias = "cover_art_url", alias = "artUrl", alias = "art_url")]
    pub cover_art_url: Option<String>,
    #[serde(default, alias = "cover_art_file")]
    pub cover_art_file: Option<String>,
    #[serde(
        default,
        alias = "durationSecs",
        alias = "duration_sec",
        alias = "duration_secs"
    )]
    pub duration_sec: Option<f64>,
    #[serde(
        default,
        alias = "positionSecs",
        alias = "position_sec",
        alias = "position_secs"
    )]
    pub position_sec: Option<f64>,
    #[serde(default, alias = "is_playing")]
    pub is_playing: Option<bool>,
    #[serde(default)]
    pub volume: Option<f64>,
    #[serde(default, alias = "playback_status")]
    pub playback_status: Option<String>,
    #[serde(default, alias = "can_go_next")]
    pub can_go_next: Option<bool>,
    #[serde(default, alias = "can_go_previous")]
    pub can_go_previous: Option<bool>,
    #[serde(default, alias = "can_play")]
    pub can_play: Option<bool>,
    #[serde(default, alias = "can_pause")]
    pub can_pause: Option<bool>,
    #[serde(default, alias = "can_seek")]
    pub can_seek: Option<bool>,
}

/// Pure, unit-testable representation of MPRIS2 `Metadata` values.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FormattedMprisMetadata {
    pub track_id_path: String,
    pub length_us: Option<i64>,
    pub title: Option<String>,
    pub artist: Option<Vec<String>>,
    pub album: Option<String>,
    pub art_url: Option<String>,
}

/// Sanitize a track ID into a valid D-Bus object path under `/dev/emify/client/track/`.
pub fn format_track_id_path(track_id: &str) -> String {
    let trimmed = track_id.trim();
    let safe: String = trimmed
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .take(48)
        .collect();
    let segment = if safe.is_empty() { "none" } else { &safe };
    format!("/dev/emify/client/track/{segment}")
}

/// Resolve the best `mpris:artUrl` from optional local file path or remote/file URL.
pub fn format_art_url(cover_art_file: Option<&str>, cover_art_url: Option<&str>) -> Option<String> {
    if let Some(file) = cover_art_file.map(str::trim).filter(|s| !s.is_empty()) {
        if file.starts_with("file://") {
            return Some(file.to_string());
        }
        return Some(format!("file://{file}"));
    }
    if let Some(url) = cover_art_url.map(str::trim).filter(|s| !s.is_empty()) {
        if url.starts_with("file://")
            || url.starts_with("http://")
            || url.starts_with("https://")
        {
            return Some(url.to_string());
        }
    }
    None
}

#[derive(Debug, Clone)]
struct MprisInternalState {
    track_id: String,
    title: String,
    artist: String,
    album: String,
    cover_art_url: String,
    cover_art_file: String,
    duration_sec: f64,
    position_sec: f64,
    last_pos_ts: Instant,
    is_playing: bool,
    playback_status_override: Option<String>,
    volume: f64,
    can_go_next: bool,
    can_go_previous: bool,
    can_play: bool,
    can_pause: bool,
    can_seek: bool,
}

impl Default for MprisInternalState {
    fn default() -> Self {
        Self {
            track_id: String::new(),
            title: String::new(),
            artist: String::new(),
            album: String::new(),
            cover_art_url: String::new(),
            cover_art_file: String::new(),
            duration_sec: 0.0,
            position_sec: 0.0,
            last_pos_ts: Instant::now(),
            is_playing: false,
            playback_status_override: None,
            volume: 1.0,
            can_go_next: true,
            can_go_previous: true,
            can_play: true,
            can_pause: true,
            can_seek: true,
        }
    }
}

impl MprisInternalState {
    fn playback_status(&self) -> &'static str {
        if let Some(ref raw) = self.playback_status_override {
            match raw.trim().to_ascii_lowercase().as_str() {
                "playing" => return "Playing",
                "paused" => return "Paused",
                "stopped" => return "Stopped",
                _ => {}
            }
        }
        if self.title.trim().is_empty() {
            "Stopped"
        } else if self.is_playing {
            "Playing"
        } else {
            "Paused"
        }
    }

    fn current_position_us(&self) -> i64 {
        let mut pos = if self.position_sec.is_finite() {
            self.position_sec
        } else {
            0.0
        };
        if self.is_playing {
            pos += self.last_pos_ts.elapsed().as_secs_f64().max(0.0);
        }
        if self.duration_sec.is_finite() && self.duration_sec > 0.0 {
            pos = pos.min(self.duration_sec);
        }
        (pos.max(0.0) * 1_000_000.0) as i64
    }

    fn formatted_metadata(&self) -> FormattedMprisMetadata {
        let track_id_path = format_track_id_path(&self.track_id);
        let length_us = if self.duration_sec.is_finite() && self.duration_sec > 0.0 {
            Some((self.duration_sec * 1_000_000.0) as i64)
        } else {
            None
        };
        let title = {
            let t = self.title.trim();
            if t.is_empty() {
                None
            } else {
                Some(t.to_string())
            }
        };
        let artist = {
            let a = self.artist.trim();
            if a.is_empty() {
                None
            } else {
                Some(vec![a.to_string()])
            }
        };
        let album = {
            let al = self.album.trim();
            if al.is_empty() {
                None
            } else {
                Some(al.to_string())
            }
        };
        let art_url = format_art_url(
            if self.cover_art_file.trim().is_empty() {
                None
            } else {
                Some(self.cover_art_file.as_str())
            },
            if self.cover_art_url.trim().is_empty() {
                None
            } else {
                Some(self.cover_art_url.as_str())
            },
        );
        FormattedMprisMetadata {
            track_id_path,
            length_us,
            title,
            artist,
            album,
            art_url,
        }
    }

    fn build_metadata_propmap(&self) -> PropMap {
        metadata_to_propmap(&self.formatted_metadata())
    }

    fn apply_update(&mut self, update: MprisStateUpdate) -> ApplyDiff {
        let prev_status = self.playback_status();
        let prev_meta = self.formatted_metadata();
        let prev_vol = self.volume;
        let prev_pos_us = self.current_position_us();
        let prev_can_next = self.can_go_next;
        let prev_can_prev = self.can_go_previous;
        let prev_can_play = self.can_play;
        let prev_can_pause = self.can_pause;
        let prev_can_seek = self.can_seek;

        if let Some(tid) = update.track_id {
            if tid != self.track_id {
                self.cover_art_file.clear();
            }
            self.track_id = tid;
        }
        if let Some(title) = update.title {
            self.title = title;
        }
        if let Some(artist) = update.artist {
            self.artist = artist;
        }
        if let Some(album) = update.album {
            self.album = album;
        }
        if let Some(art_url) = update.cover_art_url {
            self.cover_art_url = art_url;
        }
        if let Some(art_file) = update.cover_art_file {
            self.cover_art_file = art_file;
        }
        if let Some(dur) = update.duration_sec {
            if dur.is_finite() {
                self.duration_sec = dur.max(0.0);
            }
        }
        if let Some(pos) = update.position_sec {
            if pos.is_finite() {
                self.position_sec = pos.max(0.0);
            }
        }
        if let Some(playing) = update.is_playing {
            self.is_playing = playing;
        }
        if let Some(vol) = update.volume {
            if vol.is_finite() {
                self.volume = vol.clamp(0.0, 1.0);
            }
        }
        if let Some(status) = update.playback_status {
            self.playback_status_override = Some(status);
        }
        if let Some(v) = update.can_go_next {
            self.can_go_next = v;
        }
        if let Some(v) = update.can_go_previous {
            self.can_go_previous = v;
        }
        if let Some(v) = update.can_play {
            self.can_play = v;
        }
        if let Some(v) = update.can_pause {
            self.can_pause = v;
        }
        if let Some(v) = update.can_seek {
            self.can_seek = v;
        }
        self.last_pos_ts = Instant::now();

        let new_status = self.playback_status();
        let new_meta = self.formatted_metadata();
        let new_pos_us = self.current_position_us();

        let mut changed: PropMap = HashMap::new();
        if new_status != prev_status {
            changed.insert(
                "PlaybackStatus".to_string(),
                Variant(Box::new(new_status.to_string())),
            );
        }
        if new_meta != prev_meta {
            changed.insert(
                "Metadata".to_string(),
                Variant(Box::new(metadata_to_propmap(&new_meta))),
            );
        }
        if (self.volume - prev_vol).abs() > 1e-4 {
            changed.insert("Volume".to_string(), Variant(Box::new(self.volume)));
        }
        if self.can_go_next != prev_can_next {
            changed.insert("CanGoNext".to_string(), Variant(Box::new(self.can_go_next)));
        }
        if self.can_go_previous != prev_can_prev {
            changed.insert(
                "CanGoPrevious".to_string(),
                Variant(Box::new(self.can_go_previous)),
            );
        }
        if self.can_play != prev_can_play {
            changed.insert("CanPlay".to_string(), Variant(Box::new(self.can_play)));
        }
        if self.can_pause != prev_can_pause {
            changed.insert("CanPause".to_string(), Variant(Box::new(self.can_pause)));
        }
        if self.can_seek != prev_can_seek {
            changed.insert("CanSeek".to_string(), Variant(Box::new(self.can_seek)));
        }

        let seeked_us = if (new_pos_us - prev_pos_us).abs() > 1_500_000 {
            Some(new_pos_us)
        } else {
            None
        };

        ApplyDiff { changed, seeked_us }
    }
}

struct ApplyDiff {
    changed: PropMap,
    seeked_us: Option<i64>,
}

/// Convert `FormattedMprisMetadata` into a D-Bus `a{sv}` (`PropMap`).
pub fn metadata_to_propmap(meta: &FormattedMprisMetadata) -> PropMap {
    let mut map: PropMap = HashMap::new();
    let obj_path = Path::new(&meta.track_id_path)
        .unwrap_or_else(|_| Path::new("/dev/emify/client/track/none").expect("valid static path"))
        .into_static();
    map.insert("mpris:trackid".to_string(), Variant(Box::new(obj_path)));
    if let Some(len) = meta.length_us {
        map.insert("mpris:length".to_string(), Variant(Box::new(len)));
    }
    if let Some(ref title) = meta.title {
        map.insert("xesam:title".to_string(), Variant(Box::new(title.clone())));
    }
    if let Some(ref artist) = meta.artist {
        map.insert(
            "xesam:artist".to_string(),
            Variant(Box::new(artist.clone())),
        );
    }
    if let Some(ref album) = meta.album {
        map.insert("xesam:album".to_string(), Variant(Box::new(album.clone())));
    }
    if let Some(ref art_url) = meta.art_url {
        map.insert(
            "mpris:artUrl".to_string(),
            Variant(Box::new(art_url.clone())),
        );
    }
    map
}

/// Build `FormattedMprisMetadata` directly from an `MprisStateUpdate` (convenience helper for tests).
pub fn format_metadata_from_update(update: &MprisStateUpdate) -> FormattedMprisMetadata {
    let mut state = MprisInternalState::default();
    state.apply_update(update.clone());
    state.formatted_metadata()
}

fn get_root_property(prop: &str) -> Option<Variant<Box<dyn RefArg>>> {
    match prop {
        "CanQuit" => Some(Variant(Box::new(true))),
        "CanRaise" => Some(Variant(Box::new(true))),
        "HasTrackList" => Some(Variant(Box::new(false))),
        "Identity" => Some(Variant(Box::new(MPRIS_IDENTITY.to_string()))),
        "DesktopEntry" => Some(Variant(Box::new(MPRIS_DESKTOP_ENTRY.to_string()))),
        "SupportedUriSchemes" => Some(Variant(Box::new(vec![
            "http".to_string(),
            "https".to_string(),
            "file".to_string(),
        ]))),
        "SupportedMimeTypes" => Some(Variant(Box::new(vec![
            "audio/mpeg".to_string(),
            "audio/flac".to_string(),
            "audio/ogg".to_string(),
            "audio/opus".to_string(),
            "audio/mp4".to_string(),
        ]))),
        _ => None,
    }
}

fn get_all_root_properties() -> PropMap {
    let mut map: PropMap = HashMap::new();
    for key in [
        "CanQuit",
        "CanRaise",
        "HasTrackList",
        "Identity",
        "DesktopEntry",
        "SupportedUriSchemes",
        "SupportedMimeTypes",
    ] {
        if let Some(v) = get_root_property(key) {
            map.insert(key.to_string(), v);
        }
    }
    map
}

fn get_player_property(state: &MprisInternalState, prop: &str) -> Option<Variant<Box<dyn RefArg>>> {
    match prop {
        "PlaybackStatus" => Some(Variant(Box::new(state.playback_status().to_string()))),
        "Rate" | "MinimumRate" | "MaximumRate" => Some(Variant(Box::new(1.0_f64))),
        "Metadata" => Some(Variant(Box::new(state.build_metadata_propmap()))),
        "Volume" => Some(Variant(Box::new(state.volume))),
        "Position" => Some(Variant(Box::new(state.current_position_us()))),
        "CanGoNext" => Some(Variant(Box::new(state.can_go_next))),
        "CanGoPrevious" => Some(Variant(Box::new(state.can_go_previous))),
        "CanPlay" => Some(Variant(Box::new(state.can_play))),
        "CanPause" => Some(Variant(Box::new(state.can_pause))),
        "CanSeek" => Some(Variant(Box::new(state.can_seek))),
        "CanControl" => Some(Variant(Box::new(true))),
        _ => None,
    }
}

fn get_all_player_properties(state: &MprisInternalState) -> PropMap {
    let mut map: PropMap = HashMap::new();
    for key in [
        "PlaybackStatus",
        "Rate",
        "MinimumRate",
        "MaximumRate",
        "Metadata",
        "Volume",
        "Position",
        "CanGoNext",
        "CanGoPrevious",
        "CanPlay",
        "CanPause",
        "CanSeek",
        "CanControl",
    ] {
        if let Some(v) = get_player_property(state, key) {
            map.insert(key.to_string(), v);
        }
    }
    map
}

fn emit_properties_changed(conn: &Connection, iface: &str, changed: PropMap) {
    if changed.is_empty() {
        return;
    }
    if let Ok(sig) = Message::new_signal(MPRIS_OBJECT_PATH, IFACE_PROPERTIES, "PropertiesChanged") {
        let invalidated: Vec<String> = Vec::new();
        let msg = sig.append3(iface.to_string(), changed, invalidated);
        let _ = conn.send(msg);
    }
}

fn emit_seeked(conn: &Connection, pos_us: i64) {
    if let Ok(sig) = Message::new_signal(MPRIS_OBJECT_PATH, IFACE_MPRIS_PLAYER, "Seeked") {
        let msg = sig.append1(pos_us);
        let _ = conn.send(msg);
    }
}

fn handle_dbus_method_call(
    msg: Message,
    conn: &Connection,
    state_lock: &Arc<Mutex<MprisInternalState>>,
    on_command: &Arc<dyn Fn(serde_json::Value) + Send + Sync>,
) -> bool {
    let path = msg.path().map(|p| p.to_string()).unwrap_or_default();
    let iface = msg.interface().map(|i| i.to_string()).unwrap_or_default();
    let member = msg.member().map(|m| m.to_string()).unwrap_or_default();

    // Support Introspectable on parent paths too for standard D-Bus discovery
    if iface == IFACE_INTROSPECTABLE && member == "Introspect" {
        let xml = match path.as_str() {
            "/" => r#"<node><node name="org"/></node>"#,
            "/org" => r#"<node><node name="mpris"/></node>"#,
            "/org/mpris" => r#"<node><node name="MediaPlayer2"/></node>"#,
            MPRIS_OBJECT_PATH => INTROSPECTION_XML,
            _ => r#"<node/>"#,
        };
        let _ = conn.send(msg.method_return().append1(xml.to_string()));
        return true;
    }

    if iface == IFACE_PEER && member == "Ping" {
        let _ = conn.send(msg.method_return());
        return true;
    }

    if path != MPRIS_OBJECT_PATH {
        return false;
    }

    match iface.as_str() {
        IFACE_PROPERTIES => match member.as_str() {
            "Get" => {
                let reply = match msg.read2::<String, String>() {
                    Ok((target_iface, prop)) => {
                        let val = match target_iface.as_str() {
                            IFACE_MPRIS_ROOT => get_root_property(&prop),
                            IFACE_MPRIS_PLAYER => state_lock
                                .lock()
                                .ok()
                                .and_then(|st| get_player_property(&st, &prop)),
                            _ => None,
                        };
                        match val {
                            Some(v) => msg.method_return().append1(v),
                            None => MethodErr::no_property(&prop).to_message(&msg),
                        }
                    }
                    Err(e) => MethodErr::invalid_arg(&e).to_message(&msg),
                };
                let _ = conn.send(reply);
                true
            }
            "GetAll" => {
                let reply = match msg.read1::<String>() {
                    Ok(target_iface) => {
                        let props = match target_iface.as_str() {
                            IFACE_MPRIS_ROOT => get_all_root_properties(),
                            IFACE_MPRIS_PLAYER => state_lock
                                .lock()
                                .map(|st| get_all_player_properties(&st))
                                .unwrap_or_default(),
                            _ => HashMap::new(),
                        };
                        msg.method_return().append1(props)
                    }
                    Err(e) => MethodErr::invalid_arg(&e).to_message(&msg),
                };
                let _ = conn.send(reply);
                true
            }
            "Set" => {
                let reply = match msg.read3::<String, String, Variant<Box<dyn RefArg>>>() {
                    Ok((target_iface, prop, val)) => {
                        if target_iface == IFACE_MPRIS_PLAYER && prop == "Volume" {
                            if let Some(raw_vol) = val.0.as_f64() {
                                let vol = if raw_vol.is_finite() {
                                    raw_vol.clamp(0.0, 1.0)
                                } else {
                                    1.0
                                };
                                if let Ok(mut st) = state_lock.lock() {
                                    st.volume = vol;
                                }
                                on_command(serde_json::json!({
                                    "action": "set_volume",
                                    "volume": vol,
                                }));
                                let mut changed: PropMap = HashMap::new();
                                changed.insert("Volume".to_string(), Variant(Box::new(vol)));
                                emit_properties_changed(conn, IFACE_MPRIS_PLAYER, changed);
                                msg.method_return()
                            } else {
                                MethodErr::invalid_arg(&"Volume must be f64").to_message(&msg)
                            }
                        } else if target_iface == IFACE_MPRIS_PLAYER && prop == "Rate" {
                            msg.method_return()
                        } else {
                            MethodErr::no_property(&prop).to_message(&msg)
                        }
                    }
                    Err(e) => MethodErr::invalid_arg(&e).to_message(&msg),
                };
                let _ = conn.send(reply);
                true
            }
            _ => {
                let _ = conn.send(MethodErr::no_method(&member).to_message(&msg));
                true
            }
        },
        IFACE_MPRIS_ROOT => {
            match member.as_str() {
                "Raise" => {
                    on_command(serde_json::json!({ "action": "raise" }));
                    let _ = conn.send(msg.method_return());
                }
                "Quit" => {
                    on_command(serde_json::json!({ "action": "quit" }));
                    let _ = conn.send(msg.method_return());
                }
                _ => {
                    let _ = conn.send(MethodErr::no_method(&member).to_message(&msg));
                }
            }
            true
        }
        IFACE_MPRIS_PLAYER => {
            match member.as_str() {
                "Play" => {
                    on_command(serde_json::json!({ "action": "play" }));
                    let _ = conn.send(msg.method_return());
                }
                "Pause" => {
                    on_command(serde_json::json!({ "action": "pause" }));
                    let _ = conn.send(msg.method_return());
                }
                "PlayPause" => {
                    on_command(serde_json::json!({ "action": "toggle_play" }));
                    let _ = conn.send(msg.method_return());
                }
                "Stop" => {
                    on_command(serde_json::json!({ "action": "stop" }));
                    let _ = conn.send(msg.method_return());
                }
                "Next" => {
                    on_command(serde_json::json!({ "action": "next" }));
                    let _ = conn.send(msg.method_return());
                }
                "Previous" => {
                    on_command(serde_json::json!({ "action": "prev" }));
                    let _ = conn.send(msg.method_return());
                }
                "Seek" => {
                    let reply = match msg.read1::<i64>() {
                        Ok(offset_us) => {
                            let offset_sec = (offset_us as f64) / 1_000_000.0;
                            on_command(serde_json::json!({
                                "action": "seek_offset",
                                "offsetSec": offset_sec,
                            }));
                            msg.method_return()
                        }
                        Err(e) => MethodErr::invalid_arg(&e).to_message(&msg),
                    };
                    let _ = conn.send(reply);
                }
                "SetPosition" => {
                    let reply = match msg.read2::<Path, i64>() {
                        Ok((_track_id, pos_us)) => {
                            let position_sec = ((pos_us as f64) / 1_000_000.0).max(0.0);
                            on_command(serde_json::json!({
                                "action": "seek",
                                "positionSec": position_sec,
                            }));
                            msg.method_return()
                        }
                        Err(e) => MethodErr::invalid_arg(&e).to_message(&msg),
                    };
                    let _ = conn.send(reply);
                }
                _ => {
                    let _ = conn.send(MethodErr::no_method(&member).to_message(&msg));
                }
            }
            true
        }
        _ => false,
    }
}

enum MprisThreadMsg {
    SetState(MprisStateUpdate),
    Shutdown,
}

/// Handle to the background Linux D-Bus MPRIS2 thread.
pub struct MprisService {
    tx: Mutex<mpsc::Sender<MprisThreadMsg>>,
}

impl MprisService {
    /// Start the background D-Bus MPRIS2 service thread.
    ///
    /// If no D-Bus session bus is available (e.g. headless CI environments),
    /// this gracefully no-ops and never panics.
    pub fn start(on_command: Arc<dyn Fn(serde_json::Value) + Send + Sync>) -> Self {
        let (tx, rx) = mpsc::channel::<MprisThreadMsg>();
        let _ = thread::Builder::new()
            .name("emify-mpris-dbus".to_string())
            .spawn(move || {
                run_mpris_thread(rx, on_command);
            });
        Self { tx: Mutex::new(tx) }
    }

    /// Push a new playback/metadata state update to the MPRIS2 D-Bus service.
    pub fn set_state(&self, update: MprisStateUpdate) {
        if let Ok(tx) = self.tx.lock() {
            let _ = tx.send(MprisThreadMsg::SetState(update));
        }
    }

    /// Request graceful shutdown of the background D-Bus thread.
    pub fn shutdown(&self) {
        if let Ok(tx) = self.tx.lock() {
            let _ = tx.send(MprisThreadMsg::Shutdown);
        }
    }
}

impl Drop for MprisService {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn run_mpris_thread(
    rx: mpsc::Receiver<MprisThreadMsg>,
    on_command: Arc<dyn Fn(serde_json::Value) + Send + Sync>,
) {
    let conn = match Connection::new_session() {
        Ok(c) => c,
        Err(e) => {
            tracing::debug!("MPRIS2 D-Bus session bus unavailable (graceful no-op): {e}");
            return;
        }
    };

    if let Err(e) = conn.request_name(MPRIS_BUS_NAME, false, true, false) {
        tracing::warn!("MPRIS2 failed to acquire bus name {MPRIS_BUS_NAME}: {e}");
        return;
    }

    let state_lock = Arc::new(Mutex::new(MprisInternalState::default()));
    let state_cb = Arc::clone(&state_lock);
    let cmd_cb = Arc::clone(&on_command);

    conn.start_receive(
        MatchRule::new_method_call(),
        Box::new(move |msg, c| handle_dbus_method_call(msg, c, &state_cb, &cmd_cb)),
    );

    loop {
        if let Err(e) = conn.process(Duration::from_millis(40)) {
            tracing::debug!("MPRIS2 D-Bus connection closed: {e}");
            break;
        }

        let mut should_exit = false;
        loop {
            match rx.try_recv() {
                Ok(MprisThreadMsg::SetState(update)) => {
                    if let Ok(mut st) = state_lock.lock() {
                        let diff = st.apply_update(update);
                        drop(st);
                        if !diff.changed.is_empty() {
                            emit_properties_changed(&conn, IFACE_MPRIS_PLAYER, diff.changed);
                        }
                        if let Some(pos_us) = diff.seeked_us {
                            emit_seeked(&conn, pos_us);
                        }
                    }
                }
                Ok(MprisThreadMsg::Shutdown) | Err(TryRecvError::Disconnected) => {
                    should_exit = true;
                    break;
                }
                Err(TryRecvError::Empty) => break,
            }
        }
        if should_exit {
            break;
        }
    }

    let _ = conn.release_name(MPRIS_BUS_NAME);
}

static GLOBAL_MPRIS: OnceLock<MprisService> = OnceLock::new();

/// Initialize the process-wide MPRIS2 D-Bus service (called once by `emify-audio-daemon`).
pub fn init_global_mpris(on_command: Arc<dyn Fn(serde_json::Value) + Send + Sync>) {
    let _ = GLOBAL_MPRIS.get_or_init(|| MprisService::start(on_command));
}

/// Forward a state update to the process-wide MPRIS2 D-Bus service, if initialized.
pub fn update_global_mpris_state(update: MprisStateUpdate) {
    if let Some(svc) = GLOBAL_MPRIS.get() {
        svc.set_state(update);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deserializes_camel_and_snake_case_state_updates() {
        let camel: MprisStateUpdate = serde_json::from_value(serde_json::json!({
            "trackId": "trk-42/abc",
            "title": "Midnight City",
            "artist": "M83",
            "album": "Hurry Up, We're Dreaming",
            "coverArtUrl": "https://music.example.com/art/42.jpg",
            "coverArtFile": "/tmp/gamify-mpris/art-42.jpg",
            "durationSec": 243.5,
            "positionSec": 12.25,
            "isPlaying": true,
            "volume": 0.85
        }))
        .expect("camelCase MprisStateUpdate");

        assert_eq!(camel.track_id.as_deref(), Some("trk-42/abc"));
        assert_eq!(camel.title.as_deref(), Some("Midnight City"));
        assert_eq!(camel.artist.as_deref(), Some("M83"));
        assert_eq!(camel.album.as_deref(), Some("Hurry Up, We're Dreaming"));
        assert_eq!(camel.duration_sec, Some(243.5));
        assert_eq!(camel.position_sec, Some(12.25));
        assert_eq!(camel.is_playing, Some(true));
        assert_eq!(camel.volume, Some(0.85));

        let snake: MprisStateUpdate = serde_json::from_value(serde_json::json!({
            "track_id": "trk_99",
            "title": "Nightcall",
            "artist": "Kavinsky",
            "duration_secs": 258.0,
            "position_secs": 30.0,
            "is_playing": false,
            "cover_art_url": "https://music.example.com/art/99.png"
        }))
        .expect("snake_case MprisStateUpdate");

        assert_eq!(snake.track_id.as_deref(), Some("trk_99"));
        assert_eq!(snake.duration_sec, Some(258.0));
        assert_eq!(snake.position_sec, Some(30.0));
        assert_eq!(snake.is_playing, Some(false));
        assert_eq!(
            snake.cover_art_url.as_deref(),
            Some("https://music.example.com/art/99.png")
        );
    }

    #[test]
    fn formats_metadata_and_sanitizes_track_id_and_art_url() {
        let update = MprisStateUpdate {
            track_id: Some("navidrome:trk-123/456!".to_string()),
            title: Some("  Genesis  ".to_string()),
            artist: Some("Justice".to_string()),
            album: Some("Cross".to_string()),
            cover_art_url: Some("https://music.example.com/cover.jpg".to_string()),
            cover_art_file: Some("/var/cache/gamify-mpris/art-123.jpg".to_string()),
            duration_sec: Some(234.5),
            position_sec: Some(10.0),
            is_playing: Some(true),
            volume: Some(0.9),
            ..Default::default()
        };

        let meta = format_metadata_from_update(&update);
        assert_eq!(
            meta.track_id_path,
            "/dev/emify/client/track/navidrome_trk_123_456_"
        );
        assert_eq!(meta.length_us, Some(234_500_000));
        assert_eq!(meta.title.as_deref(), Some("Genesis"));
        assert_eq!(meta.artist, Some(vec!["Justice".to_string()]));
        assert_eq!(meta.album.as_deref(), Some("Cross"));
        // Prefers local cover_art_file with file:// prefix
        assert_eq!(
            meta.art_url.as_deref(),
            Some("file:///var/cache/gamify-mpris/art-123.jpg")
        );

        // Verify valid D-Bus PropMap construction
        let propmap = metadata_to_propmap(&meta);
        assert!(propmap.contains_key("mpris:trackid"));
        assert!(propmap.contains_key("mpris:length"));
        assert!(propmap.contains_key("xesam:title"));
        assert!(propmap.contains_key("xesam:artist"));
        assert!(propmap.contains_key("xesam:album"));
        assert!(propmap.contains_key("mpris:artUrl"));
    }

    #[test]
    fn art_url_fallback_and_empty_track_id_handling() {
        assert_eq!(format_track_id_path(""), "/dev/emify/client/track/none");
        assert_eq!(
            format_art_url(None, Some("https://cdn.example.com/a.webp")).as_deref(),
            Some("https://cdn.example.com/a.webp")
        );
        assert_eq!(
            format_art_url(Some("file:///tmp/already.png"), None).as_deref(),
            Some("file:///tmp/already.png")
        );
        assert_eq!(format_art_url(None, Some("data:image/png;base64,AAA")), None);
    }

    #[test]
    fn state_diff_tracks_playback_status_metadata_and_seeked() {
        let mut st = MprisInternalState::default();
        assert_eq!(st.playback_status(), "Stopped");

        let diff1 = st.apply_update(MprisStateUpdate {
            track_id: Some("t1".into()),
            title: Some("Song One".into()),
            artist: Some("Artist A".into()),
            duration_sec: Some(200.0),
            position_sec: Some(0.0),
            is_playing: Some(true),
            ..Default::default()
        });
        assert_eq!(st.playback_status(), "Playing");
        assert!(diff1.changed.contains_key("PlaybackStatus"));
        assert!(diff1.changed.contains_key("Metadata"));
        assert!(diff1.seeked_us.is_none());

        // Jump position by +45s -> emits Seeked
        let diff2 = st.apply_update(MprisStateUpdate {
            position_sec: Some(45.0),
            ..Default::default()
        });
        assert!(diff2.changed.is_empty());
        let seeked = diff2.seeked_us.expect("expected Seeked signal");
        assert!(
            (seeked - 45_000_000).abs() < 50_000,
            "unexpected seeked_us: {seeked}"
        );
    }

    #[test]
    fn mpris_service_start_and_set_state_never_panics() {
        let svc = MprisService::start(Arc::new(|_cmd| {}));
        svc.set_state(MprisStateUpdate {
            track_id: Some("smoke-1".into()),
            title: Some("Smoke Test".into()),
            is_playing: Some(true),
            ..Default::default()
        });
        svc.shutdown();
    }
}
