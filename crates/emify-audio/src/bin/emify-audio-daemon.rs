use emify_audio::engine::{EngineEvent, NativeAudioEngine};
use emify_audio::rpc::{handle_rpc, RpcRequest};
use std::io::{self, BufRead, Write};
use std::sync::{Arc, Mutex};

fn main() {
    let stdout = Arc::new(Mutex::new(io::stdout()));
    let stdout_ev = Arc::clone(&stdout);

    let engine = NativeAudioEngine::new(Some(Arc::new(move |event: EngineEvent| {
        if let Ok(line) = serde_json::to_string(&event) {
            if let Ok(mut out) = stdout_ev.lock() {
                let _ = writeln!(out, "{line}");
                let _ = out.flush();
            }
        }
    })));

    #[cfg(target_os = "linux")]
    {
        let stdout_mpris = Arc::clone(&stdout);
        emify_audio::mpris_linux::init_global_mpris(Arc::new(move |cmd_data: serde_json::Value| {
            let notif = serde_json::json!({
                "event": "media_command",
                "data": cmd_data,
            });
            if let Ok(line) = serde_json::to_string(&notif) {
                if let Ok(mut out) = stdout_mpris.lock() {
                    let _ = writeln!(out, "{line}");
                    let _ = out.flush();
                }
            }
        }));
    }

    // Emit initial ready event
    if let Ok(ready) = serde_json::to_string(&EngineEvent::State(engine.get_state())) {
        if let Ok(mut out) = stdout.lock() {
            let _ = writeln!(out, "{ready}");
            let _ = out.flush();
        }
    }

    let stdin = io::stdin();
    for line_res in stdin.lock().lines() {
        let Ok(line) = line_res else {
            break;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        match serde_json::from_str::<RpcRequest>(trimmed) {
            Ok(req) => {
                let resp = handle_rpc(&engine, req);
                if let Ok(json) = serde_json::to_string(&resp) {
                    if let Ok(mut out) = stdout.lock() {
                        let _ = writeln!(out, "{json}");
                        let _ = out.flush();
                    }
                }
            }
            Err(err) => {
                let err_json = serde_json::json!({
                    "id": 0,
                    "ok": false,
                    "error": format!("malformed JSON-RPC request: {err}")
                });
                if let Ok(mut out) = stdout.lock() {
                    let _ = writeln!(out, "{err_json}");
                    let _ = out.flush();
                }
            }
        }
    }
}
