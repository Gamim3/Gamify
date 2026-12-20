use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::Utc;
use emify_core::NavidromeCredentials;
use emify_protocol::{
    CastAction, CastTargetStatus, ConnectDevice, PlaybackSnapshot, RealtimeMessage,
    RemoteCommandKind,
};
use tokio::sync::{mpsc, watch, RwLock};
use tracing::warn;
use uuid::Uuid;

use crate::cast::CastManager;

#[derive(Debug, Clone)]
pub enum OutboundFrame {
    Text(String),
    Close,
}

#[derive(Clone)]
pub struct OutboundTx {
    tx: mpsc::Sender<OutboundFrame>,
    drops: Arc<AtomicUsize>,
    shutdown: watch::Sender<bool>,
}

impl OutboundTx {
    pub fn new(capacity: usize) -> (Self, mpsc::Receiver<OutboundFrame>, watch::Receiver<bool>) {
        let (tx, rx) = mpsc::channel(capacity);
        let (shutdown, shutdown_rx) = watch::channel(false);
        (
            Self {
                tx,
                drops: Arc::new(AtomicUsize::new(0)),
                shutdown,
            },
            rx,
            shutdown_rx,
        )
    }

    pub fn subscribe_shutdown(&self) -> watch::Receiver<bool> {
        self.shutdown.subscribe()
    }

    pub fn shutdown_sender(&self) -> watch::Sender<bool> {
        self.shutdown.clone()
    }

    pub fn send_msg(&self, msg: &RealtimeMessage) -> bool {
        let Ok(text) = serde_json::to_string(msg) else {
            return false;
        };
        self.send_text(text)
    }

    fn send_text(&self, text: String) -> bool {
        match self.tx.try_send(OutboundFrame::Text(text)) {
            Ok(()) => {
                self.drops.store(0, Ordering::Relaxed);
                true
            }
            Err(mpsc::error::TrySendError::Full(_)) => {
                let prev = self.drops.fetch_add(1, Ordering::Relaxed);
                if prev + 1 >= 5 {
                    let _ = self.shutdown.send(true);
                    return false;
                }
                true
            }
            Err(mpsc::error::TrySendError::Closed(_)) => false,
        }
    }

    pub fn close(&self) {
        if self.tx.try_send(OutboundFrame::Close).is_err() {
            let _ = self.shutdown.send(true);
        }
    }

    pub fn is_closed(&self) -> bool {
        self.tx.is_closed() || *self.shutdown.borrow()
    }
}

struct DeviceSlot {
    conn_id: Uuid,
    device: ConnectDevice,
    outbound: OutboundTx,
    last_heartbeat: Instant,
}

#[derive(Default)]
struct UserConnectState {
    devices: HashMap<String, DeviceSlot>,
    active_device_id: Option<String>,
    playback: Option<PlaybackSnapshot>,
}

impl UserConnectState {
    fn sync_active_flags(&mut self) {
        let active = self.active_device_id.as_deref();
        for (id, slot) in &mut self.devices {
            slot.device.is_active = active == Some(id.as_str());
        }
    }

    fn device_list(&self) -> Vec<ConnectDevice> {
        let mut list: Vec<ConnectDevice> = self.devices.values().map(|s| s.device.clone()).collect();
        list.sort_by(|a, b| a.device_id.cmp(&b.device_id));
        list
    }

    fn broadcast(&self, msg: &RealtimeMessage, exclude_device_id: Option<&str>) {
        for (id, slot) in &self.devices {
            if exclude_device_id == Some(id.as_str()) {
                continue;
            }
            slot.outbound.send_msg(msg);
        }
    }
}

#[derive(Clone, Default)]
pub struct ConnectHub {
    inner: Arc<RwLock<HashMap<String, UserConnectState>>>,
}

impl ConnectHub {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn register_device(
        &self,
        username: &str,
        mut device: ConnectDevice,
        conn_id: Uuid,
        outbound: OutboundTx,
    ) {
        let user_key = username.to_lowercase();
        device.owner_user = Some(username.to_string());
        device.last_seen = Utc::now().timestamp_millis();

        let (replaced_outbound, device_list_msg, playback_msg, all_targets) = {
            let mut guard = self.inner.write().await;
            let state = guard.entry(user_key).or_default();

            let replaced_outbound = state.devices.get(&device.device_id).and_then(|old| {
                if old.conn_id != conn_id {
                    Some(old.outbound.clone())
                } else {
                    None
                }
            });

            if state.active_device_id.is_none()
                || state.active_device_id.as_deref() == Some(&device.device_id)
            {
                state.active_device_id = Some(device.device_id.clone());
            }

            let device_id = device.device_id.clone();
            state.devices.insert(
                device_id,
                DeviceSlot {
                    conn_id,
                    device,
                    outbound,
                    last_heartbeat: Instant::now(),
                },
            );
            state.sync_active_flags();

            let list = RealtimeMessage::DeviceList {
                devices: state.device_list(),
            };
            let playback = state.playback.clone().map(RealtimeMessage::from);
            let targets: Vec<OutboundTx> = state
                .devices
                .values()
                .map(|s| s.outbound.clone())
                .collect();

            (replaced_outbound, list, playback, targets)
        };

        if let Some(old_out) = replaced_outbound {
            let _ = old_out.send_msg(&RealtimeMessage::Error {
                code: "session_replaced".to_string(),
                message: "Replaced by a newer connection with the same deviceId".to_string(),
            });
            old_out.close();
        }

        for target in &all_targets {
            target.send_msg(&device_list_msg);
        }
        if let Some(pb) = playback_msg {
            for target in &all_targets {
                target.send_msg(&pb);
            }
        }
    }

    pub async fn unregister_device(&self, username: &str, device_id: &str, conn_id: Uuid) {
        let user_key = username.to_lowercase();
        let maybe_broadcast = {
            let mut guard = self.inner.write().await;
            let Some(state) = guard.get_mut(&user_key) else {
                return;
            };
            let should_remove = state
                .devices
                .get(device_id)
                .is_some_and(|slot| slot.conn_id == conn_id);
            if !should_remove {
                return;
            }
            state.devices.remove(device_id);
            if state.active_device_id.as_deref() == Some(device_id) {
                state.active_device_id = state.devices.keys().next().cloned();
            }
            state.sync_active_flags();

            if state.devices.is_empty() && state.playback.is_none() {
                guard.remove(&user_key);
                None
            } else {
                let msg = RealtimeMessage::DeviceList {
                    devices: state.device_list(),
                };
                let targets: Vec<OutboundTx> = state
                    .devices
                    .values()
                    .map(|s| s.outbound.clone())
                    .collect();
                Some((msg, targets))
            }
        };

        if let Some((msg, targets)) = maybe_broadcast {
            for target in &targets {
                target.send_msg(&msg);
            }
        }
    }

    pub async fn touch_heartbeat(&self, username: &str, device_id: &str, conn_id: Uuid) {
        let user_key = username.to_lowercase();
        let mut guard = self.inner.write().await;
        if let Some(state) = guard.get_mut(&user_key) {
            if let Some(slot) = state.devices.get_mut(device_id) {
                if slot.conn_id == conn_id {
                    slot.last_heartbeat = Instant::now();
                    slot.device.last_seen = Utc::now().timestamp_millis();
                }
            }
        }
    }

    pub async fn update_device_announce(
        &self,
        username: &str,
        sender_device_id: &str,
        announced: ConnectDevice,
    ) {
        let user_key = username.to_lowercase();
        let mut guard = self.inner.write().await;
        let Some(state) = guard.get_mut(&user_key) else {
            return;
        };
        if let Some(slot) = state.devices.get_mut(sender_device_id) {
            slot.device.name = announced.name;
            slot.device.platform = announced.platform;
            slot.device.volume = announced.volume;
            slot.device.capabilities = announced.capabilities;
            slot.device.last_seen = Utc::now().timestamp_millis();
            slot.last_heartbeat = Instant::now();
            if announced.is_active {
                state.active_device_id = Some(sender_device_id.to_string());
            }
        }
        state.sync_active_flags();
        let list_msg = RealtimeMessage::DeviceList {
            devices: state.device_list(),
        };
        state.broadcast(&list_msg, None);
    }

    pub async fn handle_playback_state(
        &self,
        username: &str,
        sender_device_id: &str,
        msg: RealtimeMessage,
    ) {
        let RealtimeMessage::PlaybackState {
            active_device_id,
            track_id,
            title,
            artist,
            album,
            duration_sec,
            position_ms,
            is_playing,
            volume,
            shuffle,
            repeat_mode,
            queue_track_ids,
            ..
        } = msg
        else {
            return;
        };

        let user_key = username.to_lowercase();
        let mut guard = self.inner.write().await;
        let Some(state) = guard.get_mut(&user_key) else {
            return;
        };

        let now_ms = Utc::now().timestamp_millis();
        if let Some(slot) = state.devices.get_mut(sender_device_id) {
            slot.device.volume = volume;
            slot.device.last_seen = now_ms;
            slot.last_heartbeat = Instant::now();
        }

        let mut active_changed = false;
        if state.devices.contains_key(&active_device_id) || state.active_device_id.is_none() {
            if state.active_device_id.as_deref() != Some(active_device_id.as_str()) {
                state.active_device_id = Some(active_device_id.clone());
                active_changed = true;
            }
        }
        state.sync_active_flags();

        let effective_active = state
            .active_device_id
            .clone()
            .unwrap_or(active_device_id);

        let snapshot = PlaybackSnapshot {
            source_device_id: sender_device_id.to_string(),
            active_device_id: effective_active,
            track_id,
            title,
            artist,
            album,
            duration_sec,
            position_ms,
            is_playing,
            volume,
            shuffle,
            repeat_mode,
            queue_track_ids,
            server_ts_ms: now_ms,
        };
        state.playback = Some(snapshot.clone());

        let outbound: RealtimeMessage = snapshot.into();
        state.broadcast(&outbound, Some(sender_device_id));

        if active_changed {
            let list_msg = RealtimeMessage::DeviceList {
                devices: state.device_list(),
            };
            state.broadcast(&list_msg, None);
        }
    }

    pub async fn handle_remote_command(
        &self,
        username: &str,
        sender_device_id: &str,
        msg: RealtimeMessage,
        creds: &NavidromeCredentials,
        cast: &CastManager,
    ) {
        let RealtimeMessage::RemoteCommand {
            ref target_device_id,
            command,
            position_ms,
            volume,
            ref track_id,
        } = msg
        else {
            return;
        };

        let user_key = username.to_lowercase();
        let (target_slot, sender_slot) = {
            let guard = self.inner.read().await;
            let Some(state) = guard.get(&user_key) else {
                return;
            };
            let target = state
                .devices
                .get(target_device_id)
                .map(|s| s.outbound.clone());
            let sender = state
                .devices
                .get(sender_device_id)
                .map(|s| s.outbound.clone());
            (target, sender)
        };

        if let Some(out) = target_slot {
            out.send_msg(&msg);
            return;
        }

        if let Some(status) = cast.target_status(target_device_id).await {
            let cast_action = cast_action_for_remote_command(command, status);
            if let Err(e) = cast
                .control(
                    target_device_id,
                    cast_action,
                    track_id.clone(),
                    position_ms,
                    volume,
                    creds,
                    None,
                )
                .await
            {
                if let Some(out) = sender_slot {
                    out.send_msg(&RealtimeMessage::Error {
                        code: "cast_error".to_string(),
                        message: e,
                    });
                }
            }
            return;
        }

        if let Some(out) = sender_slot {
            out.send_msg(&RealtimeMessage::Error {
                code: "device_not_found".to_string(),
                message: format!("Target device '{target_device_id}' is not connected"),
            });
        }
    }

    pub async fn handle_playback_transfer(
        &self,
        username: &str,
        sender_device_id: &str,
        msg: RealtimeMessage,
        creds: &NavidromeCredentials,
        cast: &CastManager,
    ) {
        let RealtimeMessage::PlaybackTransfer {
            from_device_id,
            target_device_id,
            track_id,
            position_ms,
            is_playing,
            queue_track_ids,
        } = msg
        else {
            return;
        };

        let is_cast_target = cast.has_target(&target_device_id).await;
        let user_key = username.to_lowercase();

        let (ws_target_exists, sender_slot) = {
            let guard = self.inner.read().await;
            let Some(state) = guard.get(&user_key) else {
                return;
            };
            (
                state.devices.contains_key(&target_device_id),
                state
                    .devices
                    .get(sender_device_id)
                    .map(|s| s.outbound.clone()),
            )
        };

        if !ws_target_exists && !is_cast_target {
            if let Some(out) = sender_slot {
                out.send_msg(&RealtimeMessage::Error {
                    code: "device_not_found".to_string(),
                    message: format!("Transfer target '{target_device_id}' was not found"),
                });
            }
            return;
        }

        // Execute Cast Load before mutating ConnectHub state so failures do not corrupt active_device_id
        if !ws_target_exists && is_cast_target {
            if let Some(ref tid) = track_id {
                if let Err(e) = cast
                    .control(
                        &target_device_id,
                        CastAction::Load,
                        Some(tid.clone()),
                        Some(position_ms),
                        None,
                        creds,
                        None,
                    )
                    .await
                {
                    warn!("Cast playback transfer failed: {e}");
                    if let Some(out) = sender_slot {
                        out.send_msg(&RealtimeMessage::Error {
                            code: "cast_error".to_string(),
                            message: e,
                        });
                    }
                    return;
                }
            }
        }

        let ready = {
            let mut guard = self.inner.write().await;
            let Some(state) = guard.get_mut(&user_key) else {
                return;
            };

            state.active_device_id = Some(target_device_id.clone());
            state.sync_active_flags();

            let now_ms = Utc::now().timestamp_millis();
            let prev = state.playback.clone();
            let same_track = prev
                .as_ref()
                .and_then(|p| p.track_id.as_ref())
                .is_some_and(|prev_id| track_id.as_ref() == Some(prev_id));

            let snapshot = PlaybackSnapshot {
                source_device_id: sender_device_id.to_string(),
                active_device_id: target_device_id.clone(),
                track_id: track_id.clone(),
                title: if same_track {
                    prev.as_ref().and_then(|p| p.title.clone())
                } else {
                    None
                },
                artist: if same_track {
                    prev.as_ref().and_then(|p| p.artist.clone())
                } else {
                    None
                },
                album: if same_track {
                    prev.as_ref().and_then(|p| p.album.clone())
                } else {
                    None
                },
                duration_sec: if same_track {
                    prev.as_ref().and_then(|p| p.duration_sec)
                } else {
                    None
                },
                position_ms,
                is_playing,
                volume: prev.as_ref().map(|p| p.volume).unwrap_or(100),
                shuffle: prev.as_ref().map(|p| p.shuffle).unwrap_or(false),
                repeat_mode: prev.as_ref().map(|p| p.repeat_mode).unwrap_or_default(),
                queue_track_ids: queue_track_ids.clone(),
                server_ts_ms: now_ms,
            };
            state.playback = Some(snapshot.clone());

            let from_slot = if from_device_id != target_device_id {
                state
                    .devices
                    .get(&from_device_id)
                    .map(|s| s.outbound.clone())
            } else {
                None
            };
            let target_slot = state
                .devices
                .get(&target_device_id)
                .map(|s| s.outbound.clone());
            let all_slots: Vec<OutboundTx> = state
                .devices
                .values()
                .map(|s| s.outbound.clone())
                .collect();

            let list_msg = RealtimeMessage::DeviceList {
                devices: state.device_list(),
            };
            let playback_msg: RealtimeMessage = snapshot.into();
            let transfer_msg = RealtimeMessage::PlaybackTransfer {
                from_device_id: from_device_id.clone(),
                target_device_id: target_device_id.clone(),
                track_id,
                position_ms,
                is_playing,
                queue_track_ids,
            };

            (
                from_slot,
                target_slot,
                all_slots,
                list_msg,
                playback_msg,
                transfer_msg,
            )
        };

        let (from_slot, target_slot, all_slots, list_msg, playback_msg, transfer_msg) = ready;
        if let Some(out) = from_slot {
            out.send_msg(&RealtimeMessage::RemoteCommand {
                target_device_id: from_device_id.clone(),
                command: RemoteCommandKind::Pause,
                position_ms: None,
                volume: None,
                track_id: None,
            });
        } else if from_device_id != target_device_id && cast.has_target(&from_device_id).await {
            if let Err(e) = cast
                .control(&from_device_id, CastAction::Stop, None, None, None, creds, None)
                .await
            {
                warn!("Failed stopping previous Cast device '{from_device_id}': {e}");
            }
        }

        if let Some(out) = target_slot {
            out.send_msg(&transfer_msg);
        }
        for out in &all_slots {
            out.send_msg(&list_msg);
            out.send_msg(&playback_msg);
        }
    }

    pub async fn prune_stale_devices(&self, stale_after: Duration) {
        let mut broadcasts: Vec<(RealtimeMessage, Vec<OutboundTx>)> = Vec::new();

        {
            let mut guard = self.inner.write().await;
            let mut empty_users = Vec::new();

            for (user, state) in guard.iter_mut() {
                let before = state.devices.len();
                state.devices.retain(|_, slot| {
                    !slot.outbound.is_closed() && slot.last_heartbeat.elapsed() <= stale_after
                });
                if state.devices.len() != before {
                    if let Some(active) = &state.active_device_id {
                        if !state.devices.contains_key(active) {
                            state.active_device_id = state.devices.keys().next().cloned();
                        }
                    }
                    state.sync_active_flags();
                    if state.devices.is_empty() && state.playback.is_none() {
                        empty_users.push(user.clone());
                    } else if !state.devices.is_empty() {
                        let list_msg = RealtimeMessage::DeviceList {
                            devices: state.device_list(),
                        };
                        let targets = state
                            .devices
                            .values()
                            .map(|s| s.outbound.clone())
                            .collect();
                        broadcasts.push((list_msg, targets));
                    }
                }
            }

            for u in empty_users {
                guard.remove(&u);
            }
        }

        for (msg, targets) in broadcasts {
            for target in &targets {
                target.send_msg(&msg);
            }
        }
    }
}

fn cast_action_for_remote_command(
    command: RemoteCommandKind,
    current_status: CastTargetStatus,
) -> CastAction {
    match command {
        RemoteCommandKind::Play => CastAction::Play,
        RemoteCommandKind::Pause => CastAction::Pause,
        RemoteCommandKind::Toggle => {
            if current_status == CastTargetStatus::Playing {
                CastAction::Pause
            } else {
                CastAction::Play
            }
        }
        RemoteCommandKind::Seek => CastAction::Seek,
        RemoteCommandKind::SetVolume => CastAction::SetVolume,
        RemoteCommandKind::PlayTrack => CastAction::Load,
        RemoteCommandKind::Next | RemoteCommandKind::Prev => CastAction::Play,
    }
}

pub fn spawn_connect_pruner(hub: ConnectHub) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(15));
        loop {
            ticker.tick().await;
            hub.prune_stale_devices(Duration::from_secs(90)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outbound_tx_triggers_shutdown_on_5_full_drops() {
        let (tx, _rx, mut shutdown_rx) = OutboundTx::new(64);
        let msg = RealtimeMessage::Ping { client_ts_ms: 1 };
        for _ in 0..64 {
            assert!(tx.send_msg(&msg));
        }
        for _ in 0..4 {
            assert!(tx.send_msg(&msg));
            assert!(!tx.is_closed());
            assert!(!*shutdown_rx.borrow_and_update());
        }
        assert!(!tx.send_msg(&msg));
        assert!(tx.is_closed());
        assert!(*shutdown_rx.borrow_and_update());
    }

    #[test]
    fn toggle_maps_playing_to_pause_and_paused_to_play() {
        assert_eq!(
            cast_action_for_remote_command(RemoteCommandKind::Toggle, CastTargetStatus::Playing),
            CastAction::Pause
        );
        assert_eq!(
            cast_action_for_remote_command(RemoteCommandKind::Toggle, CastTargetStatus::Paused),
            CastAction::Play
        );
        assert_eq!(
            cast_action_for_remote_command(RemoteCommandKind::Toggle, CastTargetStatus::Available),
            CastAction::Play
        );
    }
}
