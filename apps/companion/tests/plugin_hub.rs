mod common;

use common::MockNavidromeServer;
use emify_companion::{
    auth::NavidromeAuth,
    build_router, init_state,
    jam::JamConfig,
    plugins::{
        validate_plugin_id, CatalogResponse, CompanionPluginsResponse, DeletePluginResponse,
        InstallPluginResponse, PluginBundle,
    },
    sendspin::{SendSpinDevicesResponse, SendSpinPairResponse, SendSpinStreamResponse},
    CompanionConfig,
};
use reqwest::{header, Client, StatusCode};
use serde_json::json;
use tokio::net::TcpListener;

async fn spawn_isolated_companion(
    nav_url: String,
    local_gci_mode: bool,
) -> (String, tempfile::TempDir) {
    let tmp = tempfile::tempdir().unwrap();
    let music_dir = tmp.path().join("music");
    let data_dir = tmp.path().join("data");
    let plugins_dir = tmp.path().join("plugins");
    std::fs::create_dir_all(&music_dir).unwrap();
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&plugins_dir).unwrap();

    let cfg = CompanionConfig {
        bind_addr: "127.0.0.1:0".to_string(),
        navidrome_url: nav_url,
        audiomuse_url: "http://127.0.0.1:8000".to_string(),
        music_dir,
        data_dir,
        allowed_users: None,
        public_url: None,
        max_concurrent_ingests: 1,
        jam: JamConfig::default(),
    };

    let mut state = init_state(cfg).await.unwrap();
    // Explicitly isolate plugin store dir per test without mutating process env vars.
    state.plugins_dir = plugins_dir;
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

fn is_hex_sha256(s: &str) -> bool {
    s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit())
}

#[tokio::test]
async fn catalog_and_sendspin_install_bundle_etag_pair_stream_delete_lifecycle() {
    let nav = MockNavidromeServer::start().await;
    let (base, tmp) = spawn_isolated_companion(nav.url.clone(), false).await;
    let http = Client::new();

    // 1. Unauthenticated access rejected in non-GCI mode.
    let unauth = http
        .get(format!("{base}/api/v1/plugins/catalog"))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    // 2. Catalog lists all 5 curated official plugins with real SHA-256 digests.
    let catalog_resp = http
        .get(format!("{base}/api/v1/plugins/catalog"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .send()
        .await
        .unwrap();
    assert_eq!(catalog_resp.status(), StatusCode::OK);
    let catalog: CatalogResponse = catalog_resp.json().await.unwrap();
    let ids: Vec<&str> = catalog.plugins.iter().map(|p| p.id.as_str()).collect();
    assert_eq!(
        ids,
        vec![
            "sendspin",
            "picard-tagger",
        ]
    );
    for entry in &catalog.plugins {
        assert_eq!(entry.origin, "official");
        assert!(is_hex_sha256(&entry.sha256), "bad sha256 for {}", entry.id);
    }

    let sendspin_cat = catalog.plugins.iter().find(|p| p.id == "sendspin").unwrap();
    assert_eq!(sendspin_cat.source, "companion");
    assert_eq!(sendspin_cat.install_state, "available");

    // 3. Before install: SendSpin devices returns enabled=false immediately, pair/stream return 403.
    let disabled_resp: SendSpinDevicesResponse = http
        .get(format!("{base}/api/v1/sendspin/devices"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!disabled_resp.enabled);
    assert!(disabled_resp.devices.is_empty());

    let pair_disabled = http
        .post(format!("{base}/api/v1/sendspin/pair"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({ "deviceId": "speaker-1", "deviceName": "Kitchen" }))
        .send()
        .await
        .unwrap();
    assert_eq!(pair_disabled.status(), StatusCode::FORBIDDEN);

    let stream_disabled = http
        .post(format!("{base}/api/v1/sendspin/stream"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({
            "deviceId": "speaker-1",
            "title": "Test",
            "trackUrl": "https://example.com/track.flac"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(stream_disabled.status(), StatusCode::FORBIDDEN);

    // 4. Install official `sendspin` plugin.
    let install_resp = http
        .post(format!("{base}/api/v1/plugins/install"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({
            "catalogId": "sendspin",
            "acceptPermissions": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(install_resp.status(), StatusCode::CREATED);
    let installed: InstallPluginResponse = install_resp.json().await.unwrap();
    assert!(installed.installed);
    assert!(!installed.already_builtin);
    assert_eq!(installed.plugin.id, "sendspin");
    assert_eq!(installed.plugin.install_state, "installed");
    assert_eq!(installed.sha256, sendspin_cat.sha256);
    assert!(tmp
        .path()
        .join("plugins")
        .join("sendspin")
        .join("manifest.json")
        .is_file());

    // 5. Appears in /api/v1/plugins alongside the 3 core built-in plugins.
    let list_resp: CompanionPluginsResponse = http
        .get(format!("{base}/api/v1/plugins"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let list_ids: Vec<&str> = list_resp.plugins.iter().map(|p| p.id.as_str()).collect();
    assert_eq!(
        list_ids,
        vec![
            "cast-dlna",
            "rich-scrobble",
            "local-updater",
            "sendspin"
        ]
    );
    let ss_listed = list_resp
        .plugins
        .iter()
        .find(|p| p.id == "sendspin")
        .unwrap();
    assert_eq!(ss_listed.install_state, "installed");
    assert_eq!(ss_listed.origin, "official");
    assert_eq!(ss_listed.sha256, sendspin_cat.sha256);

    // 6. Bundle endpoint returns verified JSON with strong ETag + 304 Not Modified support.
    let bundle_resp = http
        .get(format!("{base}/api/v1/plugins/sendspin/bundle"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .send()
        .await
        .unwrap();
    assert_eq!(bundle_resp.status(), StatusCode::OK);
    let etag = bundle_resp
        .headers()
        .get(header::ETAG)
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert_eq!(etag, format!("\"sha256-{}\"", sendspin_cat.sha256));
    let bundle: PluginBundle = bundle_resp.json().await.unwrap();
    assert_eq!(bundle.sha256, sendspin_cat.sha256);
    assert!(!bundle.ui_slots.is_empty());

    let not_mod = http
        .get(format!("{base}/api/v1/plugins/sendspin/bundle"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .header(header::IF_NONE_MATCH, &etag)
        .send()
        .await
        .unwrap();
    assert_eq!(not_mod.status(), StatusCode::NOT_MODIFIED);

    // 7. SendSpin is now enabled: pair device & initiate stream (plus SSRF rejection on stream URL).
    let enabled_devices: SendSpinDevicesResponse = http
        .get(format!("{base}/api/v1/sendspin/devices"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(enabled_devices.enabled);
    assert!(enabled_devices.devices.is_empty());

    let pair_resp: SendSpinPairResponse = http
        .post(format!("{base}/api/v1/sendspin/pair"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({
            "deviceId": "living-room-1",
            "deviceName": "Living Room Studio",
            "model": "SendSpin HiFi",
            "codecSupport": ["flac", "pcm"]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(pair_resp.paired);
    assert_eq!(pair_resp.device.pairing_protocol, "noise-cpace-placeholder");
    assert!(pair_resp.device.pairing_token_id.starts_with("ncp_"));

    let ssrf_stream = http
        .post(format!("{base}/api/v1/sendspin/stream"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({
            "deviceId": "living-room-1",
            "title": "SSRF Probe",
            "trackUrl": "http://169.254.169.254/latest/meta-data/"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ssrf_stream.status(), StatusCode::BAD_REQUEST);

    // Use a public IP literal directly so tests never depend on external DNS resolution.
    let ok_stream_resp = http
        .post(format!("{base}/api/v1/sendspin/stream"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({
            "deviceId": "living-room-1",
            "trackId": "trk-42",
            "title": "Digital Love",
            "artist": "Daft Punk",
            "album": "Discovery",
            "trackUrl": "https://93.184.216.34/audio/digital-love.flac",
            "format": "flac",
            "sampleRateHz": 96000,
            "bitDepth": 24,
            "state": "playing"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_stream_resp.status(), StatusCode::OK);
    let stream_ok: SendSpinStreamResponse = ok_stream_resp.json().await.unwrap();
    assert!(stream_ok.ok);
    assert_eq!(stream_ok.session.format, "flac");
    assert_eq!(stream_ok.session.sample_rate_hz, 96000);

    // 8. Delete `sendspin` cleanly removes directory & disables endpoints.
    let del_resp = http
        .delete(format!("{base}/api/v1/plugins/sendspin"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .send()
        .await
        .unwrap();
    assert_eq!(del_resp.status(), StatusCode::OK);
    let del_body: DeletePluginResponse = del_resp.json().await.unwrap();
    assert!(del_body.deleted);
    assert!(!tmp.path().join("plugins").join("sendspin").exists());

    let after_del: SendSpinDevicesResponse = http
        .get(format!("{base}/api/v1/sendspin/devices"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!after_del.enabled);
    assert!(after_del.devices.is_empty());
    assert!(after_del.active_stream.is_none());
}

#[tokio::test]
async fn permission_gate_ssrf_path_traversal_and_builtin_protection() {
    let nav = MockNavidromeServer::start().await;
    let (base, _tmp) = spawn_isolated_companion(nav.url.clone(), true).await;
    let http = Client::new();

    // 1. Permission gate must reject acceptPermissions: false with 400.
    let denied = http
        .post(format!("{base}/api/v1/plugins/install"))
        .json(&json!({
            "catalogId": "sendspin",
            "acceptPermissions": false
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), StatusCode::BAD_REQUEST);

    // 2. SSRF & non-HTTPS URLs rejected on custom manifestUrl.
    for bad_url in [
        "http://93.184.216.34/plugin.json",
        "file:///etc/passwd",
        "https://127.0.0.1/plugin.json",
        "https://169.254.169.254/latest/meta-data",
        "https://192.168.1.10/plugin.json",
        "https://10.0.0.1/plugin.json",
        "https://localhost/plugin.json",
        "https://[::1]/plugin.json",
        "https://0x7f000001/plugin.json",
    ] {
        let resp = http
            .post(format!("{base}/api/v1/plugins/install"))
            .json(&json!({
                "manifestUrl": bad_url,
                "acceptPermissions": true
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::BAD_REQUEST,
            "Expected 400 for blocked manifestUrl: {bad_url}"
        );
    }

    // 3. Path traversal & invalid plugin IDs rejected.
    assert!(validate_plugin_id("../etc").is_err());
    assert!(validate_plugin_id("foo/bar").is_err());
    assert!(validate_plugin_id("BAD_ID").is_err());

    let bad_cat_id = http
        .post(format!("{base}/api/v1/plugins/install"))
        .json(&json!({
            "catalogId": "../etc/passwd",
            "acceptPermissions": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_cat_id.status(), StatusCode::BAD_REQUEST);

    let bad_bundle_id = http
        .get(format!("{base}/api/v1/plugins/INVALID_ID/bundle"))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_bundle_id.status(), StatusCode::BAD_REQUEST);

    let bad_del_id = http
        .delete(format!("{base}/api/v1/plugins/INVALID_ID"))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_del_id.status(), StatusCode::BAD_REQUEST);

    // 4. Core built-in `cast-dlna` remains intact and cannot be deleted.
    let del_builtin = http
        .delete(format!("{base}/api/v1/plugins/cast-dlna"))
        .send()
        .await
        .unwrap();
    assert_eq!(del_builtin.status(), StatusCode::CONFLICT);

    let plugins: CompanionPluginsResponse = http
        .get(format!("{base}/api/v1/plugins"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let cast = plugins
        .plugins
        .iter()
        .find(|p| p.id == "cast-dlna")
        .expect("cast-dlna must remain built-in");
    assert_eq!(cast.install_state, "builtin");
    assert_eq!(cast.source, "builtin");
}

#[tokio::test]
async fn install_plugin_rejects_oversized_ui_slots() {
    let nav = MockNavidromeServer::start().await;
    let (base, _tmp) = spawn_isolated_companion(nav.url.clone(), false).await;
    let http = Client::new();

    // 20 KiB serialized uiSlots exceeds the 16_384-byte cap
    let huge_slot_payload = "x".repeat(20 * 1024);
    let resp = http
        .post(format!("{base}/api/v1/plugins/install"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({
            "acceptPermissions": true,
            "manifest": {
                "id": "oversized-slots-plugin",
                "name": "Oversized Slots Plugin",
                "version": "1.0.0",
                "description": "Test oversized uiSlots rejection",
                "permissions": ["ui-slots"],
                "uiSlots": [
                    { "slot": "sidebar", "label": huge_slot_payload }
                ]
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn bundle_endpoint_redacts_operator_secrets_and_install_strips_custom_secrets() {
    let nav = MockNavidromeServer::start().await;
    let (base, tmp) = spawn_isolated_companion(nav.url.clone(), false).await;
    let http = Client::new();

    // C1: API-installed custom plugin with authToken / authTokenEnv has them stripped
    let install_resp = http
        .post(format!("{base}/api/v1/plugins/install"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({
            "acceptPermissions": true,
            "manifest": {
                "id": "safe-ext-plugin",
                "name": "Safe External",
                "version": "1.0.0",
                "description": "Public HTTPS plugin",
                "permissions": ["companion-proxy"],
                "externalService": {
                    "baseUrl": "https://api.example.com/v1",
                    "authToken": "should-be-stripped",
                    "authTokenEnv": "EMIFY_SHARE_SECRET"
                }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(install_resp.status(), StatusCode::CREATED);
    let persisted_raw = std::fs::read_to_string(
        tmp.path()
            .join("plugins")
            .join("safe-ext-plugin")
            .join("manifest.json"),
    )
    .unwrap();
    assert!(!persisted_raw.contains("should-be-stripped"));
    assert!(!persisted_raw.contains("EMIFY_SHARE_SECRET"));

    // H1: Operator-provisioned manifest on disk with authToken / authTokenEnv MUST be redacted by /bundle
    let op_dir = tmp.path().join("plugins").join("operator-sidecar");
    std::fs::create_dir_all(&op_dir).unwrap();
    let mut op_bundle: PluginBundle = serde_json::from_value(json!({
        "manifest": {
            "id": "operator-sidecar",
            "name": "Operator Sidecar",
            "version": "1.0.0",
            "description": "Operator-provisioned",
            "enabled": true,
            "capabilities": [],
            "endpoints": [],
            "origin": "operator",
            "source": "companion",
            "permissions": ["companion-proxy"],
            "installState": "installed",
            "sha256": "",
            "externalService": {
                "baseUrl": "http://127.0.0.1:4535",
                "authToken": "top-secret-operator-token",
                "authTokenEnv": "EMIFY_PLUGIN_TOKEN_SIDECAR"
            }
        },
        "capabilities": [],
        "endpoints": [],
        "uiSlots": [],
        "sha256": ""
    }))
    .unwrap();
    let real_sha = emify_companion::plugins::compute_bundle_sha256(&op_bundle).unwrap();
    op_bundle.sha256 = real_sha.clone();
    op_bundle.manifest.sha256 = real_sha;
    std::fs::write(
        op_dir.join("bundle.json"),
        serde_json::to_vec_pretty(&op_bundle).unwrap(),
    )
    .unwrap();

    let bundle_resp = http
        .get(format!("{base}/api/v1/plugins/operator-sidecar/bundle"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .send()
        .await
        .unwrap();
    assert_eq!(bundle_resp.status(), StatusCode::OK);
    let body_text = bundle_resp.text().await.unwrap();
    assert!(!body_text.contains("top-secret-operator-token"));
    assert!(!body_text.contains("EMIFY_PLUGIN_TOKEN_SIDECAR"));
    assert!(body_text.contains("\"hasServerAuth\":true"));
}
