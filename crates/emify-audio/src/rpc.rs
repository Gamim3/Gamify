use crate::dsp::{EqConfig, KaraokeConfig, ReplayGainMode};
use crate::engine::{LoadTrackRequest, NativeAudioEngine, TransitionConfig};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcRequest {
    pub id: u64,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcResponse {
    pub id: u64,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl RpcResponse {
    pub fn success(id: u64, result: Value) -> Self {
        Self {
            id,
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn failure(id: u64, error: impl Into<String>) -> Self {
        Self {
            id,
            ok: false,
            result: None,
            error: Some(error.into()),
        }
    }
}

/// Dispatch a single JSON-RPC request against a `NativeAudioEngine`.
pub fn handle_rpc(engine: &NativeAudioEngine, req: RpcRequest) -> RpcResponse {
    let id = req.id;
    match req.method.as_str() {
        "ping" => RpcResponse::success(id, serde_json::json!({ "pong": true })),
        "get_state" => match serde_json::to_value(engine.get_state()) {
            Ok(v) => RpcResponse::success(id, v),
            Err(e) => RpcResponse::failure(id, e.to_string()),
        },
        "get_fft" => match serde_json::to_value(engine.get_fft_bins()) {
            Ok(v) => RpcResponse::success(id, v),
            Err(e) => RpcResponse::failure(id, e.to_string()),
        },
        "list_output_devices" => match serde_json::to_value(NativeAudioEngine::list_output_devices())
        {
            Ok(v) => RpcResponse::success(id, v),
            Err(e) => RpcResponse::failure(id, e.to_string()),
        },
        "load_and_play" => match serde_json::from_value::<LoadTrackRequest>(req.params) {
            Ok(payload) => {
                engine.load_and_play(payload);
                RpcResponse::success(id, Value::Null)
            }
            Err(e) => RpcResponse::failure(id, format!("invalid load_and_play params: {e}")),
        },
        "preload_next" => match serde_json::from_value::<LoadTrackRequest>(req.params) {
            Ok(payload) => {
                engine.preload_next(payload);
                RpcResponse::success(id, Value::Null)
            }
            Err(e) => RpcResponse::failure(id, format!("invalid preload_next params: {e}")),
        },
        "play" => {
            engine.play();
            RpcResponse::success(id, Value::Null)
        }
        "pause" => {
            engine.pause();
            RpcResponse::success(id, Value::Null)
        }
        "stop" => {
            engine.stop();
            RpcResponse::success(id, Value::Null)
        }
        "seek" => {
            let pos = req
                .params
                .get("positionSecs")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0);
            engine.seek(pos);
            RpcResponse::success(id, Value::Null)
        }
        "set_volume" => {
            let vol = req
                .params
                .get("volume")
                .and_then(|v| v.as_f64())
                .unwrap_or(1.0) as f32;
            engine.set_volume(vol);
            RpcResponse::success(id, Value::Null)
        }
        "set_muted" => {
            let muted = req
                .params
                .get("muted")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            engine.set_muted(muted);
            RpcResponse::success(id, Value::Null)
        }
        "set_playback_speed" => {
            let speed = req
                .params
                .get("speed")
                .and_then(|v| v.as_f64())
                .unwrap_or(1.0) as f32;
            engine.set_playback_speed(speed);
            RpcResponse::success(id, Value::Null)
        }
        "set_eq" => {
            let payload = match req.params.get("config") {
                Some(inner) if inner.is_object() => inner.clone(),
                _ => req.params,
            };
            match serde_json::from_value::<EqConfig>(payload) {
                Ok(cfg) => {
                    engine.set_eq(cfg);
                    RpcResponse::success(id, Value::Null)
                }
                Err(e) => RpcResponse::failure(id, format!("invalid set_eq params: {e}")),
            }
        }
        "set_replay_gain_mode" => {
            let mode_val = req
                .params
                .get("mode")
                .cloned()
                .unwrap_or(Value::String("off".into()));
            match serde_json::from_value::<ReplayGainMode>(mode_val) {
                Ok(mode) => {
                    engine.set_replay_gain_mode(mode);
                    RpcResponse::success(id, Value::Null)
                }
                Err(e) => RpcResponse::failure(id, format!("invalid replay gain mode: {e}")),
            }
        }
        "set_karaoke" => match serde_json::from_value::<KaraokeConfig>(req.params) {
            Ok(cfg) => {
                engine.set_karaoke(cfg);
                RpcResponse::success(id, Value::Null)
            }
            Err(e) => RpcResponse::failure(id, format!("invalid set_karaoke params: {e}")),
        },
        "set_transition" => match serde_json::from_value::<TransitionConfig>(req.params) {
            Ok(cfg) => {
                engine.set_transition(cfg);
                RpcResponse::success(id, Value::Null)
            }
            Err(e) => RpcResponse::failure(id, format!("invalid set_transition params: {e}")),
        },
        "set_bit_perfect" => {
            let enabled = req
                .params
                .get("enabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            engine.set_bit_perfect(enabled);
            RpcResponse::success(id, Value::Null)
        }
        "set_exclusive_mode" => {
            let enabled = req
                .params
                .get("enabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            engine.set_exclusive_mode(enabled);
            RpcResponse::success(id, Value::Null)
        }
        "set_output_device" => {
            let device_id = req
                .params
                .get("deviceId")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .filter(|s| !s.trim().is_empty());
            engine.set_output_device(device_id);
            RpcResponse::success(id, Value::Null)
        }
        other => RpcResponse::failure(id, format!("unknown method: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rpc_ping_and_state_roundtrip() {
        let engine = NativeAudioEngine::new_headless(None);
        let ping = handle_rpc(
            &engine,
            RpcRequest {
                id: 1,
                method: "ping".into(),
                params: Value::Null,
            },
        );
        assert!(ping.ok);

        let bp = handle_rpc(
            &engine,
            RpcRequest {
                id: 2,
                method: "set_bit_perfect".into(),
                params: serde_json::json!({ "enabled": true }),
            },
        );
        assert!(bp.ok);

        std::thread::sleep(std::time::Duration::from_millis(50));
        let st = handle_rpc(
            &engine,
            RpcRequest {
                id: 3,
                method: "get_state".into(),
                params: Value::Null,
            },
        );
        assert!(st.ok);
        assert_eq!(st.result.unwrap()["bitPerfect"], Value::Bool(true));
    }

    #[test]
    fn rpc_set_eq_accepts_parametric_crossfeed_balance_and_mono_payloads() {
        let engine = NativeAudioEngine::new_headless(None);

        // 1. Extended camelCase payload (matching Web Audio NativeAudioController)
        let camel = handle_rpc(
            &engine,
            RpcRequest {
                id: 10,
                method: "set_eq".into(),
                params: serde_json::json!({
                    "enabled": true,
                    "preampDb": -4.2,
                    "bands": [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                    "preset": "HD650 Harman",
                    "mode": "parametric",
                    "parametricBands": [
                        { "id": "b1", "enabled": true, "type": "lowshelf", "frequency": 105.0, "gainDb": 5.5, "q": 0.71 },
                        { "id": "b2", "enabled": true, "type": "peaking", "frequency": 3500.0, "gainDb": -1.6, "q": 2.5 },
                        { "id": "b3", "enabled": true, "type": "highshelf", "frequency": 10000.0, "gainDb": 2.2, "q": 0.71 }
                    ],
                    "crossfeed": 0.6,
                    "stereoBalance": -0.3,
                    "monoDownmix": false
                }),
            },
        );
        assert!(camel.ok, "camelCase set_eq failed: {:?}", camel.error);

        std::thread::sleep(std::time::Duration::from_millis(50));
        let st = handle_rpc(
            &engine,
            RpcRequest {
                id: 11,
                method: "get_state".into(),
                params: Value::Null,
            },
        );
        assert!(st.ok);
        let state_val = st.result.unwrap();
        assert_eq!(state_val["eqEnabled"], Value::Bool(true));
        assert_eq!(state_val["eqPreset"], Value::String("HD650 Harman".into()));
        let chain = state_val["signalChain"]
            .as_array()
            .expect("signalChain array");
        let labels: Vec<&str> = chain.iter().filter_map(|v| v.as_str()).collect();
        assert!(
            labels.iter().any(|l| l.contains("Parametric EQ")),
            "expected Parametric EQ in signalChain: {labels:?}"
        );
        assert!(
            labels.iter().any(|l| l.contains("Bauer Crossfeed")),
            "expected Bauer Crossfeed in signalChain: {labels:?}"
        );
        assert!(
            labels.iter().any(|l| l.contains("Balance")),
            "expected Balance in signalChain: {labels:?}"
        );

        // 2. Snake-case payload with mono_downmix enabled
        let snake = handle_rpc(
            &engine,
            RpcRequest {
                id: 12,
                method: "set_eq".into(),
                params: serde_json::json!({
                    "enabled": true,
                    "preamp_db": -1.5,
                    "preset": "MonoCheck",
                    "mode": "parametric",
                    "parametric_bands": [
                        { "id": "p1", "enabled": true, "type": "PK", "frequency": 1000.0, "gain_db": 3.0, "q": 1.4 }
                    ],
                    "crossfeed": 0.25,
                    "stereo_balance": 0.0,
                    "mono_downmix": true
                }),
            },
        );
        assert!(snake.ok, "snake_case set_eq failed: {:?}", snake.error);

        std::thread::sleep(std::time::Duration::from_millis(50));
        let st2 = handle_rpc(
            &engine,
            RpcRequest {
                id: 13,
                method: "get_state".into(),
                params: Value::Null,
            },
        );
        let labels2: Vec<String> = st2.result.unwrap()["signalChain"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str().map(String::from))
            .collect();
        assert!(
            labels2.iter().any(|l| l.contains("Mono Downmix")),
            "expected Mono Downmix in signalChain: {labels2:?}"
        );
    }
}
