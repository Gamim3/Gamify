mod common;

use common::MockNavidromeServer;
use emify_companion::{
    auth::NavidromeAuth,
    build_router, init_state,
    jam::JamConfig,
    p2p_cache::{P2pManifestResponse, P2pPeersResponse},
    share::PublicShareResponse,
    CompanionConfig,
};
use reqwest::{Client, StatusCode};
use serde_json::json;
use tokio::net::TcpListener;

async fn spawn_isolated_companion(nav_url: String) -> (String, tempfile::TempDir) {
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
    state.plugins_dir = plugins_dir;
    state.auth = NavidromeAuth::with_client(
        state.http.clone(),
        state.navidrome_url.clone(),
        None,
    )
    .with_local_gci_mode(false);

    let app = build_router(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    (format!("http://{addr}"), tmp)
}

#[tokio::test]
async fn p2p_manifest_register_lookup_validation_and_deregister() {
    let nav = MockNavidromeServer::start().await;
    let (base, _tmp) = spawn_isolated_companion(nav.url.clone()).await;
    let http = Client::new();
    let valid_sha = "a1b2c3d4".repeat(8);

    // 1. Unauthenticated requests rejected.
    let unauth = http
        .get(format!("{base}/api/v1/p2p/peers"))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    // 2. Register valid LAN peer manifest.
    let reg_resp = http
        .post(format!("{base}/api/v1/p2p/manifest"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({
            "deviceId": "pixel-9-pro",
            "deviceName": "Pixel 9 Pro",
            "lanEndpoint": "http://192.168.1.42:4534/",
            "items": [
                {
                    "trackId": "trk-101",
                    "sha256": valid_sha.to_uppercase(),
                    "sizeBytes": 4200000,
                    "codec": "FLAC"
                },
                {
                    "trackId": "trk-102",
                    "sha256": "deadbeef".repeat(8),
                    "sizeBytes": 1200000,
                    "codec": "opus"
                }
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(reg_resp.status(), StatusCode::OK);
    let reg: P2pManifestResponse = reg_resp.json().await.unwrap();
    assert_eq!(reg.device_id, "pixel-9-pro");
    assert_eq!(reg.accepted_items, 2);

    // 3. Lookup by trackId returns matching peer with normalized lowercase sha256 & endpoint.
    let lookup_resp: P2pPeersResponse = http
        .get(format!("{base}/api/v1/p2p/peers?trackId=trk-101"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(lookup_resp.count, 1);
    assert_eq!(lookup_resp.track_id.as_deref(), Some("trk-101"));
    let peer = &lookup_resp.peers[0];
    assert_eq!(peer.device_id, "pixel-9-pro");
    assert_eq!(peer.lan_endpoint, "http://192.168.1.42:4534");
    assert_eq!(peer.item_count, 2);
    let matched = peer.matched_item.as_ref().unwrap();
    assert_eq!(matched.sha256, valid_sha);
    assert_eq!(matched.codec, "flac");

    // 4. Reject invalid sha256.
    let bad_sha = http
        .post(format!("{base}/api/v1/p2p/manifest"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({
            "deviceId": "bad-sha-dev",
            "deviceName": "Bad SHA",
            "lanEndpoint": "http://192.168.1.50:4534",
            "items": [
                {
                    "trackId": "trk-101",
                    "sha256": "not-a-valid-sha256",
                    "sizeBytes": 100,
                    "codec": "mp3"
                }
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_sha.status(), StatusCode::BAD_REQUEST);

    // 5. Reject cloud metadata SSRF, public URL, credentials, and non-http scheme.
    for bad_endpoint in [
        "http://169.254.169.254/latest/meta-data",
        "http://[::ffff:169.254.169.254]:80",
        "https://evil.example.com",
        "http://user:pass@192.168.1.42:4534",
        "ftp://192.168.1.42:21",
    ] {
        let resp = http
            .post(format!("{base}/api/v1/p2p/manifest"))
            .header("x-emify-user", "alice")
            .header("x-emify-pass", "secret")
            .json(&json!({
                "deviceId": "ssrf-dev",
                "deviceName": "SSRF Attempt",
                "lanEndpoint": bad_endpoint,
                "items": []
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::BAD_REQUEST,
            "Expected 400 for endpoint: {bad_endpoint}"
        );
    }

    // 6. Another user cannot delete alice's peer manifest.
    let forbidden_del = http
        .delete(format!("{base}/api/v1/p2p/manifest/pixel-9-pro"))
        .header("x-emify-user", "bob")
        .header("x-emify-pass", "bobpass")
        .send()
        .await
        .unwrap();
    assert_eq!(forbidden_del.status(), StatusCode::FORBIDDEN);

    // 7. Deregister cleanly and confirm peer is removed.
    let del_resp = http
        .delete(format!("{base}/api/v1/p2p/manifest/pixel-9-pro"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .send()
        .await
        .unwrap();
    assert_eq!(del_resp.status(), StatusCode::NO_CONTENT);

    let after_del: P2pPeersResponse = http
        .get(format!("{base}/api/v1/p2p/peers"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(after_del.count, 0);
}

#[tokio::test]
async fn mixtape_share_roundtrip_clamps_values_and_preserves_legacy_compatibility() {
    let nav = MockNavidromeServer::start().await;
    let (base, _tmp) = spawn_isolated_companion(nav.url.clone()).await;
    let http = Client::new();

    // 1. Legacy single-track share without mixtape omits `mixtape` field cleanly.
    let legacy_create = http
        .post(format!("{base}/api/v1/shares"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({
            "kind": "track",
            "title": "Legacy Track",
            "subtitle": "Classic Artist",
            "tracks": [
                {
                    "id": "t-legacy",
                    "title": "Legacy Track",
                    "artist": "Classic Artist",
                    "album": "Old Album",
                    "durationSec": 210
                }
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(legacy_create.status(), StatusCode::CREATED);
    let legacy_json: serde_json::Value = legacy_create.json().await.unwrap();
    assert!(legacy_json.get("mixtape").is_none());
    let legacy_id = legacy_json["id"].as_str().unwrap();

    let legacy_get: serde_json::Value = http
        .get(format!("{base}/api/v1/shares/{legacy_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(legacy_get["kind"], "track");
    assert!(legacy_get.get("mixtape").is_none());

    // 2. Mixtape share persists metadata and clamps crossfadeSecs (0..=15) & energyCurve (4 pts, 0..=100).
    let mix_create = http
        .post(format!("{base}/api/v1/shares"))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({
            "kind": "playlist",
            "title": "Friday Night Set",
            "subtitle": "Curated live mix",
            "tracks": [
                {
                    "id": "t-1",
                    "title": "Intro",
                    "artist": "DJ A",
                    "album": "Set 1",
                    "durationSec": 180
                },
                {
                    "id": "t-2",
                    "title": "Peak",
                    "artist": "DJ B",
                    "album": "Set 1",
                    "durationSec": 240
                }
            ],
            "mixtape": {
                "trackIds": ["t-1", "t-2"],
                "transitionMode": "AUTO_MIX",
                "crossfadeSecs": 42.5,
                "eqPreset": "Electronic",
                "energyCurve": [20, 85, 140, 55, 99]
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(mix_create.status(), StatusCode::CREATED);
    let mix_created: PublicShareResponse = mix_create.json().await.unwrap();

    let mix_get: PublicShareResponse = http
        .get(format!("{base}/api/v1/shares/{}", mix_created.id))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let mt = mix_get.mixtape.expect("mixtape metadata must round-trip");
    assert_eq!(mt.track_ids, vec!["t-1", "t-2"]);
    assert_eq!(mt.transition_mode.as_deref(), Some("auto_mix"));
    assert_eq!(mt.crossfade_secs, Some(15.0));
    assert_eq!(mt.eq_preset.as_deref(), Some("Electronic"));
    assert_eq!(mt.energy_curve, Some(vec![20, 85, 100, 55]));

    // 3. OG HTML includes mixtape branding.
    let og_html = http
        .get(format!("{base}/share/{}", mix_created.id))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(og_html.contains("Live-Mixed Gamify Mixtape"));
}
