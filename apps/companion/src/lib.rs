pub mod auth;
pub mod cast;
pub mod connect;
pub mod db;
pub mod ingest;
pub mod jam;
pub mod library_tools;
pub mod localize;
pub mod metadata;
pub mod p2p_cache;
pub mod plugins;
pub mod proxy;
pub mod radio;
pub mod scrobble;
pub mod sendspin;
pub mod share;
pub mod smart_playlists;
pub mod stats_sync;
pub mod updates;
pub mod user_playlists;
pub mod ws;

use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::{
    extract::{ConnectInfo, DefaultBodyLimit, Multipart, Path, Request, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use chrono::Utc;
use emify_core::{build_streaming_http_client, shared_http_client, NavidromeCredentials};
use emify_protocol::{IngestJob, IngestKind, IngestStatus};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncWriteExt, BufWriter};
use tokio::sync::{Mutex, RwLock, Semaphore};
use tokio::task::AbortHandle;
use tower_http::cors::CorsLayer;
use tracing::warn;
use uuid::Uuid;

use crate::auth::NavidromeAuth;
use crate::cast::CastManager;
use crate::connect::{spawn_connect_pruner, ConnectHub};
use crate::db::{CompanionDb, PlaylistSubscription};
use crate::ingest::{validate_upload_filename, TempFileGuard};
use crate::jam::{spawn_jam_reaper, JamConfig, JamManager};
use crate::ws::{WsEventHub, WsUpgradeRateLimiter};

const MAX_UPLOAD_BYTES: usize = 250 * 1024 * 1024;
const MAX_DEFAULT_BODY_BYTES: usize = 2 * 1024 * 1024;
pub const SHARE_RATE_LIMIT_MAX_REQUESTS: usize = 60;
pub const SHARE_RATE_LIMIT_WINDOW: Duration = Duration::from_secs(60);

/// Lightweight per-IP sliding-window rate limiter for unauthenticated public share routes.
#[derive(Clone)]
pub struct ShareRateLimiter {
    windows: Arc<Mutex<HashMap<IpAddr, VecDeque<Instant>>>>,
    max_requests: usize,
    window: Duration,
}

impl ShareRateLimiter {
    pub fn new(max_requests: usize, window: Duration) -> Self {
        Self {
            windows: Arc::new(Mutex::new(HashMap::new())),
            max_requests,
            window,
        }
    }

    pub async fn check(&self, ip: IpAddr) -> bool {
        let now = Instant::now();
        let mut map = self.windows.lock().await;
        if map.len() > 4096 {
            map.retain(|_, q| {
                while let Some(&front) = q.front() {
                    if now.duration_since(front) >= self.window {
                        q.pop_front();
                    } else {
                        break;
                    }
                }
                !q.is_empty()
            });
        }
        let queue = map.entry(ip).or_default();
        while let Some(&front) = queue.front() {
            if now.duration_since(front) >= self.window {
                queue.pop_front();
            } else {
                break;
            }
        }
        if queue.len() >= self.max_requests {
            return false;
        }
        queue.push_back(now);
        true
    }
}

#[derive(Debug, Clone)]
pub struct CompanionConfig {
    pub bind_addr: String,
    pub navidrome_url: String,
    pub audiomuse_url: String,
    pub music_dir: PathBuf,
    pub data_dir: PathBuf,
    pub allowed_users: Option<String>,
    pub public_url: Option<String>,
    pub max_concurrent_ingests: usize,
    pub jam: JamConfig,
}

impl CompanionConfig {
    pub fn from_env() -> Self {
        let max_concurrent_ingests = std::env::var("EMIFY_MAX_CONCURRENT_INGESTS")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(2)
            .clamp(1, 16);

        Self {
            bind_addr: std::env::var("EMIFY_BIND").unwrap_or_else(|_| "0.0.0.0:4534".to_string()),
            navidrome_url: std::env::var("NAVIDROME_URL")
                .unwrap_or_else(|_| "http://navidrome:4533".to_string()),
            audiomuse_url: std::env::var("AUDIOMUSE_URL")
                .unwrap_or_else(|_| "http://audiomuse-ai:8000".to_string()),
            music_dir: PathBuf::from(
                std::env::var("MUSIC_DIR").unwrap_or_else(|_| "/music".into()),
            ),
            data_dir: PathBuf::from(std::env::var("DATA_DIR").unwrap_or_else(|_| "/data".into())),
            allowed_users: std::env::var("ALLOWED_UPLOAD_USERS").ok(),
            public_url: std::env::var("EMIFY_PUBLIC_URL").ok(),
            max_concurrent_ingests,
            jam: JamConfig::default(),
        }
    }
}

#[derive(Clone)]
pub struct AppState {
    pub navidrome_url: String,
    pub audiomuse_url: String,
    pub plex_url: Option<String>,
    pub public_url: Option<String>,
    pub music_dir: PathBuf,
    pub data_dir: PathBuf,
    pub plugins_dir: PathBuf,
    pub db: CompanionDb,
    pub auth: NavidromeAuth,
    pub http: Client,
    pub stream_http: Client,
    pub connect: ConnectHub,
    pub cast: CastManager,
    pub jam: JamManager,
    pub ws_limiter: WsUpgradeRateLimiter,
    pub share_limiter: ShareRateLimiter,
    pub ws_events: WsEventHub,
    pub job_sem: Arc<Semaphore>,
    pub active_ingest_jobs: Arc<Mutex<HashMap<Uuid, AbortHandle>>>,
    pub scan_coalescer: ingest::ScanCoalescer,
    pub scan_creds: Arc<RwLock<Option<NavidromeCredentials>>>,
    pub updates: updates::UpdateManager,
    pub sendspin: sendspin::SendSpinState,
    pub p2p_cache: p2p_cache::P2pCacheRegistry,
}

impl AppState {
    pub fn broadcast_update_available(&self, manifest: &updates::LocalUpdateManifest) -> usize {
        self.ws_events.broadcast_update_available(manifest)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HealthResponse {
    status: &'static str,
    service: &'static str,
    version: &'static str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct YoutubeIngestRequest {
    url: String,
    #[serde(default)]
    auto_sync: bool,
    #[serde(default = "default_format")]
    format: String,
}

fn default_format() -> String {
    "opus".to_string()
}

pub async fn init_state(cfg: CompanionConfig) -> anyhow::Result<AppState> {
    let db = CompanionDb::open(&cfg.data_dir.join("emify_companion.sqlite"))?;
    let http = shared_http_client();
    let stream_http = build_streaming_http_client();
    let is_loopback_bind = cfg.bind_addr.starts_with("127.0.0.1:")
        || cfg.bind_addr.starts_with("[::1]:")
        || cfg.bind_addr.starts_with("localhost:");
    let local_gci_mode = is_loopback_bind
        && matches!(
            std::env::var("EMIFY_GCI_MODE").ok().as_deref(),
            Some("1") | Some("true") | Some("TRUE")
        );
    let auth = NavidromeAuth::with_client(
        http.clone(),
        cfg.navidrome_url.clone(),
        cfg.allowed_users.clone(),
    )
    .with_local_gci_mode(local_gci_mode);

    let bind_port = cfg
        .bind_addr
        .parse::<SocketAddr>()
        .map(|s| s.port())
        .unwrap_or(4534);

    let connect = ConnectHub::new();
    let cast = CastManager::new(
        http.clone(),
        stream_http.clone(),
        cfg.public_url.clone(),
        bind_port,
    );
    let jam = JamManager::new(cfg.jam.clone(), http.clone(), stream_http.clone());

    let initial_scan_creds = scan_creds_from_env(&cfg.navidrome_url);

    let updates_mgr = updates::UpdateManager::new(&cfg.data_dir);
    let plugins_dir = plugins::resolve_plugins_dir(&cfg.data_dir);
    let sendspin_state = sendspin::SendSpinState::new();
    let p2p_cache = p2p_cache::P2pCacheRegistry::new();

    let state = AppState {
        navidrome_url: cfg.navidrome_url,
        audiomuse_url: cfg.audiomuse_url,
        plex_url: proxy::plex_url_from_env(),
        public_url: cfg.public_url,
        music_dir: cfg.music_dir,
        data_dir: cfg.data_dir,
        plugins_dir,
        db,
        auth,
        http,
        stream_http,
        connect: connect.clone(),
        cast,
        jam: jam.clone(),
        ws_limiter: WsUpgradeRateLimiter::new(),
        share_limiter: ShareRateLimiter::new(
            SHARE_RATE_LIMIT_MAX_REQUESTS,
            SHARE_RATE_LIMIT_WINDOW,
        ),
        ws_events: WsEventHub::new(),
        job_sem: Arc::new(Semaphore::new(cfg.max_concurrent_ingests)),
        active_ingest_jobs: Arc::new(Mutex::new(HashMap::new())),
        scan_coalescer: ingest::ScanCoalescer::new(),
        scan_creds: Arc::new(RwLock::new(initial_scan_creds)),
        updates: updates_mgr,
        sendspin: sendspin_state,
        p2p_cache,
    };

    // Note: automatic URL downloader scheduler removed for public distribution.
    spawn_connect_pruner(connect);
    spawn_jam_reaper(jam);

    Ok(state)
}

fn extract_client_ip(req: &Request) -> IpAddr {
    let peer_ip = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ci| ci.0.ip());

    // Trust X-Forwarded-For / X-Real-IP only when direct peer is loopback (e.g. nginx reverse proxy)
    let trust_forwarded = peer_ip.map(|ip| ip.is_loopback()).unwrap_or(true);
    if trust_forwarded {
        if let Some(xff) = req
            .headers()
            .get("x-forwarded-for")
            .and_then(|v| v.to_str().ok())
        {
            if let Some(first) = xff.split(',').next().map(str::trim) {
                if let Ok(ip) = first.parse::<IpAddr>() {
                    return ip;
                }
            }
        }
        if let Some(real_ip) = req
            .headers()
            .get("x-real-ip")
            .and_then(|v| v.to_str().ok())
        {
            if let Ok(ip) = real_ip.trim().parse::<IpAddr>() {
                return ip;
            }
        }
    }

    peer_ip.unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST))
}

async fn share_rate_limit_middleware(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    if req.method() == Method::GET || req.method() == Method::HEAD {
        let ip = extract_client_ip(&req);
        if !state.share_limiter.check(ip).await {
            let mut res = (
                StatusCode::TOO_MANY_REQUESTS,
                "Too many share requests; please retry shortly",
            )
                .into_response();
            res.headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from_static("60"));
            return res;
        }
    }
    next.run(req).await
}

async fn security_headers_middleware(req: Request, next: Next) -> Response {
    let is_share_html = req.uri().path().starts_with("/share/");
    let mut res = next.run(req).await;
    let headers = res.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::X_FRAME_OPTIONS,
        HeaderValue::from_static("SAMEORIGIN"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    if is_share_html {
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(
                "default-src 'none'; img-src 'self' https: http:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
            ),
        );
    }
    res
}

/// Returns true for built-in Desktop Electron / Flatpak / Tauri loopback WebView origins
/// (including Electron's ephemeral `http://127.0.0.1:<port>` static server).
pub(crate) fn is_loopback_desktop_origin(origin_raw: &str) -> bool {
    let origin = origin_raw.trim().trim_end_matches('/');
    if matches!(
        origin.to_ascii_lowercase().as_str(),
        "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost"
    ) {
        return true;
    }
    if let Ok(parsed) = reqwest::Url::parse(origin) {
        if parsed.scheme() == "http" && parsed.path() == "/" && parsed.query().is_none() {
            if let Some(host) = parsed.host_str() {
                if host.eq_ignore_ascii_case("localhost")
                    || host == "127.0.0.1"
                    || host == "[::1]"
                    || host == "::1"
                {
                    return true;
                }
            }
        }
    }
    false
}

pub(crate) fn should_allow_wildcard_cors(
    requested_wildcard: bool,
    public_url: Option<&str>,
    allow_insecure_cors_env: Option<&str>,
) -> bool {
    if !requested_wildcard {
        return false;
    }
    let has_public_url = public_url
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    let allow_insecure = allow_insecure_cors_env
        .map(str::trim)
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));

    if has_public_url && !allow_insecure {
        warn!(
            "Refusing EMIFY_ALLOWED_ORIGINS=* because EMIFY_PUBLIC_URL is set; \
             set EMIFY_ALLOW_INSECURE_CORS=1 to explicitly override. \
             Falling back to explicit origin allowlist."
        );
        false
    } else {
        warn!(
            "EMIFY_ALLOWED_ORIGINS=* is enabled; wildcard CORS permits any origin to reach Companion."
        );
        true
    }
}

fn build_cors_layer(public_url: Option<&str>) -> CorsLayer {
    let mut origins: Vec<HeaderValue> = Vec::new();
    let mut requested_wildcard = false;
    if let Ok(raw) = std::env::var("EMIFY_ALLOWED_ORIGINS") {
        for item in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            if item == "*" {
                requested_wildcard = true;
                continue;
            }
            if let Ok(val) = HeaderValue::from_str(item) {
                origins.push(val);
            }
        }
    }
    let allow_insecure_env = std::env::var("EMIFY_ALLOW_INSECURE_CORS").ok();
    let allow_any_origin = should_allow_wildcard_cors(
        requested_wildcard,
        public_url,
        allow_insecure_env.as_deref(),
    );

    if !allow_any_origin {
        // Always include built-in Desktop/Mobile app origins (Electron/Flatpak + Tauri)
        for native_origin in [
            "http://127.0.0.1:45399",
            "tauri://localhost",
            "http://tauri.localhost",
            "https://tauri.localhost",
        ] {
            if let Ok(val) = HeaderValue::from_str(native_origin) {
                if !origins.contains(&val) {
                    origins.push(val);
                }
            }
        }
    }

    if !allow_any_origin && origins.len() <= 4 {
        // Safe default allowlist for local dev and Docker web UI when EMIFY_ALLOWED_ORIGINS is unset
        for default_origin in [
            "http://localhost:5173",
            "http://127.0.0.1:5173",
            "http://localhost:4173",
            "http://localhost:8080",
            "http://127.0.0.1:8080",
        ] {
            if let Ok(val) = HeaderValue::from_str(default_origin) {
                if !origins.contains(&val) {
                    origins.push(val);
                }
            }
        }
        if let Some(pub_url) = public_url.map(str::trim).filter(|s| !s.is_empty()) {
            if let Ok(parsed) = url::Url::parse(pub_url) {
                let origin_str = parsed.origin().ascii_serialization();
                if let Ok(val) = HeaderValue::from_str(&origin_str) {
                    if !origins.contains(&val) {
                        origins.push(val);
                    }
                }
            }
        }
    }

    let allowed_methods = [
        Method::GET,
        Method::POST,
        Method::PUT,
        Method::PATCH,
        Method::DELETE,
        Method::HEAD,
        Method::OPTIONS,
    ];
    let allowed_headers = [
        header::AUTHORIZATION,
        header::CONTENT_TYPE,
        header::ACCEPT,
        header::RANGE,
        header::IF_NONE_MATCH,
        header::ORIGIN,
        HeaderName::from_static("x-emify-user"),
        HeaderName::from_static("x-emify-pass"),
        HeaderName::from_static("x-jam-token"),
        HeaderName::from_static("x-jam-host-token"),
        HeaderName::from_static("x-requested-with"),
        HeaderName::from_static("x-plex-token"),
        HeaderName::from_static("x-plex-target"),
        HeaderName::from_static("x-plex-client-identifier"),
        HeaderName::from_static("x-plex-product"),
        HeaderName::from_static("x-plex-version"),
    ];

    let layer = CorsLayer::new()
        .allow_methods(allowed_methods)
        .allow_headers(allowed_headers)
        .expose_headers([header::ETAG]);
    if allow_any_origin {
        layer.allow_origin(tower_http::cors::Any)
    } else {
        let allowed_list = origins;
        layer.allow_origin(tower_http::cors::AllowOrigin::predicate(
            move |origin: &HeaderValue, _| {
                if allowed_list.iter().any(|allowed| allowed == origin) {
                    return true;
                }
                origin
                    .to_str()
                    .map(is_loopback_desktop_origin)
                    .unwrap_or(false)
            },
        ))
    }
}

pub fn build_router(state: AppState) -> Router {
    let cors = build_cors_layer(state.public_url.as_deref());
    Router::new()
        .route("/health", get(health))
        .route("/api/v1/plugins", get(plugins::list_plugins))
        .route("/api/v1/plugins/catalog", get(plugins::get_plugin_catalog))
        .route(
            "/api/v1/plugins/install",
            post(plugins::install_plugin)
                .layer(DefaultBodyLimit::max(plugins::MAX_CUSTOM_MANIFEST_BYTES)),
        )
        .route("/api/v1/plugins/{id}", delete(plugins::delete_plugin))
        .route("/api/v1/plugins/{id}/bundle", get(plugins::get_plugin_bundle))
        .route("/api/v1/sendspin/devices", get(sendspin::list_devices))
        .route("/api/v1/sendspin/pair", post(sendspin::pair_device))
        .route("/api/v1/sendspin/stream", post(sendspin::start_stream))
        .route("/api/v1/p2p/manifest", post(p2p_cache::register_manifest))
        .route("/api/v1/p2p/peers", get(p2p_cache::list_peers))
        .route(
            "/api/v1/p2p/manifest/{deviceId}",
            delete(p2p_cache::delete_manifest),
        )
        .route(
            "/api/v1/proxy/plex/{*path}",
            get(proxy::proxy_plex)
                .head(proxy::proxy_plex)
                .post(proxy::proxy_plex)
                .put(proxy::proxy_plex)
                .delete(proxy::proxy_plex),
        )
        .route("/api/v1/updates/manifest", get(updates::get_local_manifest))
        .route(
            "/api/v1/updates/sync-github",
            post(updates::sync_github_release),
        )
        .route("/api/v1/updates/latest", get(updates::get_latest_update))
        .route(
            "/api/v1/updates/download-token",
            post(updates::mint_download_token),
        )
        .route(
            "/api/v1/updates/download/{filename}",
            get(updates::download_release_asset),
        )
        .route("/api/v1/ingest/jobs", get(list_jobs))
        .route("/api/v1/ingest/jobs/{id}/cancel", post(cancel_ingest_job))
        .route("/api/v1/ingest/jobs/cancel-all", post(cancel_all_ingest_jobs))
        .route(
            "/api/v1/ingest/upload",
            post(handle_direct_upload).layer(DefaultBodyLimit::max(MAX_UPLOAD_BYTES)),
        )
        .route("/api/v1/subscriptions", get(list_subscriptions))
        .route("/api/v1/subscriptions/{id}", delete(delete_subscription))
        .route(
            "/api/v1/library/album-completion",
            post(library_tools::check_album_completion),
        )
        .route(
            "/api/v1/library/fix-overcomplete",
            post(library_tools::fix_overcomplete_album),
        )
        .route(
            "/api/v1/library/tag-tracks",
            post(library_tools::tag_library_tracks),
        )
        .route(
            "/api/v1/library/write-tags",
            post(library_tools::write_library_tags),
        )
        .route(
            "/api/v1/library/picard-lookup",
            post(library_tools::picard_album_lookup),
        )
        .route(
            "/api/v1/library/merge-albums",
            post(library_tools::merge_multi_albums),
        )
        .route(
            "/api/v1/library/cover-lookup",
            post(library_tools::lookup_musicbrainz_covers),
        )
        .route(
            "/api/v1/library/embed-cover",
            post(library_tools::embed_track_cover),
        )
        .route(
            "/api/v1/library/scan-replaygain",
            post(library_tools::scan_track_replaygain),
        )
        .route(
            "/api/v1/library/forensics",
            post(metadata::analyze_library_forensics),
        )
        .route(
            "/api/v1/library/track-breaks",
            post(metadata::detect_track_breaks),
        )
        .route("/api/v1/library/booklet", get(get_library_booklet))
        .route("/api/v1/radio/generate", post(radio::generate_radio))
        .route("/api/v1/radio/song-path", post(radio::compute_song_path))
        .route("/api/v1/playlists/smart", get(radio::list_smart_playlists))
        .route(
            "/api/v1/playlists/sync",
            get(user_playlists::get_synced_playlists)
                .put(user_playlists::put_synced_playlists)
                .layer(DefaultBodyLimit::max(user_playlists::MAX_SYNC_PAYLOAD_BYTES)),
        )
        .route(
            "/api/v1/preferences/dont-recommend",
            get(user_playlists::get_dont_recommend)
                .put(user_playlists::put_dont_recommend)
                .layer(DefaultBodyLimit::max(
                    user_playlists::MAX_DONT_RECOMMEND_PAYLOAD_BYTES,
                )),
        )
        .route(
            "/api/v1/preferences/skip-memory",
            get(user_playlists::get_skip_memory)
                .put(user_playlists::put_skip_memory)
                .layer(DefaultBodyLimit::max(
                    user_playlists::MAX_SKIP_MEMORY_PAYLOAD_BYTES,
                )),
        )
        .route(
            "/api/v1/preferences/energy-memory",
            get(user_playlists::get_energy_memory)
                .put(user_playlists::put_energy_memory)
                .layer(DefaultBodyLimit::max(
                    user_playlists::MAX_ENERGY_MEMORY_PAYLOAD_BYTES,
                )),
        )
        .route(
            "/api/v1/localize/metadata",
            post(localize::localize_metadata)
                .layer(DefaultBodyLimit::max(localize::MAX_LOCALIZE_BODY_BYTES)),
        )
        .route(
            "/api/v1/localize/lyrics",
            post(localize::localize_lyrics)
                .layer(DefaultBodyLimit::max(localize::MAX_LOCALIZE_BODY_BYTES)),
        )
        .route("/api/v1/localize/cache", get(localize::get_localize_cache))
        .route(
            "/api/v1/localize/index-library",
            post(localize::start_index_library)
                .layer(DefaultBodyLimit::max(localize::MAX_LOCALIZE_BODY_BYTES)),
        )
        .route(
            "/api/v1/localize/index-library/status",
            get(localize::get_index_library_status),
        )
        .route(
            "/api/v1/stats/plays",
            get(stats_sync::get_play_history).post(stats_sync::post_play_history),
        )
        .route(
            "/api/v1/smart-playlists",
            get(smart_playlists::list_smart_playlists).post(smart_playlists::upsert_smart_playlist),
        )
        .route(
            "/api/v1/smart-playlists/{id}",
            delete(smart_playlists::delete_smart_playlist),
        )
        .route("/api/v1/scrobble/status", get(scrobble::get_scrobble_status))
        .route(
            "/api/v1/scrobble/listenbrainz/connect",
            post(scrobble::connect_listenbrainz),
        )
        .route(
            "/api/v1/scrobble/lastfm/connect",
            post(scrobble::connect_lastfm),
        )
        .route(
            "/api/v1/scrobble/{provider}",
            delete(scrobble::disconnect_scrobble_provider),
        )
        .route(
            "/api/v1/scrobble/now-playing",
            post(scrobble::submit_now_playing),
        )
        .route("/api/v1/scrobble/submit", post(scrobble::submit_scrobble))
        .route(
            "/api/v1/scrobble/listenbrainz/weekly-playlists",
            get(scrobble::get_listenbrainz_weekly_playlists),
        )
        .route("/api/v1/jam/history", get(jam::list_jam_history))
        .route("/api/v1/jam/history/{id}", delete(jam::delete_jam_history))
        .route("/api/v1/cast/targets", get(cast::get_cast_targets))
        .route("/api/v1/cast/scan", post(cast::scan_cast_targets))
        .route("/api/v1/cast/targets/manual", post(cast::add_manual_cast_target))
        .route("/api/v1/cast/control", post(cast::control_cast_target))
        .route(
            "/api/v1/cast/media/{token}",
            get(cast::proxy_cast_media).head(cast::proxy_cast_media),
        )
        .route("/api/v1/jam/sessions", post(jam::create_jam_session))
        .route(
            "/api/v1/jam/{code}",
            get(jam::get_jam_session).delete(jam::delete_jam_session),
        )
        .route("/api/v1/jam/{code}/join", post(jam::join_jam_session))
        .route("/api/v1/jam/{code}/invite", post(jam::rotate_jam_invite))
        .route("/api/v1/jam/{code}/search", get(jam::search_jam_tracks))
        .route(
            "/api/v1/jam/{code}/recommendations",
            get(jam::get_jam_recommendations),
        )
        .route("/api/v1/jam/{code}/library", get(jam::get_jam_library))
        .route("/api/v1/jam/{code}/artists", get(jam::get_jam_artists))
        .route(
            "/api/v1/jam/{code}/artist/{artistId}",
            get(jam::get_jam_artist_albums),
        )
        .route(
            "/api/v1/jam/{code}/album/{albumId}",
            get(jam::get_jam_album_tracks),
        )
        .route(
            "/api/v1/jam/{code}/album-cover/{coverId}",
            get(jam::proxy_jam_album_cover),
        )
        .route(
            "/api/v1/jam/{code}/media/{trackId}",
            get(jam::proxy_jam_media),
        )
        .route(
            "/share/{id}",
            get(share::render_share_og_html).layer(middleware::from_fn_with_state(
                state.clone(),
                share_rate_limit_middleware,
            )),
        )
        .route(
            "/api/v1/shares",
            get(share::list_my_shares).post(share::create_share),
        )
        .route(
            "/api/v1/shares/{id}",
            get(share::get_public_share)
                .delete(share::delete_share)
                .layer(middleware::from_fn_with_state(
                    state.clone(),
                    share_rate_limit_middleware,
                )),
        )
        .route(
            "/api/v1/shares/{id}/media/{trackId}",
            get(share::proxy_share_media),
        )
        .route("/ws/realtime", get(ws::ws_handler))
        .layer(DefaultBodyLimit::max(MAX_DEFAULT_BODY_BYTES))
        .layer(middleware::from_fn(security_headers_middleware))
        .layer(cors)
        .with_state(state)
}

fn scan_creds_from_env(navidrome_url: &str) -> Option<NavidromeCredentials> {
    let url = navidrome_url.trim();
    if url.is_empty() {
        return None;
    }
    let user = std::env::var("NAVIDROME_SCAN_USER")
        .ok()
        .or_else(|| std::env::var("NAVIDROME_USER").ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())?;
    let pass = std::env::var("NAVIDROME_SCAN_PASS")
        .ok()
        .or_else(|| std::env::var("NAVIDROME_PASS").ok())
        .filter(|s| !s.is_empty())?;
    Some(NavidromeCredentials {
        server_url: url.to_string(),
        username: user,
        password: pass,
    })
}

async fn remember_scan_creds(state: &AppState, creds: &NavidromeCredentials) {
    if creds.server_url.trim().is_empty()
        || creds.username.trim().is_empty()
        || creds.password.is_empty()
    {
        return;
    }
    let mut guard = state.scan_creds.write().await;
    *guard = Some(creds.clone());
}

async fn health() -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        service: "emify-companion",
        version: env!("CARGO_PKG_VERSION"),
    })
}

async fn list_jobs(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<IngestJob>>, (StatusCode, String)> {
    state.auth.verify_navidrome_user(&headers).await?;
    Ok(Json(state.db.list_jobs(50).await.unwrap_or_default()))
}

async fn cancel_ingest_job(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let _creds = state.auth.verify_mutating_access(&headers).await?;
    let job_id = Uuid::parse_str(id.trim())
        .map_err(|_| (StatusCode::BAD_REQUEST, "Invalid job ID".to_string()))?;

    let aborted = if let Some(handle) = state.active_ingest_jobs.lock().await.remove(&job_id) {
        handle.abort();
        true
    } else {
        false
    };

    let _ = state
        .db
        .update_job_status(
            job_id,
            IngestStatus::Failed,
            100,
            Some("Cancelled by user".to_string()),
        )
        .await;

    Ok(Json(serde_json::json!({
        "cancelled": true,
        "abortedRunningProcess": aborted,
        "jobId": job_id.to_string(),
    })))
}

async fn cancel_all_ingest_jobs(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let _creds = state.auth.verify_mutating_access(&headers).await?;
    let drained: Vec<(Uuid, AbortHandle)> = {
        let mut guard = state.active_ingest_jobs.lock().await;
        guard.drain().collect()
    };

    let mut cancelled_count = 0usize;
    for (job_id, handle) in drained {
        handle.abort();
        let _ = state
            .db
            .update_job_status(
                job_id,
                IngestStatus::Failed,
                100,
                Some("Cancelled by user".to_string()),
            )
            .await;
        cancelled_count += 1;
    }

    // Also mark any remaining queued/downloading rows in SQLite as cancelled
    if let Ok(jobs) = state.db.list_jobs(50).await {
        for j in jobs {
            if !matches!(j.status, IngestStatus::Completed | IngestStatus::Failed) {
                let _ = state
                    .db
                    .update_job_status(
                        j.id,
                        IngestStatus::Failed,
                        100,
                        Some("Cancelled by user".to_string()),
                    )
                    .await;
                cancelled_count += 1;
            }
        }
    }

    Ok(Json(serde_json::json!({
        "cancelled": cancelled_count
    })))
}

async fn handle_direct_upload(
    State(state): State<AppState>,
    headers: HeaderMap,
    mut multipart: Multipart,
) -> Result<(StatusCode, Json<IngestJob>), (StatusCode, String)> {
    let creds = state.auth.verify_mutating_access(&headers).await?;
    remember_scan_creds(&state, &creds).await;

    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))?
    {
        let Some(raw_filename) = field.file_name().map(ToString::to_string) else {
            continue;
        };

        let (safe_filename, validated_ext) =
            validate_upload_filename(&raw_filename).map_err(|e| (StatusCode::BAD_REQUEST, e))?;

        let temp_dir = state.data_dir.join("tmp_uploads");
        tokio::fs::create_dir_all(&temp_dir)
            .await
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

        let job_id = Uuid::new_v4();
        let temp_path = temp_dir.join(format!("{job_id}-{safe_filename}"));
        if !temp_path.starts_with(&temp_dir) || temp_path.parent() != Some(temp_dir.as_path()) {
            return Err((
                StatusCode::BAD_REQUEST,
                "Resolved upload path escaped temporary upload directory".to_string(),
            ));
        }

        let file = tokio::fs::File::create(&temp_path)
            .await
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let mut temp_guard = TempFileGuard::new(temp_path.clone());
        let mut writer = BufWriter::new(file);
        let mut total_bytes: usize = 0;

        loop {
            match field.chunk().await {
                Ok(Some(chunk)) => {
                    total_bytes = total_bytes.saturating_add(chunk.len());
                    if total_bytes > MAX_UPLOAD_BYTES {
                        drop(writer);
                        let _ = tokio::fs::remove_file(&temp_path).await;
                        temp_guard.disarm();
                        return Err((
                            StatusCode::PAYLOAD_TOO_LARGE,
                            "Uploaded file exceeds 250 MB limit".to_string(),
                        ));
                    }
                    if let Err(e) = writer.write_all(&chunk).await {
                        drop(writer);
                        let _ = tokio::fs::remove_file(&temp_path).await;
                        temp_guard.disarm();
                        return Err((StatusCode::INTERNAL_SERVER_ERROR, e.to_string()));
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    drop(writer);
                    let _ = tokio::fs::remove_file(&temp_path).await;
                    temp_guard.disarm();
                    return Err((StatusCode::BAD_REQUEST, e.to_string()));
                }
            }
        }

        if let Err(e) = writer.flush().await {
            drop(writer);
            let _ = tokio::fs::remove_file(&temp_path).await;
            temp_guard.disarm();
            return Err((StatusCode::INTERNAL_SERVER_ERROR, e.to_string()));
        }
        drop(writer);

        let job = IngestJob {
            id: job_id,
            kind: IngestKind::DirectUpload {
                filename: safe_filename.clone(),
            },
            status: IngestStatus::Queued,
            source_label: safe_filename,
            progress_pct: 15,
            created_at: Utc::now(),
            error: None,
        };

        if let Err(e) = state.db.insert_job(&job).await {
            let _ = tokio::fs::remove_file(&temp_path).await;
            temp_guard.disarm();
            return Err((StatusCode::INTERNAL_SERVER_ERROR, e.to_string()));
        }

        tokio::spawn(ingest::process_direct_upload(
            job.id,
            temp_guard,
            validated_ext,
            state.music_dir.clone(),
            state.db.clone(),
            state.http.clone(),
            state.scan_coalescer.clone(),
            Some(creds),
        ));

        return Ok((StatusCode::ACCEPTED, Json(job)));
    }

    Err((
        StatusCode::BAD_REQUEST,
        "No audio file field found in upload".to_string(),
    ))
}

async fn list_subscriptions(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<PlaylistSubscription>>, (StatusCode, String)> {
    state.auth.verify_navidrome_user(&headers).await?;
    Ok(Json(state.db.list_subscriptions().await.unwrap_or_default()))
}

async fn delete_subscription(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, (StatusCode, String)> {
    state.auth.verify_mutating_access(&headers).await?;
    let deleted = state
        .db
        .delete_subscription(id)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if deleted {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err((StatusCode::NOT_FOUND, "Subscription not found".to_string()))
    }
}

const MAX_BOOKLET_BYTES: u64 = 50 * 1024 * 1024;

#[derive(Debug, serde::Deserialize)]
struct BookletQuery {
    album: String,
    #[serde(default)]
    artist: Option<String>,
}

fn validate_booklet_segment(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains('\0')
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains("..")
    {
        return Err("Invalid path segment");
    }
    let mut comps = std::path::Path::new(trimmed).components();
    match (comps.next(), comps.next()) {
        (Some(std::path::Component::Normal(_)), None) => Ok(trimmed.to_string()),
        _ => Err("Path traversal is not permitted"),
    }
}

fn is_inside_trash(root: &std::path::Path, candidate: &std::path::Path) -> bool {
    candidate
        .strip_prefix(root)
        .ok()
        .and_then(|rel| rel.components().next())
        .map(|c| c.as_os_str() == ".gamify_trash")
        .unwrap_or(false)
}

fn find_pdf_in_jailed_dir(root: &std::path::Path, dir: &std::path::Path) -> Option<PathBuf> {
    let canon_dir = std::fs::canonicalize(dir).ok()?;
    if !canon_dir.starts_with(root) || !canon_dir.is_dir() || is_inside_trash(root, &canon_dir) {
        return None;
    }
    let entries = std::fs::read_dir(&canon_dir).ok()?;
    let mut pdfs: Vec<(u8, String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let has_pdf_ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("pdf"))
            .unwrap_or(false);
        if !has_pdf_ext {
            continue;
        }
        let Ok(canon_file) = std::fs::canonicalize(&path) else {
            continue;
        };
        if !canon_file.starts_with(root)
            || !canon_file.is_file()
            || is_inside_trash(root, &canon_file)
        {
            continue;
        }
        // Re-verify canonical target extension is strictly .pdf (blocks symlink to non-PDF)
        let canon_is_pdf = canon_file
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("pdf"))
            .unwrap_or(false);
        if !canon_is_pdf {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        let priority = if name.contains("booklet")
            || name.contains("liner")
            || name.contains("notes")
            || name.contains("digital")
        {
            0u8
        } else {
            1u8
        };
        pdfs.push((priority, name, canon_file));
    }
    pdfs.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    pdfs.into_iter().next().map(|(_, _, p)| p)
}

fn find_child_dir_ci(parent: &std::path::Path, target: &str) -> Option<PathBuf> {
    let exact = parent.join(target);
    if exact.is_dir() {
        return Some(exact);
    }
    let target_lower = target.to_ascii_lowercase();
    let entries = std::fs::read_dir(parent).ok()?;
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if name == target_lower || name.ends_with(&format!(" - {target_lower}")) {
            return Some(p);
        }
    }
    None
}

fn resolve_album_booklet_pdf(
    music_dir: &std::path::Path,
    album_raw: &str,
    artist_raw: Option<&str>,
) -> Result<PathBuf, (StatusCode, String)> {
    let album = validate_booklet_segment(album_raw)
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("Invalid album parameter: {e}")))?;
    let artist = match artist_raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(
            validate_booklet_segment(raw)
                .map_err(|e| (StatusCode::BAD_REQUEST, format!("Invalid artist parameter: {e}")))?,
        ),
        None => None,
    };

    let root = std::fs::canonicalize(music_dir)
        .map_err(|_| (StatusCode::NOT_FOUND, "Music directory not available".to_string()))?;

    // 1. Artist/Album layout (exact or case-insensitive)
    if let Some(ref artist_name) = artist {
        if let Some(artist_dir) = find_child_dir_ci(&root, artist_name) {
            if let Ok(canon_artist) = std::fs::canonicalize(&artist_dir) {
                if canon_artist.starts_with(&root) && !is_inside_trash(&root, &canon_artist) {
                    if let Some(album_dir) = find_child_dir_ci(&canon_artist, &album) {
                        if let Some(pdf) = find_pdf_in_jailed_dir(&root, &album_dir) {
                            return Ok(pdf);
                        }
                    }
                }
            }
        }
    }

    // 2. Flat Album layout directly under MUSIC_DIR
    if let Some(album_dir) = find_child_dir_ci(&root, &album) {
        if let Some(pdf) = find_pdf_in_jailed_dir(&root, &album_dir) {
            return Ok(pdf);
        }
    }

    // 3. Fallback: scan 1-level artist folders if artist wasn't supplied
    if artist.is_none() {
        if let Ok(entries) = std::fs::read_dir(&root) {
            for entry in entries.flatten() {
                let p = entry.path();
                if !p.is_dir() {
                    continue;
                }
                if let Ok(canon_artist) = std::fs::canonicalize(&p) {
                    if !canon_artist.starts_with(&root) || is_inside_trash(&root, &canon_artist) {
                        continue;
                    }
                    if let Some(album_dir) = find_child_dir_ci(&canon_artist, &album) {
                        if let Some(pdf) = find_pdf_in_jailed_dir(&root, &album_dir) {
                            return Ok(pdf);
                        }
                    }
                }
            }
        }
    }

    Err((
        StatusCode::NOT_FOUND,
        "No PDF booklet found for this album".to_string(),
    ))
}

async fn get_library_booklet(
    State(state): State<AppState>,
    headers: HeaderMap,
    axum::extract::Query(params): axum::extract::Query<BookletQuery>,
) -> Result<Response, (StatusCode, String)> {
    state.auth.verify_navidrome_user(&headers).await?;

    let pdf_path = resolve_album_booklet_pdf(
        &state.music_dir,
        &params.album,
        params.artist.as_deref(),
    )?;

    let meta = tokio::fs::metadata(&pdf_path)
        .await
        .map_err(|_| (StatusCode::NOT_FOUND, "Booklet file not found".to_string()))?;
    if meta.len() > MAX_BOOKLET_BYTES {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            "Booklet PDF exceeds 50 MB size limit".to_string(),
        ));
    }

    let bytes = tokio::fs::read(&pdf_path)
        .await
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "Failed to read booklet PDF".to_string()))?;

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/pdf")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(
            header::CONTENT_DISPOSITION,
            "inline; filename=\"booklet.pdf\"",
        )
        .header(header::CACHE_CONTROL, "private, max-age=300")
        .body(axum::body::Body::from(bytes))
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_mock_navidrome_ping() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                if let Ok((mut stream, _)) = listener.accept().await {
                    tokio::spawn(async move {
                        let mut buf = [0u8; 2048];
                        let _ = stream.read(&mut buf).await;
                        let body = r#"{"subsonic-response":{"status":"ok","version":"1.16.1"}}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                    });
                }
            }
        });
        format!("http://{addr}")
    }

    async fn spawn_test_router(local_gci_mode: bool, navidrome_url: String) -> (String, tempfile::TempDir) {
        let tmp = tempfile::tempdir().unwrap();
        let music_dir = tmp.path().join("music");
        let data_dir = tmp.path().join("data");
        std::fs::create_dir_all(&music_dir).unwrap();
        std::fs::create_dir_all(&data_dir).unwrap();

        let cfg = CompanionConfig {
            bind_addr: "127.0.0.1:0".to_string(),
            navidrome_url,
            audiomuse_url: "http://127.0.0.1:8000".to_string(),
            music_dir,
            data_dir,
            allowed_users: None,
            public_url: None,
            max_concurrent_ingests: 1,
            jam: JamConfig::default(),
        };

        let mut state = init_state(cfg).await.unwrap();
        state.auth = NavidromeAuth::with_client(
            state.http.clone(),
            state.navidrome_url.clone(),
            None,
        )
        .with_local_gci_mode(local_gci_mode);

        let app = build_router(state);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        (format!("http://{addr}"), tmp)
    }

    #[tokio::test]
    async fn plugins_endpoint_works_in_authenticated_and_gci_modes() {
        let nav_url = spawn_mock_navidrome_ping().await;
        let client = Client::new();

        // 1. Authenticated mode: unauthenticated request -> 401
        let (auth_base, _tmp1) = spawn_test_router(false, nav_url.clone()).await;
        let unauth_resp = client
            .get(format!("{auth_base}/api/v1/plugins"))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth_resp.status(), reqwest::StatusCode::UNAUTHORIZED);

        // 2. Authenticated mode: valid Navidrome headers -> 200 with all 4 plugins
        let auth_resp = client
            .get(format!("{auth_base}/api/v1/plugins"))
            .header("x-emify-user", "alice")
            .header("x-emify-pass", "secret")
            .send()
            .await
            .unwrap();
        assert_eq!(auth_resp.status(), reqwest::StatusCode::OK);
        let auth_body: plugins::CompanionPluginsResponse = auth_resp.json().await.unwrap();
        assert!(!auth_body.gci_mode);
        let ids: Vec<&str> = auth_body.plugins.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["cast-dlna", "rich-scrobble", "local-updater"]
        );

        // 3. Loopback GCI mode: unauthenticated request -> 200 with gciMode=true
        let (gci_base, _tmp2) = spawn_test_router(true, nav_url).await;
        let gci_resp = client
            .get(format!("{gci_base}/api/v1/plugins"))
            .send()
            .await
            .unwrap();
        assert_eq!(gci_resp.status(), reqwest::StatusCode::OK);
        let gci_body: plugins::CompanionPluginsResponse = gci_resp.json().await.unwrap();
        assert!(gci_body.gci_mode);
        assert_eq!(gci_body.plugins.len(), 3);
        assert!(gci_body
            .plugins
            .iter()
            .all(|p| !p.version.is_empty() && !p.endpoints.is_empty()));
    }

    #[tokio::test]
    async fn booklet_endpoint_enforces_path_jail_and_serves_pdf() {
        let nav_url = spawn_mock_navidrome_ping().await;
        let client = Client::new();

        // Spawn GCI loopback router and seed music_dir with a valid album booklet + traversal traps
        let (gci_base, tmp) = spawn_test_router(true, nav_url.clone()).await;
        let music_dir = tmp.path().join("music");
        let outside_pdf = tmp.path().join("secret.pdf");
        std::fs::write(&outside_pdf, b"%PDF-1.4 secret outside music_dir").unwrap();

        let album_dir = music_dir.join("Daft Punk").join("Discovery");
        std::fs::create_dir_all(&album_dir).unwrap();
        let pdf_bytes = b"%PDF-1.4\n%Discovery Digital Booklet\n%%EOF";
        std::fs::write(album_dir.join("Digital Booklet.pdf"), pdf_bytes).unwrap();
        std::fs::write(album_dir.join("notes.txt"), b"not a pdf").unwrap();

        // Non-PDF only album should return 404
        let txt_only_dir = music_dir.join("Daft Punk").join("TextOnly");
        std::fs::create_dir_all(&txt_only_dir).unwrap();
        std::fs::write(txt_only_dir.join("readme.txt"), b"plain text").unwrap();

        // Symlink escape trap inside music_dir pointing outside music_dir
        #[cfg(unix)]
        {
            let escape_dir = music_dir.join("EscapeArtist").join("EscapeAlbum");
            std::fs::create_dir_all(&escape_dir).unwrap();
            std::os::unix::fs::symlink(&outside_pdf, escape_dir.join("booklet.pdf")).unwrap();

            // Symlink with .pdf name pointing to a non-pdf file inside music_dir
            let fake_pdf_dir = music_dir.join("FakeArtist").join("FakeAlbum");
            std::fs::create_dir_all(&fake_pdf_dir).unwrap();
            let txt_inside = fake_pdf_dir.join("secret.txt");
            std::fs::write(&txt_inside, b"not actually a pdf").unwrap();
            std::os::unix::fs::symlink(&txt_inside, fake_pdf_dir.join("liner.pdf")).unwrap();
        }

        // 1. Path traversal attempts must be rejected with 400 Bad Request
        for bad_query in [
            "album=..&artist=Daft%20Punk",
            "album=../secret&artist=Daft%20Punk",
            "album=Discovery&artist=../../etc",
            "album=Daft%20Punk/Discovery",
            "album=..\\secret",
        ] {
            let resp = client
                .get(format!("{gci_base}/api/v1/library/booklet?{bad_query}"))
                .send()
                .await
                .unwrap();
            assert_eq!(
                resp.status(),
                reqwest::StatusCode::BAD_REQUEST,
                "Expected 400 for traversal query: {bad_query}"
            );
        }

        // 2. Non-PDF directory must return 404
        let txt_resp = client
            .get(format!(
                "{gci_base}/api/v1/library/booklet?artist=Daft%20Punk&album=TextOnly"
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(txt_resp.status(), reqwest::StatusCode::NOT_FOUND);

        // 3. Symlink escape & symlink-to-non-pdf traps must return 404
        #[cfg(unix)]
        {
            let esc_resp = client
                .get(format!(
                    "{gci_base}/api/v1/library/booklet?artist=EscapeArtist&album=EscapeAlbum"
                ))
                .send()
                .await
                .unwrap();
            assert_eq!(esc_resp.status(), reqwest::StatusCode::NOT_FOUND);

            let fake_resp = client
                .get(format!(
                    "{gci_base}/api/v1/library/booklet?artist=FakeArtist&album=FakeAlbum"
                ))
                .send()
                .await
                .unwrap();
            assert_eq!(fake_resp.status(), reqwest::StatusCode::NOT_FOUND);
        }

        // 4. Valid booklet returns 200 with application/pdf + nosniff + exact PDF bytes
        let ok_resp = client
            .get(format!(
                "{gci_base}/api/v1/library/booklet?artist=Daft%20Punk&album=Discovery"
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(ok_resp.status(), reqwest::StatusCode::OK);
        assert_eq!(
            ok_resp
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("application/pdf")
        );
        assert_eq!(
            ok_resp
                .headers()
                .get(header::X_CONTENT_TYPE_OPTIONS)
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        let body = ok_resp.bytes().await.unwrap();
        assert_eq!(body.as_ref(), pdf_bytes);

        // 5. Authenticated mode rejects unauthenticated request with 401
        let (auth_base, _tmp_auth) = spawn_test_router(false, nav_url).await;
        let unauth = client
            .get(format!(
                "{auth_base}/api/v1/library/booklet?artist=Daft%20Punk&album=Discovery"
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);
    }

    #[test]
    fn cors_wildcard_guardrail_blocks_when_public_url_set_unless_overridden() {
        assert!(!should_allow_wildcard_cors(false, None, None));
        assert!(!should_allow_wildcard_cors(
            false,
            Some("https://music.example.com"),
            Some("1")
        ));
        // Local dev (no public_url) allows wildcard with warning
        assert!(should_allow_wildcard_cors(true, None, None));
        assert!(should_allow_wildcard_cors(true, Some("  "), None));
        // Public URL set blocks wildcard unless EMIFY_ALLOW_INSECURE_CORS=1
        assert!(!should_allow_wildcard_cors(
            true,
            Some("https://music.example.com"),
            None
        ));
        assert!(!should_allow_wildcard_cors(
            true,
            Some("https://music.example.com"),
            Some("0")
        ));
        assert!(should_allow_wildcard_cors(
            true,
            Some("https://music.example.com"),
            Some("1")
        ));
    }
}
