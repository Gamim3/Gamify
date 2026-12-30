use serde::{Deserialize, Serialize};
use std::sync::Mutex;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(any(target_os = "android", target_os = "ios"), allow(dead_code))]
pub struct DiscordPresencePayload {
    pub client_id: String,
    pub title: String,
    pub artist: String,
    pub album: Option<String>,
    pub cover_url: Option<String>,
    pub is_playing: bool,
    pub position_sec: f64,
    pub duration_sec: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordRpcStatus {
    pub supported: bool,
    pub connected: bool,
    pub client_id: Option<String>,
    pub error: Option<String>,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod desktop {
    use super::{DiscordPresencePayload, DiscordRpcStatus};
    use serde_json::json;
    use std::io::{Read, Write};
    use std::sync::{Mutex, OnceLock};
    use std::time::{SystemTime, UNIX_EPOCH};

    #[cfg(unix)]
    use std::os::unix::net::UnixStream;
    #[cfg(windows)]
    use std::fs::{File, OpenOptions};

    #[cfg(unix)]
    type IpcStream = UnixStream;
    #[cfg(windows)]
    type IpcStream = File;

    struct RpcState {
        stream: Option<IpcStream>,
        client_id: Option<String>,
        nonce: u64,
        last_error: Option<String>,
    }

    impl RpcState {
        fn new() -> Self {
            Self {
                stream: None,
                client_id: None,
                nonce: 0,
                last_error: None,
            }
        }
    }

    fn global_state() -> &'static Mutex<RpcState> {
        static STATE: OnceLock<Mutex<RpcState>> = OnceLock::new();
        STATE.get_or_init(|| Mutex::new(RpcState::new()))
    }

    #[cfg(unix)]
    fn open_ipc_socket() -> Result<IpcStream, String> {
        let mut dirs: Vec<String> = Vec::new();
        for key in ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"] {
            if let Ok(val) = std::env::var(key) {
                if !val.trim().is_empty() {
                    dirs.push(val.trim_end_matches('/').to_string());
                }
            }
        }
        dirs.push("/tmp".to_string());

        let subpaths = [
            "",
            "/app/com.discordapp.Discord",
            "/snap.discord",
            "/snap.discord-canary",
        ];

        for dir in &dirs {
            for sub in &subpaths {
                for i in 0..10 {
                    let path = format!("{dir}{sub}/discord-ipc-{i}");
                    if let Ok(stream) = UnixStream::connect(&path) {
                        let _ = stream.set_read_timeout(Some(std::time::Duration::from_millis(400)));
                        let _ = stream.set_write_timeout(Some(std::time::Duration::from_millis(400)));
                        return Ok(stream);
                    }
                }
            }
        }
        Err("Discord desktop client is not running".to_string())
    }

    #[cfg(windows)]
    fn open_ipc_socket() -> Result<IpcStream, String> {
        for i in 0..10 {
            let path = format!(r"\\.\pipe\discord-ipc-{i}");
            if let Ok(file) = OpenOptions::new().read(true).write(true).open(&path) {
                return Ok(file);
            }
        }
        Err("Discord desktop client is not running".to_string())
    }

    fn send_frame(stream: &mut IpcStream, opcode: u32, payload: &serde_json::Value) -> Result<(), String> {
        let body = serde_json::to_vec(payload).map_err(|e| e.to_string())?;
        let mut header = [0u8; 8];
        header[0..4].copy_from_slice(&opcode.to_le_bytes());
        header[4..8].copy_from_slice(&(body.len() as u32).to_le_bytes());
        stream.write_all(&header).map_err(|e| e.to_string())?;
        stream.write_all(&body).map_err(|e| e.to_string())?;
        let _ = stream.flush();

        // Drain the immediate response frame (non-fatal on timeout)
        let mut resp_hdr = [0u8; 8];
        if stream.read_exact(&mut resp_hdr).is_ok() {
            let len = u32::from_le_bytes([resp_hdr[4], resp_hdr[5], resp_hdr[6], resp_hdr[7]]) as usize;
            if len > 0 && len < 65_536 {
                let mut buf = vec![0u8; len];
                let _ = stream.read_exact(&mut buf);
            }
        }
        Ok(())
    }

    fn ensure_connected(state: &mut RpcState, client_id: &str) -> Result<(), String> {
        if state.stream.is_some() && state.client_id.as_deref() == Some(client_id) {
            return Ok(());
        }
        state.stream = None;
        let mut stream = open_ipc_socket()?;
        send_frame(
            &mut stream,
            0, // HANDSHAKE
            &json!({
                "v": 1,
                "client_id": client_id,
            }),
        )?;
        state.stream = Some(stream);
        state.client_id = Some(client_id.to_string());
        state.last_error = None;
        Ok(())
    }

    fn unix_now_secs() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0)
    }

    pub fn update(payload: DiscordPresencePayload) -> Result<String, String> {
        let client_id = payload.client_id.trim();
        if client_id.is_empty() {
            return Err("Missing Discord Application ID".to_string());
        }

        let mut state = global_state().lock().map_err(|_| "RPC lock poisoned".to_string())?;
        if let Err(e) = ensure_connected(&mut state, client_id) {
            state.last_error = Some(e.clone());
            return Err(e);
        }

        state.nonce = state.nonce.wrapping_add(1);
        let nonce = format!("gamify-{}", state.nonce);
        let pid = std::process::id();

        let mut activity = serde_json::Map::new();
        // Activity type 2 = "Listening to ..."
        activity.insert("type".to_string(), json!(2));
        // status_display_type 1 = show state/artist in member list
        activity.insert("status_display_type".to_string(), json!(1));
        activity.insert("details".to_string(), json!(payload.title));
        activity.insert("state".to_string(), json!(payload.artist));

        if payload.is_playing && payload.duration_sec > 0.0 {
            let now = unix_now_secs();
            let pos = payload.position_sec.max(0.0).floor() as i64;
            let dur = payload.duration_sec.max(1.0).ceil() as i64;
            let start = (now - pos).max(0);
            let end = start + dur;
            activity.insert(
                "timestamps".to_string(),
                json!({ "start": start, "end": end }),
            );
        }

        let mut assets = serde_json::Map::new();
        if let Some(cover) = payload
            .cover_url
            .as_deref()
            .map(str::trim)
            .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
        {
            assets.insert("large_image".to_string(), json!(cover));
        }
        if let Some(album) = payload
            .album
            .as_deref()
            .map(str::trim)
            .filter(|a| !a.is_empty())
        {
            assets.insert("large_text".to_string(), json!(album));
        }
        if !assets.is_empty() {
            activity.insert("assets".to_string(), serde_json::Value::Object(assets));
        }

        let frame = json!({
            "cmd": "SET_ACTIVITY",
            "args": {
                "pid": pid,
                "activity": activity,
            },
            "nonce": nonce,
        });

        let send_res = if let Some(ref mut stream) = state.stream {
            send_frame(stream, 1, &frame)
        } else {
            Err("Not connected".to_string())
        };

        if let Err(err) = send_res {
            state.stream = None;
            state.last_error = Some(err.clone());
            return Err(err);
        }

        state.last_error = None;
        Ok("updated".to_string())
    }

    pub fn clear() -> Result<(), String> {
        let mut state = global_state().lock().map_err(|_| "RPC lock poisoned".to_string())?;
        state.nonce = state.nonce.wrapping_add(1);
        let nonce = format!("gamify-clear-{}", state.nonce);
        let pid = std::process::id();

        if let Some(ref mut stream) = state.stream {
            let frame = json!({
                "cmd": "SET_ACTIVITY",
                "args": {
                    "pid": pid,
                    "activity": serde_json::Value::Null,
                },
                "nonce": nonce,
            });
            if send_frame(stream, 1, &frame).is_err() {
                state.stream = None;
            }
        }
        Ok(())
    }

    pub fn status() -> DiscordRpcStatus {
        let Ok(state) = global_state().lock() else {
            return DiscordRpcStatus {
                supported: true,
                connected: false,
                client_id: None,
                error: Some("Lock error".to_string()),
            };
        };
        DiscordRpcStatus {
            supported: true,
            connected: state.stream.is_some(),
            client_id: state.client_id.clone(),
            error: state.last_error.clone(),
        }
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
mod desktop {
    use super::{DiscordPresencePayload, DiscordRpcStatus};

    pub fn update(_payload: DiscordPresencePayload) -> Result<String, String> {
        Err("Discord desktop IPC is not available on mobile".to_string())
    }

    pub fn clear() -> Result<(), String> {
        Ok(())
    }

    pub fn status() -> DiscordRpcStatus {
        DiscordRpcStatus {
            supported: false,
            connected: false,
            client_id: None,
            error: None,
        }
    }
}

// Keep unused import lint quiet on mobile targets
#[allow(dead_code)]
fn _keep_mutex(_: Option<Mutex<()>>) {}

#[tauri::command]
pub fn discord_rpc_update(payload: DiscordPresencePayload) -> Result<String, String> {
    desktop::update(payload)
}

#[tauri::command]
pub fn discord_rpc_clear() -> Result<(), String> {
    desktop::clear()
}

#[tauri::command]
pub fn discord_rpc_status() -> DiscordRpcStatus {
    desktop::status()
}
