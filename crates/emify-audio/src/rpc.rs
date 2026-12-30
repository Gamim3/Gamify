use crate::dsp::{EqConfig, KaraokeConfig, MyxerNativePlan, ReplayGainMode};
use crate::engine::{
    CrossfadeToTrackRequest, LoadTrackRequest, NativeAudioEngine, TransitionConfig,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
use emify_core::catalog::{
    CatalogDb, CatalogQueryRequest, CatalogTrackRecord, PlayHistoryEntry, SmartRuleNode,
};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::sync::{Mutex, OnceLock};

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn shared_catalog_db() -> &'static Mutex<CatalogDb> {
    static CATALOG_DB: OnceLock<Mutex<CatalogDb>> = OnceLock::new();
    CATALOG_DB.get_or_init(|| {
        let db = std::env::var("EMIFY_CATALOG_DB_PATH")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .and_then(|p| CatalogDb::open(std::path::Path::new(&p)).ok())
            .unwrap_or_else(|| {
                CatalogDb::open_in_memory().expect("failed to initialize in-memory CatalogDb")
            });
        Mutex::new(db)
    })
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogServerKeyParams {
    #[serde(alias = "server_key")]
    server_key: String,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogUpsertParams {
    #[serde(alias = "server_key")]
    server_key: String,
    #[serde(default)]
    tracks: Vec<CatalogTrackRecord>,
    #[serde(default, alias = "replace_all")]
    replace_all: Option<bool>,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogQueryPageParams {
    #[serde(alias = "server_key")]
    server_key: String,
    #[serde(default)]
    request: Option<CatalogQueryRequest>,
    #[serde(default)]
    query: String,
    #[serde(default, alias = "starred_only")]
    starred_only: bool,
    #[serde(default, alias = "lossless_only")]
    lossless_only: bool,
    #[serde(default)]
    genre: Option<String>,
    #[serde(default)]
    codec: Option<String>,
    #[serde(default, alias = "min_rating")]
    min_rating: i64,
    #[serde(default)]
    sort: Option<String>,
    #[serde(default, alias = "sort_field")]
    sort_field: Option<String>,
    #[serde(default, alias = "sort_direction")]
    sort_direction: Option<String>,
    #[serde(default)]
    offset: usize,
    #[serde(default)]
    limit: usize,
    #[serde(default, alias = "now_ms")]
    now_ms: Option<i64>,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogPagedSearchParams {
    #[serde(alias = "server_key")]
    server_key: String,
    #[serde(default)]
    query: String,
    #[serde(default)]
    sort: Option<String>,
    #[serde(default)]
    offset: usize,
    #[serde(default)]
    limit: usize,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogAlbumTracksParams {
    #[serde(alias = "server_key")]
    server_key: String,
    #[serde(default, alias = "album_id")]
    album_id: Option<String>,
    #[serde(default, alias = "album_name", alias = "album")]
    album_name: Option<String>,
    #[serde(default, alias = "artist_name", alias = "artist")]
    artist_name: Option<String>,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogArtistTracksParams {
    #[serde(alias = "server_key")]
    server_key: String,
    #[serde(alias = "artist_name", alias = "artist")]
    artist_name: String,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogTracksByIdsParams {
    #[serde(alias = "server_key")]
    server_key: String,
    #[serde(default)]
    ids: Vec<String>,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogWorkingSetParams {
    #[serde(alias = "server_key")]
    server_key: String,
    #[serde(default)]
    limit: usize,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogSearchAllParams {
    #[serde(alias = "server_key")]
    server_key: String,
    #[serde(default)]
    query: String,
    #[serde(default)]
    limit: usize,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogEvalSmartPlaylistParams {
    #[serde(alias = "server_key")]
    server_key: String,
    #[serde(default, alias = "rules_json")]
    rules_json: Option<String>,
    #[serde(default, alias = "match_all")]
    match_all: Option<bool>,
    #[serde(default)]
    root: Option<SmartRuleNode>,
    #[serde(default, alias = "now_ms")]
    now_ms: Option<i64>,
    #[serde(default)]
    limit: usize,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogRecordPlayParams {
    #[serde(alias = "server_key")]
    server_key: String,
    entry: PlayHistoryEntry,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogLookbackStatsParams {
    #[serde(alias = "server_key")]
    server_key: String,
    #[serde(alias = "since_ms", alias = "fromMs", alias = "from_ms")]
    since_ms: i64,
    #[serde(alias = "until_ms", alias = "toMs", alias = "to_ms")]
    until_ms: i64,
    #[serde(default, alias = "top_limit")]
    top_limit: Option<usize>,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogUpsertMyxerAnalysisParams {
    #[serde(alias = "server_key")]
    server_key: String,
    #[serde(alias = "track_id")]
    track_id: String,
    #[serde(alias = "analysis_json")]
    analysis_json: Value,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogGetMyxerAnalysisParams {
    #[serde(alias = "server_key")]
    server_key: String,
    #[serde(alias = "track_id")]
    track_id: String,
}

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
        "get_mir_energy" => match serde_json::to_value(engine.get_mir_energy()) {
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
        "crossfade_to_track" => match serde_json::from_value::<CrossfadeToTrackRequest>(req.params)
        {
            Ok(payload) => {
                engine.crossfade_to_track(payload);
                RpcResponse::success(id, Value::Null)
            }
            Err(e) => RpcResponse::failure(id, format!("invalid crossfade_to_track params: {e}")),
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
        "set_myxer_plan" => {
            if req.params.is_null() {
                engine.set_myxer_plan(None);
                RpcResponse::success(id, Value::Null)
            } else {
                let raw = match req.params.get("plan") {
                    Some(inner) => inner.clone(),
                    None => req.params,
                };
                match serde_json::from_value::<Option<MyxerNativePlan>>(raw) {
                    Ok(plan) => {
                        engine.set_myxer_plan(plan);
                        RpcResponse::success(id, Value::Null)
                    }
                    Err(e) => {
                        RpcResponse::failure(id, format!("invalid set_myxer_plan params: {e}"))
                    }
                }
            }
        }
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
        "set_mpris_state" => {
            #[cfg(target_os = "linux")]
            {
                match serde_json::from_value::<crate::mpris_linux::MprisStateUpdate>(req.params) {
                    Ok(update) => {
                        crate::mpris_linux::update_global_mpris_state(update);
                        RpcResponse::success(id, serde_json::json!({ "ok": true }))
                    }
                    Err(e) => {
                        RpcResponse::failure(id, format!("invalid set_mpris_state params: {e}"))
                    }
                }
            }
            #[cfg(not(target_os = "linux"))]
            {
                RpcResponse::success(id, serde_json::json!({ "ok": true }))
            }
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        "catalog_upsert_tracks" => match serde_json::from_value::<CatalogUpsertParams>(req.params) {
            Ok(p) => match shared_catalog_db().lock() {
                Ok(mut db) => match db.upsert_tracks(
                    &p.server_key,
                    &p.tracks,
                    p.replace_all.unwrap_or(false),
                ) {
                    Ok(count) => RpcResponse::success(id, serde_json::json!({ "count": count })),
                    Err(e) => RpcResponse::failure(id, format!("catalog upsert failed: {e}")),
                },
                Err(_) => RpcResponse::failure(id, "catalog db mutex poisoned"),
            },
            Err(e) => RpcResponse::failure(id, format!("invalid catalog_upsert_tracks params: {e}")),
        },
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        "catalog_get_counts" => match serde_json::from_value::<CatalogServerKeyParams>(req.params) {
            Ok(p) => match shared_catalog_db().lock() {
                Ok(db) => match db.get_catalog_counts(&p.server_key) {
                    Ok(counts) => match serde_json::to_value(counts) {
                        Ok(v) => RpcResponse::success(id, v),
                        Err(e) => RpcResponse::failure(id, e.to_string()),
                    },
                    Err(e) => RpcResponse::failure(id, format!("catalog_get_counts failed: {e}")),
                },
                Err(_) => RpcResponse::failure(id, "catalog db mutex poisoned"),
            },
            Err(e) => RpcResponse::failure(id, format!("invalid catalog_get_counts params: {e}")),
        },
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        "catalog_query_page" => match serde_json::from_value::<CatalogQueryPageParams>(req.params) {
            Ok(p) => match shared_catalog_db().lock() {
                Ok(db) => {
                    let query_req = p.request.unwrap_or(CatalogQueryRequest {
                        query: p.query,
                        genre: p.genre,
                        codec: p.codec,
                        starred_only: p.starred_only,
                        lossless_only: p.lossless_only,
                        min_rating: p.min_rating,
                        sort: p.sort,
                        sort_field: p.sort_field,
                        sort_direction: p.sort_direction,
                        offset: p.offset,
                        limit: p.limit,
                        now_ms: p.now_ms,
                    });
                    match db.query_page(&p.server_key, &query_req) {
                        Ok(page) => match serde_json::to_value(page) {
                            Ok(v) => RpcResponse::success(id, v),
                            Err(e) => RpcResponse::failure(id, e.to_string()),
                        },
                        Err(e) => {
                            RpcResponse::failure(id, format!("catalog_query_page failed: {e}"))
                        }
                    }
                }
                Err(_) => RpcResponse::failure(id, "catalog db mutex poisoned"),
            },
            Err(e) => RpcResponse::failure(id, format!("invalid catalog_query_page params: {e}")),
        },
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        "catalog_query_albums_page" => {
            match serde_json::from_value::<CatalogPagedSearchParams>(req.params) {
                Ok(p) => match shared_catalog_db().lock() {
                    Ok(db) => match db.query_albums_page(
                        &p.server_key,
                        &p.query,
                        p.sort.as_deref(),
                        p.offset,
                        p.limit,
                    ) {
                        Ok(page) => match serde_json::to_value(page) {
                            Ok(v) => RpcResponse::success(id, v),
                            Err(e) => RpcResponse::failure(id, e.to_string()),
                        },
                        Err(e) => RpcResponse::failure(
                            id,
                            format!("catalog_query_albums_page failed: {e}"),
                        ),
                    },
                    Err(_) => RpcResponse::failure(id, "catalog db mutex poisoned"),
                },
                Err(e) => {
                    RpcResponse::failure(id, format!("invalid catalog_query_albums_page params: {e}"))
                }
            }
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        "catalog_query_artists_page" => {
            match serde_json::from_value::<CatalogPagedSearchParams>(req.params) {
                Ok(p) => match shared_catalog_db().lock() {
                    Ok(db) => match db.query_artists_page(
                        &p.server_key,
                        &p.query,
                        p.sort.as_deref(),
                        p.offset,
                        p.limit,
                    ) {
                        Ok(page) => match serde_json::to_value(page) {
                            Ok(v) => RpcResponse::success(id, v),
                            Err(e) => RpcResponse::failure(id, e.to_string()),
                        },
                        Err(e) => RpcResponse::failure(
                            id,
                            format!("catalog_query_artists_page failed: {e}"),
                        ),
                    },
                    Err(_) => RpcResponse::failure(id, "catalog db mutex poisoned"),
                },
                Err(e) => RpcResponse::failure(
                    id,
                    format!("invalid catalog_query_artists_page params: {e}"),
                ),
            }
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        "catalog_get_album_tracks" => {
            match serde_json::from_value::<CatalogAlbumTracksParams>(req.params) {
                Ok(p) => match shared_catalog_db().lock() {
                    Ok(db) => match db.get_album_tracks(
                        &p.server_key,
                        p.album_id.as_deref(),
                        p.album_name.as_deref(),
                        p.artist_name.as_deref(),
                    ) {
                        Ok(tracks) => match serde_json::to_value(tracks) {
                            Ok(v) => RpcResponse::success(id, v),
                            Err(e) => RpcResponse::failure(id, e.to_string()),
                        },
                        Err(e) => {
                            RpcResponse::failure(id, format!("catalog_get_album_tracks failed: {e}"))
                        }
                    },
                    Err(_) => RpcResponse::failure(id, "catalog db mutex poisoned"),
                },
                Err(e) => {
                    RpcResponse::failure(id, format!("invalid catalog_get_album_tracks params: {e}"))
                }
            }
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        "catalog_get_artist_tracks" => {
            match serde_json::from_value::<CatalogArtistTracksParams>(req.params) {
                Ok(p) => match shared_catalog_db().lock() {
                    Ok(db) => match db.get_artist_tracks(&p.server_key, &p.artist_name) {
                        Ok(tracks) => match serde_json::to_value(tracks) {
                            Ok(v) => RpcResponse::success(id, v),
                            Err(e) => RpcResponse::failure(id, e.to_string()),
                        },
                        Err(e) => RpcResponse::failure(
                            id,
                            format!("catalog_get_artist_tracks failed: {e}"),
                        ),
                    },
                    Err(_) => RpcResponse::failure(id, "catalog db mutex poisoned"),
                },
                Err(e) => RpcResponse::failure(
                    id,
                    format!("invalid catalog_get_artist_tracks params: {e}"),
                ),
            }
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        "catalog_get_tracks_by_ids" => {
            match serde_json::from_value::<CatalogTracksByIdsParams>(req.params) {
                Ok(p) => match shared_catalog_db().lock() {
                    Ok(db) => match db.get_tracks_by_ids(&p.server_key, &p.ids) {
                        Ok(tracks) => match serde_json::to_value(tracks) {
                            Ok(v) => RpcResponse::success(id, v),
                            Err(e) => RpcResponse::failure(id, e.to_string()),
                        },
                        Err(e) => RpcResponse::failure(
                            id,
                            format!("catalog_get_tracks_by_ids failed: {e}"),
                        ),
                    },
                    Err(_) => RpcResponse::failure(id, "catalog db mutex poisoned"),
                },
                Err(e) => RpcResponse::failure(
                    id,
                    format!("invalid catalog_get_tracks_by_ids params: {e}"),
                ),
            }
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        "catalog_get_working_set" => {
            match serde_json::from_value::<CatalogWorkingSetParams>(req.params) {
                Ok(p) => match shared_catalog_db().lock() {
                    Ok(db) => match db.get_working_set_tracks(&p.server_key, p.limit) {
                        Ok(tracks) => match serde_json::to_value(tracks) {
                            Ok(v) => RpcResponse::success(id, v),
                            Err(e) => RpcResponse::failure(id, e.to_string()),
                        },
                        Err(e) => {
                            RpcResponse::failure(id, format!("catalog_get_working_set failed: {e}"))
                        }
                    },
                    Err(_) => RpcResponse::failure(id, "catalog db mutex poisoned"),
                },
                Err(e) => {
                    RpcResponse::failure(id, format!("invalid catalog_get_working_set params: {e}"))
                }
            }
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        "catalog_export_flow_corpus" => {
            match serde_json::from_value::<CatalogServerKeyParams>(req.params) {
                Ok(p) => match shared_catalog_db().lock() {
                    Ok(db) => match db.export_flow_corpus(&p.server_key) {
                        Ok(tracks) => match serde_json::to_value(tracks) {
                            Ok(v) => RpcResponse::success(id, v),
                            Err(e) => RpcResponse::failure(id, e.to_string()),
                        },
                        Err(e) => RpcResponse::failure(
                            id,
                            format!("catalog_export_flow_corpus failed: {e}"),
                        ),
                    },
                    Err(_) => RpcResponse::failure(id, "catalog db mutex poisoned"),
                },
                Err(e) => RpcResponse::failure(
                    id,
                    format!("invalid catalog_export_flow_corpus params: {e}"),
                ),
            }
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        "catalog_search_all" => match serde_json::from_value::<CatalogSearchAllParams>(req.params) {
            Ok(p) => match shared_catalog_db().lock() {
                Ok(db) => match db.search_all(&p.server_key, &p.query, p.limit) {
                    Ok(res) => match serde_json::to_value(res) {
                        Ok(v) => RpcResponse::success(id, v),
                        Err(e) => RpcResponse::failure(id, e.to_string()),
                    },
                    Err(e) => RpcResponse::failure(id, format!("catalog_search_all failed: {e}")),
                },
                Err(_) => RpcResponse::failure(id, "catalog db mutex poisoned"),
            },
            Err(e) => RpcResponse::failure(id, format!("invalid catalog_search_all params: {e}")),
        },
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        "catalog_eval_smart_playlist" => {
            match serde_json::from_value::<CatalogEvalSmartPlaylistParams>(req.params) {
                Ok(p) => match shared_catalog_db().lock() {
                    Ok(db) => {
                        let res = if let Some(ref rules_json) = p.rules_json {
                            db.eval_smart_playlist(
                                &p.server_key,
                                rules_json,
                                p.match_all.unwrap_or(true),
                                p.limit,
                            )
                        } else if let Some(ref root) = p.root {
                            db.eval_smart_playlist_node(&p.server_key, root, p.now_ms, p.limit)
                        } else {
                            Ok(Vec::new())
                        };
                        match res {
                            Ok(tracks) => match serde_json::to_value(tracks) {
                                Ok(v) => RpcResponse::success(id, v),
                                Err(e) => RpcResponse::failure(id, e.to_string()),
                            },
                            Err(e) => RpcResponse::failure(
                                id,
                                format!("catalog_eval_smart_playlist failed: {e}"),
                            ),
                        }
                    }
                    Err(_) => RpcResponse::failure(id, "catalog db mutex poisoned"),
                },
                Err(e) => RpcResponse::failure(
                    id,
                    format!("invalid catalog_eval_smart_playlist params: {e}"),
                ),
            }
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        "catalog_record_play" => {
            match serde_json::from_value::<CatalogRecordPlayParams>(req.params) {
                Ok(p) => match shared_catalog_db().lock() {
                    Ok(db) => match db.record_play(&p.server_key, &p.entry) {
                        Ok(()) => RpcResponse::success(id, Value::Null),
                        Err(e) => {
                            RpcResponse::failure(id, format!("catalog_record_play failed: {e}"))
                        }
                    },
                    Err(_) => RpcResponse::failure(id, "catalog db mutex poisoned"),
                },
                Err(e) => {
                    RpcResponse::failure(id, format!("invalid catalog_record_play params: {e}"))
                }
            }
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        "catalog_lookback_stats" => {
            match serde_json::from_value::<CatalogLookbackStatsParams>(req.params) {
                Ok(p) => match shared_catalog_db().lock() {
                    Ok(db) => match db.compute_lookback_stats(
                        &p.server_key,
                        p.since_ms,
                        p.until_ms,
                        p.top_limit.unwrap_or(10),
                    ) {
                        Ok(stats) => match serde_json::to_value(stats) {
                            Ok(v) => RpcResponse::success(id, v),
                            Err(e) => RpcResponse::failure(id, e.to_string()),
                        },
                        Err(e) => {
                            RpcResponse::failure(id, format!("catalog_lookback_stats failed: {e}"))
                        }
                    },
                    Err(_) => RpcResponse::failure(id, "catalog db mutex poisoned"),
                },
                Err(e) => {
                    RpcResponse::failure(id, format!("invalid catalog_lookback_stats params: {e}"))
                }
            }
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        "catalog_upsert_myxer_analysis" => {
            match serde_json::from_value::<CatalogUpsertMyxerAnalysisParams>(req.params) {
                Ok(p) => match shared_catalog_db().lock() {
                    Ok(db) => {
                        let json_str = match p.analysis_json {
                            Value::String(s) => s,
                            other => other.to_string(),
                        };
                        match db.upsert_myxer_analysis(&p.server_key, &p.track_id, &json_str) {
                            Ok(()) => RpcResponse::success(id, serde_json::json!({ "ok": true })),
                            Err(e) => RpcResponse::failure(
                                id,
                                format!("catalog_upsert_myxer_analysis failed: {e}"),
                            ),
                        }
                    }
                    Err(_) => RpcResponse::failure(id, "catalog db mutex poisoned"),
                },
                Err(e) => RpcResponse::failure(
                    id,
                    format!("invalid catalog_upsert_myxer_analysis params: {e}"),
                ),
            }
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        "catalog_get_myxer_analysis" => {
            match serde_json::from_value::<CatalogGetMyxerAnalysisParams>(req.params) {
                Ok(p) => match shared_catalog_db().lock() {
                    Ok(db) => match db.get_myxer_analysis(&p.server_key, &p.track_id) {
                        Ok(Some(json_str)) => RpcResponse::success(id, Value::String(json_str)),
                        Ok(None) => RpcResponse::success(id, Value::Null),
                        Err(e) => RpcResponse::failure(
                            id,
                            format!("catalog_get_myxer_analysis failed: {e}"),
                        ),
                    },
                    Err(_) => RpcResponse::failure(id, "catalog db mutex poisoned"),
                },
                Err(e) => RpcResponse::failure(
                    id,
                    format!("invalid catalog_get_myxer_analysis params: {e}"),
                ),
            }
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

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    #[test]
    fn rpc_thin_view_catalog_full_roundtrip() {
        let engine = NativeAudioEngine::new_headless(None);
        let server_key = "test-thin-view-rpc-srv";

        let upsert = handle_rpc(
            &engine,
            RpcRequest {
                id: 101,
                method: "catalog_upsert_tracks".into(),
                params: serde_json::json!({
                    "serverKey": server_key,
                    "replaceAll": true,
                    "tracks": [
                        {
                            "id": "trk-1",
                            "title": "Midnight City",
                            "artist": "M83",
                            "artistId": "ar-1",
                            "album": "Hurry Up, We're Dreaming",
                            "albumId": "al-1",
                            "trackNumber": 2,
                            "genre": "Synthpop",
                            "year": 2011,
                            "bpm": 105.0,
                            "durationSecs": 243,
                            "playCount": 14,
                            "userRating": 5,
                            "suffix": "flac",
                            "starred": true,
                            "rawJson": "{\"id\":\"trk-1\",\"title\":\"Midnight City\",\"custom\":1}"
                        },
                        {
                            "id": "trk-2",
                            "title": "Intro",
                            "artist": "M83",
                            "artistId": "ar-1",
                            "album": "Hurry Up, We're Dreaming",
                            "albumId": "al-1",
                            "trackNumber": 1,
                            "genre": "Synthpop",
                            "year": 2011,
                            "bpm": 98.0,
                            "durationSecs": 322,
                            "playCount": 4,
                            "userRating": 4,
                            "suffix": "mp3",
                            "starred": false
                        }
                    ]
                }),
            },
        );
        assert!(upsert.ok, "catalog_upsert_tracks failed: {:?}", upsert.error);
        assert_eq!(upsert.result.unwrap()["count"].as_u64(), Some(2));

        let counts = handle_rpc(
            &engine,
            RpcRequest {
                id: 102,
                method: "catalog_get_counts".into(),
                params: serde_json::json!({ "serverKey": server_key }),
            },
        );
        assert!(counts.ok, "catalog_get_counts failed: {:?}", counts.error);
        let cval = counts.result.unwrap();
        assert_eq!(cval["totalTracks"].as_i64(), Some(2));
        assert_eq!(cval["totalAlbums"].as_i64(), Some(1));
        assert_eq!(cval["totalArtists"].as_i64(), Some(1));
        assert_eq!(cval["starredCount"].as_i64(), Some(1));
        assert_eq!(cval["losslessCount"].as_i64(), Some(1));

        let page = handle_rpc(
            &engine,
            RpcRequest {
                id: 103,
                method: "catalog_query_page".into(),
                params: serde_json::json!({
                    "serverKey": server_key,
                    "query": "Midnight",
                    "starredOnly": true,
                    "limit": 20,
                    "offset": 0
                }),
            },
        );
        assert!(page.ok, "catalog_query_page failed: {:?}", page.error);
        assert_eq!(page.result.unwrap()["trackIds"], serde_json::json!(["trk-1"]));

        let albums = handle_rpc(
            &engine,
            RpcRequest {
                id: 104,
                method: "catalog_query_albums_page".into(),
                params: serde_json::json!({ "serverKey": server_key, "query": "", "limit": 10 }),
            },
        );
        assert!(albums.ok);
        assert_eq!(albums.result.unwrap()["total"].as_u64(), Some(1));

        let artists = handle_rpc(
            &engine,
            RpcRequest {
                id: 105,
                method: "catalog_query_artists_page".into(),
                params: serde_json::json!({ "serverKey": server_key, "query": "m83", "limit": 10 }),
            },
        );
        assert!(artists.ok);
        assert_eq!(artists.result.unwrap()["total"].as_u64(), Some(1));

        let alb_tracks = handle_rpc(
            &engine,
            RpcRequest {
                id: 106,
                method: "catalog_get_album_tracks".into(),
                params: serde_json::json!({ "serverKey": server_key, "albumId": "al-1" }),
            },
        );
        assert!(alb_tracks.ok);
        assert_eq!(alb_tracks.result.unwrap().as_array().unwrap().len(), 2);

        let art_tracks = handle_rpc(
            &engine,
            RpcRequest {
                id: 107,
                method: "catalog_get_artist_tracks".into(),
                params: serde_json::json!({ "serverKey": server_key, "artistName": "M83" }),
            },
        );
        assert!(art_tracks.ok);
        assert_eq!(art_tracks.result.unwrap().as_array().unwrap().len(), 2);

        let by_ids = handle_rpc(
            &engine,
            RpcRequest {
                id: 108,
                method: "catalog_get_tracks_by_ids".into(),
                params: serde_json::json!({ "serverKey": server_key, "ids": ["trk-2", "trk-1"] }),
            },
        );
        assert!(by_ids.ok);
        assert_eq!(by_ids.result.unwrap()[0]["id"], "trk-2");

        let ws = handle_rpc(
            &engine,
            RpcRequest {
                id: 109,
                method: "catalog_get_working_set".into(),
                params: serde_json::json!({ "serverKey": server_key, "limit": 1 }),
            },
        );
        assert!(ws.ok);
        assert_eq!(ws.result.unwrap()[0]["id"], "trk-1");

        let corpus = handle_rpc(
            &engine,
            RpcRequest {
                id: 110,
                method: "catalog_export_flow_corpus".into(),
                params: serde_json::json!({ "serverKey": server_key }),
            },
        );
        assert!(corpus.ok);
        assert_eq!(corpus.result.unwrap().as_array().unwrap().len(), 2);

        let search = handle_rpc(
            &engine,
            RpcRequest {
                id: 111,
                method: "catalog_search_all".into(),
                params: serde_json::json!({ "serverKey": server_key, "query": "Midnight", "limit": 10 }),
            },
        );
        assert!(search.ok);
        assert_eq!(search.result.unwrap()["tracks"].as_array().unwrap().len(), 1);

        let smart = handle_rpc(
            &engine,
            RpcRequest {
                id: 112,
                method: "catalog_eval_smart_playlist".into(),
                params: serde_json::json!({
                    "serverKey": server_key,
                    "rulesJson": "[{\"field\":\"starred\",\"op\":\"is\",\"value\":true}]",
                    "matchAll": true,
                    "limit": 10
                }),
            },
        );
        assert!(smart.ok);
        assert_eq!(smart.result.unwrap().as_array().unwrap().len(), 1);

        let play = handle_rpc(
            &engine,
            RpcRequest {
                id: 113,
                method: "catalog_record_play".into(),
                params: serde_json::json!({
                    "serverKey": server_key,
                    "entry": {
                        "trackId": "trk-1",
                        "title": "Midnight City",
                        "artist": "M83",
                        "album": "Hurry Up, We're Dreaming",
                        "genre": "Synthpop",
                        "playedAtMs": 1_700_000_500_000i64,
                        "durationSecs": 243,
                        "completed": true
                    }
                }),
            },
        );
        assert!(play.ok);

        let stats = handle_rpc(
            &engine,
            RpcRequest {
                id: 114,
                method: "catalog_lookback_stats".into(),
                params: serde_json::json!({
                    "serverKey": server_key,
                    "sinceMs": 1_700_000_000_000i64,
                    "untilMs": 1_700_001_000_000i64,
                    "topLimit": 5
                }),
            },
        );
        assert!(stats.ok);
        assert_eq!(stats.result.unwrap()["totalPlays"].as_i64(), Some(1));

        let up_myxer = handle_rpc(
            &engine,
            RpcRequest {
                id: 115,
                method: "catalog_upsert_myxer_analysis".into(),
                params: serde_json::json!({
                    "serverKey": server_key,
                    "trackId": "trk-1",
                    "analysisJson": "{\"bpm\":105}"
                }),
            },
        );
        assert!(up_myxer.ok);

        let get_myxer = handle_rpc(
            &engine,
            RpcRequest {
                id: 116,
                method: "catalog_get_myxer_analysis".into(),
                params: serde_json::json!({
                    "serverKey": server_key,
                    "trackId": "trk-1"
                }),
            },
        );
        assert!(get_myxer.ok);
        assert_eq!(get_myxer.result.unwrap().as_str(), Some("{\"bpm\":105}"));
    }

    #[test]
    fn rpc_set_mpris_state_accepts_valid_payload() {
        let engine = NativeAudioEngine::new_headless(None);
        let resp = handle_rpc(
            &engine,
            RpcRequest {
                id: 201,
                method: "set_mpris_state".into(),
                params: serde_json::json!({
                    "trackId": "trk-mpris-1",
                    "title": "Midnight City",
                    "artist": "M83",
                    "album": "Hurry Up, We're Dreaming",
                    "durationSec": 243.0,
                    "positionSec": 15.5,
                    "isPlaying": true,
                    "volume": 0.9
                }),
            },
        );
        assert!(resp.ok, "set_mpris_state failed: {:?}", resp.error);
        assert_eq!(resp.result.unwrap()["ok"], Value::Bool(true));
    }

    #[test]
    fn rpc_set_myxer_plan_and_crossfade_to_track_dispatch() {
        let engine = NativeAudioEngine::new_headless(None);

        // 1. Wrapped { plan: { ... } }
        let r1 = handle_rpc(
            &engine,
            RpcRequest {
                id: 301,
                method: "set_myxer_plan".into(),
                params: serde_json::json!({
                    "plan": {
                        "moveKind": "harmonic_blend",
                        "crossfadeSecs": 6.5,
                        "mixOutSec": 120.0,
                        "cueInSec": 4.0,
                        "bassSwapAtFraction": 0.45,
                        "initialPlaybackRate": 1.02,
                        "postMixReturnBars": 4,
                        "vocalDuckDb": 4.5,
                        "echoDelaySec": 0.35,
                        "echoFeedback": 0.4
                    }
                }),
            },
        );
        assert!(r1.ok, "wrapped set_myxer_plan failed: {:?}", r1.error);

        // 2. Direct MyxerNativePlan payload
        let r2 = handle_rpc(
            &engine,
            RpcRequest {
                id: 302,
                method: "set_myxer_plan".into(),
                params: serde_json::json!({
                    "moveKind": "gapless_album",
                    "crossfadeSecs": 0.0
                }),
            },
        );
        assert!(r2.ok, "direct set_myxer_plan failed: {:?}", r2.error);

        // 3. Clearing via { plan: null } and null
        let r3 = handle_rpc(
            &engine,
            RpcRequest {
                id: 303,
                method: "set_myxer_plan".into(),
                params: serde_json::json!({ "plan": null }),
            },
        );
        assert!(r3.ok, "null-wrapped set_myxer_plan failed: {:?}", r3.error);

        let r4 = handle_rpc(
            &engine,
            RpcRequest {
                id: 304,
                method: "set_myxer_plan".into(),
                params: Value::Null,
            },
        );
        assert!(r4.ok, "null set_myxer_plan failed: {:?}", r4.error);

        // 4. crossfade_to_track valid dispatch (defaults + explicit)
        let r5 = handle_rpc(
            &engine,
            RpcRequest {
                id: 305,
                method: "crossfade_to_track".into(),
                params: serde_json::json!({
                    "track": {
                        "trackId": "rpc-skip-1",
                        "uri": "/nonexistent/test.wav",
                        "autoplay": true
                    },
                    "crossfadeSecs": 1.2,
                    "eqSweep": true
                }),
            },
        );
        assert!(r5.ok, "crossfade_to_track failed: {:?}", r5.error);

        // 5. crossfade_to_track missing required track -> failure
        let r6 = handle_rpc(
            &engine,
            RpcRequest {
                id: 306,
                method: "crossfade_to_track".into(),
                params: serde_json::json!({ "crossfadeSecs": 1.2 }),
            },
        );
        assert!(!r6.ok, "invalid crossfade_to_track should fail");
    }
}
